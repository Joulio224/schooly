import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";
import { networkInterfaces } from "node:os";
import { fileURLToPath } from "node:url";
import { ErreurAuth, ErreurEtab, ErreurSession, MbnClient, type Devoir } from "./mbn.js";

const PORT = Number(process.env.PORT ?? 3000);
// 127.0.0.1 = accessible seulement depuis cet ordinateur (plus sûr).
// 0.0.0.0 = accessible aussi depuis les autres appareils du même Wi-Fi (ex. ton iPhone).
const HOST = process.env.HOST ?? "127.0.0.1";
// À mettre à 1 seulement si le site est servi en HTTPS (le cookie de session devient "Secure").
const COOKIE_SECURE = process.env.COOKIE_SECURE === "1";
// À mettre à 1 seulement derrière un proxy de confiance (Tailscale, Cloudflare…) pour lire la vraie IP.
const TRUST_PROXY = process.env.TRUST_PROXY === "1";
const WEB_DIR = fileURLToPath(new URL("../../web/", import.meta.url));
const CACHE_MS = 60_000;
const IDLE_MS = 2 * 60 * 60 * 1000; // session inactive supprimée après 2 h
const MAX_ECHECS = 5; // tentatives de connexion ratées autorisées...
const FENETRE_MS = 10 * 60 * 1000; // ...par tranche de 10 min et par adresse IP

// --- Sessions (en mémoire uniquement : aucun mot de passe n'est conservé) ---

interface Sess {
  client: MbnClient;
  last: number;
  cache: { at: number; devoirs: Devoir[] } | null;
}
const sessions = new Map<string, Sess>();

setInterval(() => {
  for (const [id, s] of sessions) if (Date.now() - s.last > IDLE_MS) sessions.delete(id);
  for (const [ip, e] of echecs) if (Date.now() - e.debut > FENETRE_MS) echecs.delete(ip);
}, 60_000).unref();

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

// --- Utilitaires HTTP ---

function envoyer(res: ServerResponse, code: number, data: unknown, extra: Record<string, string> = {}): void {
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extra,
  });
  res.end(JSON.stringify(data));
}

function lireJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let taille = 0;
    const morceaux: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      taille += c.length;
      if (taille > 10_000) {
        reject(new Error("Requête trop grosse"));
        req.destroy();
      } else morceaux.push(c);
    });
    req.on("end", () => {
      try {
        const v: unknown = JSON.parse(Buffer.concat(morceaux).toString("utf8"));
        resolve(typeof v === "object" && v !== null ? (v as Record<string, unknown>) : {});
      } catch {
        reject(new Error("JSON invalide"));
      }
    });
    req.on("error", reject);
  });
}

function sidDe(req: IncomingMessage): string | null {
  const m = /(?:^|;\s*)sid=([a-f0-9]{64})/.exec(req.headers.cookie ?? "");
  return m ? m[1] : null;
}

const cookieSid = (valeur: string, maxAge: number): string =>
  `sid=${valeur}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${COOKIE_SECURE ? "; Secure" : ""}`;

function ipDe(req: IncomingMessage): string {
  if (TRUST_PROXY) {
    const f = req.headers["x-forwarded-for"];
    const v = Array.isArray(f) ? f[0] : f;
    if (v) return v.split(",")[0].trim();
  }
  return req.socket.remoteAddress ?? "?";
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

const SECURITE = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
};

// --- Routes ---

