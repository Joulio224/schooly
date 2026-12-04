// Messagerie de Mon Bureau Numérique : c'est un serveur Zimbra, atteint par authentification unique (CAS).
// On utilise son API JSON officielle. Lecture seule : liste, lecture d'un message, marquage « lu ».

import * as cheerio from "cheerio";
import type { Session } from "./session.js";

export class ErreurMessagerie extends Error {
  constructor(message: string, readonly code: "SESSION" | "ZIMBRA" = "ZIMBRA") {
    super(message);
  }
}

// ZIMBRA_URL ne sert qu'aux tests automatiques.
const HOTE_DEFAUT = process.env.ZIMBRA_URL ?? "https://zimbra.monbureaunumerique.fr";

export type Dossier = "inbox" | "sent";

export interface Resume {
  id: string;
  sujet: string;
  apercu: string;
  date: number; // ms
  de: string;
  deAdresse: string;
  destinataires: string[];
  nonLu: boolean;
  pieceJointe: boolean;
}

export interface Complet extends Resume {
  texte: string;
  piecesJointes: string[];
}

export interface Liste {
  messages: Resume[];
  encore: boolean; // d'autres messages existent
}

// --- Lecture des réponses Zimbra (JSON peu typé) ---

/* eslint-disable @typescript-eslint/no-explicit-any */

function adresses(m: any, type: string): { nom: string; adresse: string }[] {
  const liste: any[] = Array.isArray(m?.e) ? m.e : [];
  return liste
    .filter((x) => x?.t === type)
    .map((x) => ({ nom: String(x.p ?? x.d ?? x.a ?? ""), adresse: String(x.a ?? "") }));
}

export function lireResume(m: any): Resume {
  const exp = adresses(m, "f")[0];
  const flags = String(m?.f ?? "");
  return {
    id: String(m?.id ?? ""),
    sujet: String(m?.su ?? "") || "(sans objet)",
    apercu: String(m?.fr ?? ""),
    date: Number(m?.d ?? 0),
    de: exp?.nom ?? "",
    deAdresse: exp?.adresse ?? "",
    destinataires: adresses(m, "t").map((x) => x.nom || x.adresse),
    nonLu: flags.includes("u"),
    pieceJointe: flags.includes("a"),
  };
}

interface Parties {
  plain: string[];
  html: string[];
  pj: string[];
}

function parcourir(mp: any, acc: Parties): void {
  for (const p of Array.isArray(mp) ? mp : []) {
    const ct = String(p?.ct ?? "").toLowerCase();
    if (p?.filename || p?.cd === "attachment") {
      if (p.filename) acc.pj.push(String(p.filename));
    } else if (ct === "text/plain" && typeof p.content === "string") acc.plain.push(p.content);
    else if (ct === "text/html" && typeof p.content === "string") acc.html.push(p.content);
    if (Array.isArray(p?.mp)) parcourir(p.mp, acc);
  }
}

/** Transforme du HTML en texte brut lisible (jamais de HTML renvoyé au navigateur). */
export function htmlEnTexte(html: string): string {
  const $ = cheerio.load(html);
  $("script, style, head").remove();
  $("br").replaceWith("\n");
  $("p, div, li, tr, h1, h2, h3, h4, h5, h6, blockquote").each((_, el) => {
    $(el).append("\n");
  });
  return $.root().text().replace(/\u00a0/g, " ").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

export function lireComplet(m: any): Complet {
  const acc: Parties = { plain: [], html: [], pj: [] };
  parcourir(m?.mp, acc);
  const texte = (acc.plain.join("\n\n").trim() || htmlEnTexte(acc.html.join("\n"))).slice(0, 30_000);
  return { ...lireResume(m), texte, piecesJointes: acc.pj };
}

// --- Client ---

export class Zimbra {
  private constructor(
    private session: Session,
    private csrf: string,
    private hote: string,
  ) {}

  /** Se connecte à Zimbra par le CAS déjà ouvert dans la session MBN. */
  static async ouvrir(session: Session, hote: string = HOTE_DEFAUT): Promise<Zimbra> {
    const r = await session.request(`${hote}//service/extension/zm_skolengo/cas/launch`);
    const m = /window\.csrfToken\s*=\s*"([^"]+)"/.exec(r.text);
    if (!m || !r.url.startsWith(hote)) throw new ErreurMessagerie("Session de messagerie expirée.", "SESSION");
    return new Zimbra(session, m[1], hote);
  }

  private async soap(nom: string, ns: string, corps: Record<string, unknown>): Promise<any> {
    const r = await this.session.request(`${this.hote}/service/soap/${nom}`, {
      json: {
        Header: { context: { _jsns: "urn:zimbra", userAgent: { name: "Schooly", version: "1.0" } } },
        Body: { [nom]: { _jsns: ns, ...corps } },
      },
      headers: { "X-Zimbra-Csrf-Token": this.csrf, Accept: "application/json" },
    });
    let j: any;
    try {
      j = JSON.parse(r.text);
    } catch {
      throw new ErreurMessagerie(`Réponse Zimbra illisible (HTTP ${r.status}).`);
    }
    const fault = j?.Body?.Fault;
    if (fault) {
      const code = String(fault?.Detail?.Error?.Code ?? "");
      if (/AUTH|csrf/i.test(code)) throw new ErreurMessagerie("Session de messagerie expirée.", "SESSION");
      throw new ErreurMessagerie(`Zimbra : ${code || fault?.Reason?.Text || "erreur"}`.slice(0, 160));
    }
    const reponse = j?.Body?.[nom.replace(/Request$/, "Response")];
    if (!reponse) throw new ErreurMessagerie(`Réponse Zimbra inattendue (HTTP ${r.status}).`);
    return reponse;
  }

  async liste(dossier: Dossier, terme = "", offset = 0, limite = 25): Promise<Liste> {
    const q = `in:${dossier}` + (terme ? ` ${terme}` : "");
    const r = await this.soap("SearchRequest", "urn:zimbraMail", {
      types: "message",
      query: q,
      limit: limite,
      offset,
      sortBy: "dateDesc",
      fetch: 0,
    });
    const msgs: any[] = Array.isArray(r.m) ? r.m : [];
    return { messages: msgs.map(lireResume), encore: !!r.more };
  }

  /** Nombre de messages non lus dans la boîte de réception (plafonné à 99). */
  async nonLus(): Promise<number> {
    const r = await this.soap("SearchRequest", "urn:zimbraMail", {
      types: "message",
      query: "in:inbox is:unread",
      limit: 99,
      fetch: 0,
    });
    return Array.isArray(r.m) ? r.m.length : 0;
  }

  async message(id: string, marquerLu = true): Promise<Complet> {
    if (!/^[\w:.-]{1,64}$/.test(id)) throw new ErreurMessagerie("Identifiant de message invalide.");
    const r = await this.soap("GetMsgRequest", "urn:zimbraMail", { m: { id, html: 1, max: 200_000 } });
    const m = Array.isArray(r.m) ? r.m[0] : null;
    if (!m) throw new ErreurMessagerie("Message introuvable.");
    const complet = lireComplet(m);
    if (marquerLu && complet.nonLu) {
      await this.soap("MsgActionRequest", "urn:zimbraMail", { action: { id, op: "read" } }).catch(() => undefined);
    }
    return { ...complet, nonLu: false };
  }
}
