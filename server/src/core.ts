// Logique de l'API, indépendante de l'hébergeur (serveur local ET Netlify).
// La session est "sans état" : les cookies MBN sont chiffrés (AES-256-GCM) dans le cookie `sid`
// du navigateur. Rien n'est stocké côté serveur, et le mot de passe n'est jamais conservé.

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { ErreurAuth, ErreurEtab, ErreurSession, MbnClient, type CookieMbn } from "./mbn.js";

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
  body: string;
}

const IDLE_MS = 2 * 60 * 60 * 1000; // session valable 2 h après la dernière actualisation
const MAX_ECHECS = 5; // connexions ratées autorisées...
const FENETRE_MS = 10 * 60 * 1000; // ...par tranche de 10 min et par adresse IP (au mieux, par instance)
const MAX_BODY = 10_000;
const MAX_JETON = 3800; // un cookie ne doit pas dépasser ~4 Ko

interface Contenu {
  e: string; // établissement
  c: CookieMbn[]; // cookies MBN
  x: number; // expiration (ms)
}

// --- Chiffrement du jeton de session ---

export function cle(): Buffer | null {
  const s = process.env.SESSION_SECRET;
  return s && s.length >= 16 ? createHash("sha256").update(s).digest() : null;
}

export function sceller(contenu: Contenu, k: Buffer): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", k, iv);
  const enc = Buffer.concat([c.update(JSON.stringify(contenu), "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), enc]).toString("base64url");
}

export function ouvrir(jeton: string, k: Buffer): Contenu | null {
  try {
    const b = Buffer.from(jeton, "base64url");
    if (b.length < 29) return null;
    const d = createDecipheriv("aes-256-gcm", k, b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    const clair = Buffer.concat([d.update(b.subarray(28)), d.final()]).toString("utf8");
    const v = JSON.parse(clair) as Contenu;
    return typeof v.e === "string" && Array.isArray(v.c) && v.x > Date.now() ? v : null;
  } catch {
    return null;
  }
}

// --- Limitation des essais de connexion ---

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

function rep(status: number, data: unknown, extra: Record<string, string> = {}): Res {
  return {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...extra,
    },
    body: JSON.stringify(data),
  };
}

const cookieSid = (valeur: string, maxAgeS: number, secure: boolean): string =>
  `sid=${valeur}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeS}${secure ? "; Secure" : ""}`;

function jetonDe(req: Req): string | null {
  const m = /(?:^|;\s*)sid=([A-Za-z0-9_-]+)/.exec(req.headers.cookie ?? "");
  return m ? m[1] : null;
}

// --- Routes ---

export async function handleApi(req: Req): Promise<Res> {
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

  if (req.path === "/api/login" && req.method === "POST") {
    if (bloque(req.ip)) return rep(429, { error: "Trop d'essais. Réessaie dans quelques minutes." });
    if (req.body.length > MAX_BODY) return rep(400, { error: "Requête invalide" });
    let body: Record<string, unknown>;
    try {
      const v: unknown = JSON.parse(req.body);
      body = typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {};
    } catch {
      return rep(400, { error: "Requête invalide" });
    }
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
      const jeton = sceller({ e: client.etab, c: client.exporterCookies(), x: Date.now() + IDLE_MS }, k);
      if (jeton.length > MAX_JETON) return rep(500, { error: "Session trop volumineuse." });
      echecs.delete(req.ip);
      return rep(200, { ok: true }, { "Set-Cookie": cookieSid(jeton, IDLE_MS / 1000, req.secure) });
    } catch (e) {
      if (e instanceof ErreurEtab) {
        noterEchec(req.ip); // limite aussi les essais au hasard de noms d'établissements
        return rep(400, { error: "Établissement introuvable. Vérifie l'adresse (ex. lyc-vincent)." });
      }
      if (e instanceof ErreurAuth) {
        noterEchec(req.ip);
        return rep(401, { error: "Identifiant ou mot de passe incorrect." });
      }
      console.error("Erreur login :", e instanceof Error ? e.message : e);
      return rep(502, { error: "Connexion à Mon Bureau Numérique impossible." });
    }
  }

  if (req.path === "/api/logout" && req.method === "POST") {
    return rep(200, { ok: true }, { "Set-Cookie": cookieSid("", 0, req.secure) });
  }

  if (req.path === "/api/devoirs" && req.method === "GET") {
    const jeton = jetonDe(req);
    const contenu = jeton ? ouvrir(jeton, k) : null;
    if (!contenu) return rep(401, { error: "Non connecté" });
    try {
      const client = MbnClient.depuis(contenu.e, contenu.c);
      const devoirs = await client.devoirs();
      // On renouvelle le jeton (durée glissante) avec les cookies éventuellement mis à jour.
      const maintenant = Date.now();
      const neuf = sceller({ e: contenu.e, c: client.exporterCookies(), x: maintenant + IDLE_MS }, k);
      return rep(200, { misAJour: maintenant, devoirs }, { "Set-Cookie": cookieSid(neuf, IDLE_MS / 1000, req.secure) });
    } catch (e) {
      if (e instanceof ErreurSession) {
        return rep(401, { error: "Session expirée, reconnecte-toi." }, { "Set-Cookie": cookieSid("", 0, req.secure) });
      }
      console.error("Erreur devoirs :", e instanceof Error ? e.message : e);
      return rep(502, { error: "Impossible de lire les devoirs." });
    }
  }

  return rep(404, { error: "Introuvable" });
}
