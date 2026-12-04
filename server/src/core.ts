// Logique de l'API, indépendante de l'hébergeur (serveur local ET Netlify).
// Les sessions sont "sans état" : les cookies MBN (cookie `sid`) et le lien Pronote (cookie `pn`)
// sont chiffrés (AES-256-GCM) dans le navigateur. Rien n'est stocké côté serveur,
// et aucun mot de passe n'est conservé.

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { ErreurAuth, ErreurEtab, ErreurSession, MbnClient, decrire, type CookieMbn } from "./mbn.js";
import { ErreurPronote, lierParQr, lireNotes, type LienPronote } from "./pronote.js";
import { ErreurMessagerie } from "./zimbra.js";

export interface Req {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Record<string, string | undefined>; // clés en minuscules
  body: string;
  ip: string;
  host: string; // domaine du site, ex. "schooly.netlify.app"
  secure: boolean; // la requête est-elle en HTTPS ?
}

export interface Res {
  status: number;
  headers: Record<string, string>;
  cookies: string[]; // un en-tête Set-Cookie par élément
  body: string;
}

/** Fonctions Pronote, remplaçables pour les tests. */
export interface Deps {
  lierParQr: typeof lierParQr;
  lireNotes: typeof lireNotes;
}
const DEPS: Deps = { lierParQr, lireNotes };

const IDLE_MS = 2 * 60 * 60 * 1000; // session MBN valable 2 h après la dernière actualisation
const PRONOTE_MS = 90 * 24 * 60 * 60 * 1000; // lien Pronote conservé 90 jours
const MAX_ECHECS = 5; // connexions ratées autorisées...
const FENETRE_MS = 10 * 60 * 1000; // ...par tranche de 10 min et par adresse IP (au mieux, par instance)
const MAX_BODY = 10_000;
const MAX_JETON = 3800; // un cookie ne doit pas dépasser ~4 Ko

interface ContenuMbn {
  x: number; // expiration (ms)
  e: string; // établissement
  c: CookieMbn[]; // cookies MBN
}

interface ContenuPronote {
  x: number;
  l: LienPronote;
}

// --- Chiffrement des jetons ---

export function cle(): Buffer | null {
  const s = process.env.SESSION_SECRET;
  return s && s.length >= 16 ? createHash("sha256").update(s).digest() : null;
}

