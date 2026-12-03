// Fonction Netlify : reçoit toutes les requêtes /api/* et les confie à la logique commune.

import { handleApi } from "../../server/src/core.js";

export default async (req: Request, context: { ip?: string }): Promise<Response> => {
  const url = new URL(req.url);
  const headers: Record<string, string> = {};
  req.headers.forEach((valeur, nom) => {
    headers[nom.toLowerCase()] = valeur;
  });
  const body = req.method === "GET" || req.method === "HEAD" ? "" : (await req.text()).slice(0, 11_000);

  const r = await handleApi({
    method: req.method,
    path: url.pathname,
    query: url.searchParams,
    headers,
    body,
    ip: context?.ip ?? headers["x-nf-client-connection-ip"] ?? "?",
    host: url.host,
    secure: url.protocol === "https:",
  });
  return new Response(r.body, { status: r.status, headers: r.headers });
};

export const config = { path: "/api/*" };
