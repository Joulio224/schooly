// Serveur LOCAL (npm run start) : sert le dossier web/ et l'API. Sur Netlify, c'est
// netlify/functions/api.ts qui joue ce rôle.

import { createServer, type IncomingMessage } from "node:http";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { handleApi } from "./core.js";

const PORT = Number(process.env.PORT ?? 3000);
// 127.0.0.1 = accessible seulement depuis cet ordinateur (plus sûr).
// 0.0.0.0 = accessible aussi depuis les autres appareils du même Wi-Fi (ex. ton iPhone).
const HOST = process.env.HOST ?? "127.0.0.1";
const WEB_DIR = fileURLToPath(new URL("../../web/", import.meta.url));

if (!process.env.SESSION_SECRET) {
  // En local, une clé aléatoire suffit (les sessions sont perdues à chaque redémarrage).
  process.env.SESSION_SECRET = randomBytes(32).toString("hex");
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

function lireCorps(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let taille = 0;
    const morceaux: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      taille += c.length;
      if (taille <= 11_000) morceaux.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(morceaux).toString("utf8")));
    req.on("error", () => resolve(""));
  });
}

createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://localhost");

    if (url.pathname.startsWith("/api/")) {
      const headers: Record<string, string | undefined> = {};
      for (const [nom, v] of Object.entries(req.headers)) headers[nom] = Array.isArray(v) ? v.join(", ") : v;
      const r = await handleApi({
        method: req.method ?? "GET",
        path: url.pathname,
        query: url.searchParams,
        headers,
        body: req.method === "POST" ? await lireCorps(req) : "",
        ip: req.socket.remoteAddress ?? "?",
        host: req.headers.host ?? "",
        secure: false,
      });
      res.writeHead(r.status, r.cookies.length ? { ...r.headers, "Set-Cookie": r.cookies } : r.headers);
      res.end(r.body);
      return;
    }

    // Fichiers statiques du dossier web/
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
    console.log(`  http://${HOST}:${PORT} (seulement depuis cet ordinateur ; mets HOST=0.0.0.0 dans server/.env pour l'iPhone)`);
  }
});