export function sceller<T extends { x: number }>(contenu: T, k: Buffer): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", k, iv);
  const enc = Buffer.concat([c.update(JSON.stringify(contenu), "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), enc]).toString("base64url");
}

export function ouvrir<T extends { x: number }>(jeton: string, k: Buffer): T | null {
  try {
    const b = Buffer.from(jeton, "base64url");
    if (b.length < 29) return null;
    const d = createDecipheriv("aes-256-gcm", k, b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    const clair = Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8");
    const v = JSON.parse(clair) as T;
    return typeof v.x === "number" && v.x > Date.now() ? v : null;
  } catch {
    return null;
  }
}

// --- Limitation des essais ---

const echecs = new Map<string, { n: number; debut: number }>();
const bloque = (ip: string): boolean => {
  const e = echecs.get(ip);
  return !!e && Date.now() - e.debut < FENETRE_MS && e.n >= MAX_ECHECS;
};
const noterEchec = (ip: string): void => {
  const e = echecs.get(ip);
  if (!e || Date.now() - e.debut >= FENETRE_MS) echecs.set(ip, { n: 1, debut: Date.now() });
  else e.n++;
};

// --- Utilitaires ---

function rep(status: number, data: unknown, cookies: string[] = []): Res {
  return {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
    cookies,
    body: JSON.stringify(data),
  };
}

const cookieMbn = (valeur: string, maxAgeS: number, secure: boolean): string =>
  `sid=${valeur}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeS}${secure ? "; Secure" : ""}`;

const cookiePronote = (valeur: string, maxAgeS: number, secure: boolean): string =>
  `pn=${valeur}; HttpOnly; SameSite=Strict; Path=/api/pronote; Max-Age=${maxAgeS}${secure ? "; Secure" : ""}`;

function lireCookie(req: Req, nom: string): string | null {
  const m = new RegExp(`(?:^|;\\s*)${nom}=([A-Za-z0-9_-]+)`).exec(req.headers.cookie ?? "");
  return m ? m[1] : null;
}

function lireJson(req: Req): Record<string, unknown> | null {
  if (req.body.length > MAX_BODY) return null;
  try {
    const v: unknown = JSON.parse(req.body);
    return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Jeton de session MBN (cookies de l'établissement + CAS ; sans le CAS si le cookie devenait trop gros). */
function jetonMbn(client: MbnClient, etab: string, k: Buffer): string {
  const x = Date.now() + IDLE_MS;
  const complet = sceller({ e: etab, c: client.exporterCookies(true), x } satisfies ContenuMbn, k);
  return complet.length <= MAX_JETON ? complet : sceller({ e: etab, c: client.exporterCookies(false), x } satisfies ContenuMbn, k);
}

/** Exécute une action avec le client MBN de la session, puis renouvelle le jeton (durée glissante). */
async function avecClient(req: Req, k: Buffer, action: (client: MbnClient) => Promise<object>): Promise<Res> {
  const jeton = lireCookie(req, "sid");
  const contenu = jeton ? ouvrir<ContenuMbn>(jeton, k) : null;
  if (!contenu || typeof contenu.e !== "string" || !Array.isArray(contenu.c)) return rep(401, { error: "Non connecté" });
  try {
    const client = MbnClient.depuis(contenu.e, contenu.c);
    const data = await action(client);
    return rep(200, data, [cookieMbn(jetonMbn(client, contenu.e, k), IDLE_MS / 1000, req.secure)]);
  } catch (e) {
    if (e instanceof ErreurSession || (e instanceof ErreurMessagerie && e.code === "SESSION")) {
      return rep(401, { error: "Session expirée, reconnecte-toi." }, [cookieMbn("", 0, req.secure)]);
    }
    console.error("Erreur MBN :", e instanceof Error ? e.message : e);
    if (e instanceof ErreurMessagerie) return rep(502, { error: "Messagerie indisponible.", detail: e.message });
    return rep(502, { error: "Impossible de lire les données de Mon Bureau Numérique." });
  }
}

// --- Routes ---

export async function handleApi(req: Req, deps: Deps = DEPS): Promise<Res> {
  const k = cle();
  if (!k) return rep(500, { error: "SESSION_SECRET manquant ou trop court (16 caractères minimum)." });

  // Protection CSRF : une requête POST doit venir de notre propre site.
  if (req.method === "POST" && req.headers.origin) {
    let hoteOrigine = "";
    try {
      hoteOrigine = new URL(req.headers.origin).host;
    } catch {
      /* origine illisible : refusée plus bas */
    }
    if (hoteOrigine !== req.host) return rep(403, { error: "Origine refusée" });
  }

  // ---- Mon Bureau Numérique ----

  if (req.path === "/api/login" && req.method === "POST") {
    if (bloque(req.ip)) return rep(429, { error: "Trop d'essais. Réessaie dans quelques minutes." });
    const body = lireJson(req);
    if (!body) return rep(400, { error: "Requête invalide" });
    const { etab, user, pass } = body;
    if (typeof etab !== "string" || !etab.trim() || etab.length > 200) {
      return rep(400, { error: "Indique ton établissement." });
    }
    if (typeof user !== "string" || typeof pass !== "string" || !user || !pass || user.length > 100 || pass.length > 200) {
      return rep(400, { error: "Identifiant et mot de passe requis." });
    }
    try {
      const client = new MbnClient(etab);
      await client.login(user.trim(), pass);
      const jeton = jetonMbn(client, client.etab, k);
      if (jeton.length > MAX_JETON) return rep(500, { error: "Session trop volumineuse." });
      echecs.delete(req.ip);
      return rep(200, { ok: true }, [cookieMbn(jeton, IDLE_MS / 1000, req.secure)]);
    } catch (e) {
      if (e instanceof ErreurEtab) {
        noterEchec(req.ip); // limite aussi les essais au hasard de noms d'établissements
        console.error("Erreur établissement :", e.detail);
        return rep(400, { error: "Établissement introuvable. Vérifie l'adresse (ex. lyc-vincent).", detail: e.detail });
      }
      if (e instanceof ErreurAuth) {
        noterEchec(req.ip);
        return rep(401, { error: "Identifiant ou mot de passe incorrect." });
      }
      console.error("Erreur login :", decrire(e));
      return rep(502, { error: "Connexion à Mon Bureau Numérique impossible.", detail: decrire(e) });
    }
  }

  if (req.path === "/api/logout" && req.method === "POST") {
    // On efface aussi le lien Pronote (appareil partagé).
    return rep(200, { ok: true }, [cookieMbn("", 0, req.secure), cookiePronote("", 0, req.secure)]);
  }

  if (req.path === "/api/devoirs" && req.method === "GET") {
    return avecClient(req, k, async (client) => ({ misAJour: Date.now(), devoirs: await client.devoirs() }));
  }

  // ---- Messagerie (Zimbra) ----

  if (req.path === "/api/messages" && req.method === "GET") {
    const dossier = req.query.get("dossier") === "sent" ? "sent" : "inbox";
    const terme = (req.query.get("q") ?? "").trim().slice(0, 80).replace(/["\\()]/g, " ");
    const offset = Math.max(0, Math.min(Number(req.query.get("offset")) || 0, 1000));
    const resume = req.query.has("resume");
    return avecClient(req, k, async (client) => {
      const z = await client.ouvrirMessagerie();
      const liste = await z.liste(dossier, terme, offset, resume ? 4 : 25);
      return resume ? { ...liste, nonLus: await z.nonLus() } : liste;
    });
  }

  if (req.path === "/api/message" && req.method === "GET") {
    const id = req.query.get("id") ?? "";
    return avecClient(req, k, async (client) => (await client.ouvrirMessagerie()).message(id));
  }

  // ---- Pronote ----

  if (req.path === "/api/pronote/link" && req.method === "POST") {
    if (bloque(req.ip)) return rep(429, { error: "Trop d'essais. Réessaie dans quelques minutes." });
    const body = lireJson(req);
    if (!body || typeof body.qr !== "string" || typeof body.pin !== "string") {
      return rep(400, { error: "QR code et code à 4 chiffres requis." });
    }
    try {
      const lien = await deps.lierParQr(body.qr, body.pin.trim());
      const jeton = sceller({ l: lien, x: Date.now() + PRONOTE_MS } satisfies ContenuPronote, k);
      if (jeton.length > MAX_JETON) return rep(500, { error: "Lien Pronote trop volumineux." });
      echecs.delete(req.ip);
      return rep(200, { ok: true }, [cookiePronote(jeton, PRONOTE_MS / 1000, req.secure)]);
    } catch (e) {
      const err = e instanceof ErreurPronote ? e : new ErreurPronote("Erreur Pronote inattendue.", "AUTRE");
      if (err.code === "PIN" || err.code === "QR") noterEchec(req.ip);
      console.error("Erreur liaison Pronote :", err.code, err.message);
      return rep(err.code === "RESEAU" || err.code === "IP" || err.code === "AUTRE" ? 502 : 400, { error: err.message, code: err.code });
    }
  }

  if (req.path === "/api/pronote/unlink" && req.method === "POST") {
    return rep(200, { ok: true }, [cookiePronote("", 0, req.secure)]);
  }

  if (req.path === "/api/pronote/notes" && req.method === "GET") {
    const jeton = lireCookie(req, "pn");
    const contenu = jeton ? ouvrir<ContenuPronote>(jeton, k) : null;
    if (!contenu || !contenu.l || typeof contenu.l.token !== "string") {
      return rep(401, { error: "Pronote n'est pas lié.", code: "NON_LIE" });
    }
    const r = await deps.lireNotes(contenu.l, req.query.get("periode") ?? undefined);

    // Le jeton Pronote change à chaque connexion : on enregistre toujours le nouveau.
    const cookies =
      r.erreur && r.erreur.code === "LIEN"
        ? [cookiePronote("", 0, req.secure)]
        : [cookiePronote(sceller({ l: r.lien, x: Date.now() + PRONOTE_MS } satisfies ContenuPronote, k), PRONOTE_MS / 1000, req.secure)];

    if (r.notes) return rep(200, r.notes, cookies);
    const err = r.erreur ?? new ErreurPronote("Erreur Pronote inattendue.", "AUTRE");
    console.error("Erreur notes Pronote :", err.code, err.message);
    return rep(err.code === "LIEN" ? 401 : 502, { error: err.message, code: err.code }, cookies);
  }

  return rep(404, { error: "Introuvable" });
}