async function api(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const ip = ipDe(req);

  // Protection CSRF : une requête POST doit venir de notre propre site.
  if (req.method === "POST" && req.headers.origin) {
    if (new URL(req.headers.origin).host !== req.headers.host) return envoyer(res, 403, { error: "Origine refusée" });
  }

  if (url.pathname === "/api/login" && req.method === "POST") {
    if (bloque(ip)) return envoyer(res, 429, { error: "Trop d'essais. Réessaie dans quelques minutes." });
    let body: Record<string, unknown>;
    try {
      body = await lireJson(req);
    } catch {
      return envoyer(res, 400, { error: "Requête invalide" });
    }
    const { etab, user, pass } = body;
    if (typeof etab !== "string" || !etab.trim() || etab.length > 200) {
      return envoyer(res, 400, { error: "Indique ton établissement." });
    }
    if (typeof user !== "string" || typeof pass !== "string" || !user || !pass || user.length > 100 || pass.length > 200) {
      return envoyer(res, 400, { error: "Identifiant et mot de passe requis." });
    }
    try {
      const client = new MbnClient(etab);
      await client.login(user.trim(), pass);
      const id = randomBytes(32).toString("hex");
      sessions.set(id, { client, last: Date.now(), cache: null });
      echecs.delete(ip);
      return envoyer(res, 200, { ok: true }, { "Set-Cookie": cookieSid(id, IDLE_MS / 1000) });
    } catch (e) {
      if (e instanceof ErreurEtab) {
        noterEchec(ip); // limite aussi les essais au hasard de noms d'établissements
        return envoyer(res, 400, { error: "Établissement introuvable. Vérifie l'adresse (ex. lyc-vincent)." });
      }
      if (e instanceof ErreurAuth) {
        noterEchec(ip);
        return envoyer(res, 401, { error: "Identifiant ou mot de passe incorrect." });
      }
      console.error("Erreur login :", e instanceof Error ? e.message : e);
      return envoyer(res, 502, { error: "Connexion à Mon Bureau Numérique impossible." });
    }
  }

  if (url.pathname === "/api/logout" && req.method === "POST") {
    const id = sidDe(req);
    if (id) sessions.delete(id);
    return envoyer(res, 200, { ok: true }, { "Set-Cookie": cookieSid("", 0) });
  }

  if (url.pathname === "/api/devoirs" && req.method === "GET") {
    const id = sidDe(req);
    const s = id ? sessions.get(id) : undefined;
    if (!id || !s) return envoyer(res, 401, { error: "Non connecté" });
    s.last = Date.now();
    try {
      if (url.searchParams.has("refresh") || !s.cache || Date.now() - s.cache.at > CACHE_MS) {
        s.cache = { at: Date.now(), devoirs: await s.client.devoirs() };
      }
      return envoyer(res, 200, { misAJour: s.cache.at, devoirs: s.cache.devoirs });
    } catch (e) {
      if (e instanceof ErreurSession) {
        sessions.delete(id);
        return envoyer(res, 401, { error: "Session expirée, reconnecte-toi." }, { "Set-Cookie": cookieSid("", 0) });
      }
      console.error("Erreur devoirs :", e instanceof Error ? e.message : e);
      return envoyer(res, 502, { error: "Impossible de lire les devoirs." });
    }
  }

  envoyer(res, 404, { error: "Introuvable" });
}

async function statique(res: ServerResponse, url: URL): Promise<void> {
  let rel: string;
  try {
    rel = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname).replace(/^\/+/, "");
  } catch {
    res.writeHead(400).end("Requête invalide");
    return;
  }
  const fichier = normalize(join(WEB_DIR, rel));
  if (!fichier.startsWith(WEB_DIR.endsWith(sep) ? WEB_DIR : WEB_DIR + sep)) {
    res.writeHead(403).end("Interdit");
    return;
  }
  try {
    const data = await readFile(fichier);
    res.writeHead(200, { "Content-Type": TYPES[extname(fichier)] ?? "application/octet-stream", ...SECURITE });
    res.end(data);
  } catch {
    res.writeHead(404).end("Introuvable");
  }
}

createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname.startsWith("/api/")) await api(req, res, url);
    else await statique(res, url);
  } catch (e) {
    console.error("Erreur serveur :", e instanceof Error ? e.message : e);
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
}).listen(PORT, HOST, () => {
  console.log("Schooly est démarré :");
  if (HOST === "0.0.0.0") {
    console.log(`  sur cet ordinateur : http://localhost:${PORT}`);
    for (const liste of Object.values(networkInterfaces())) {
      for (const a of liste ?? []) {
        if (a.family === "IPv4" && !a.internal) console.log(`  sur ton iPhone (même Wi-Fi) : http://${a.address}:${PORT}`);
      }
    }
  } else {
    console.log(`  http://${HOST}:${PORT} (seulement depuis cet ordinateur ; mets HOST=0.0.0.0 dans .env pour l'iPhone)`);
  }
});
