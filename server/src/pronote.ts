// Connexion à Pronote (bibliothèque Pawnote, licence GPL-3.0) : liaison par QR code puis lecture des notes.
// Aucun mot de passe n'est utilisé : Pronote délivre un jeton, renouvelé à chaque connexion.

import { randomUUID } from "node:crypto";
import {
  AccountKind,
  AuthenticateError,
  BadCredentialsError,
  GradeKind,
  PageUnavailableError,
  RateLimitedError,
  SuspendedIPError,
  TabLocation,
  createSessionHandle,
  gradesOverview,
  loginQrCode,
  loginToken,
  type GradeValue,
  type GradesOverview,
  type Period,
} from "pawnote";

/** Ce qu'il faut garder (chiffré dans un cookie) pour se reconnecter à Pronote. */
export interface LienPronote {
  url: string;
  kind: number;
  username: string;
  token: string;
  deviceUUID: string;
  navigatorIdentifier: string;
}

export type CodeErreur = "QR" | "PIN" | "HOTE" | "IP" | "LIEN" | "RESEAU" | "AUTRE";

export class ErreurPronote extends Error {
  constructor(message: string, readonly code: CodeErreur) {
    super(message);
  }
}

export interface NoteLue {
  id: string;
  matiere: string;
  date: string; // ISO
  note: string;
  sur: string;
  coef: number;
  moyenneClasse: string | null;
  min: string | null;
  max: string | null;
  commentaire: string;
}

export interface MatiereLue {
  nom: string;
  moyenne: string | null;
  moyenneClasse: string | null;
}

export interface Notes {
  periodes: { id: string; nom: string }[];
  periode: { id: string; nom: string };
  moyenneGenerale: string | null;
  moyenneClasse: string | null;
  matieres: MatiereLue[];
  notes: NoteLue[];
}

// --- Sécurité : le serveur ne contacte que de vrais serveurs Pronote ---

function hotesAutorises(): string[] {
  const perso = (process.env.PRONOTE_HOTES ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return [".index-education.net", ...perso];
}

export function verifierUrlPronote(brut: unknown): string {
  if (typeof brut !== "string") throw new ErreurPronote("Adresse Pronote invalide.", "QR");
  let u: URL;
  try {
    u = new URL(brut);
  } catch {
    throw new ErreurPronote("Adresse Pronote invalide.", "QR");
  }
  const h = u.hostname.toLowerCase();
  const ok = u.protocol === "https:" && !/^[\d.]+$/.test(h) && !h.includes(":") && hotesAutorises().some((s) => h === s.replace(/^\./, "") || h.endsWith(s));
  if (!ok) throw new ErreurPronote("Ce serveur Pronote n'est pas autorisé.", "HOTE");
  return u.toString();
}

// --- Formatage ---

const fr = (n: number): string => String(Math.round(n * 100) / 100).replace(".", ",");

export function formaterValeur(v: GradeValue | undefined): string | null {
  if (!v) return null;
  switch (v.kind) {
    case GradeKind.Grade:
      return fr(v.points);
    case GradeKind.Absent:
      return "Abs";
    case GradeKind.Exempted:
      return "Disp";
    case GradeKind.NotGraded:
      return "N.Not";
    case GradeKind.Unfit:
      return "Inapte";
    case GradeKind.Unreturned:
      return "N.Rendu";
    case GradeKind.AbsentZero:
      return "Abs (0)";
    case GradeKind.UnreturnedZero:
      return "N.Rendu (0)";
    case GradeKind.Congratulations:
      return "Félicitations";
    default:
      return null;
  }
}

export function formaterNotes(g: GradesOverview, periodes: Period[], periode: Period): Notes {
  return {
    periodes: periodes.map((p) => ({ id: p.id, nom: p.name })),
    periode: { id: periode.id, nom: periode.name },
    moyenneGenerale: formaterValeur(g.overallAverage),
    moyenneClasse: formaterValeur(g.classAverage),
    matieres: g.subjectsAverages.map((s) => ({
      nom: s.subject.name,
      moyenne: formaterValeur(s.student),
      moyenneClasse: formaterValeur(s.class_average),
    })),
    notes: [...g.grades]
      .sort((a, b) => b.date.getTime() - a.date.getTime())
      .map((n) => ({
        id: n.id,
        matiere: n.subject.name,
        date: n.date.toISOString(),
        note: formaterValeur(n.value) ?? "",
        sur: formaterValeur(n.outOf) ?? "20",
        coef: n.coefficient,
        moyenneClasse: formaterValeur(n.average),
        min: formaterValeur(n.min),
        max: formaterValeur(n.max),
        commentaire: n.comment ?? "",
      })),
  };
}

function traduire(e: unknown): ErreurPronote {
  if (e instanceof ErreurPronote) return e;
  if (e instanceof BadCredentialsError || e instanceof AuthenticateError) return new ErreurPronote("QR code ou code à 4 chiffres refusé.", "PIN");
  if (e instanceof SuspendedIPError) return new ErreurPronote("Pronote a suspendu l'adresse du serveur.", "IP");
  if (e instanceof RateLimitedError) return new ErreurPronote("Trop de tentatives, réessaie plus tard.", "AUTRE");
  if (e instanceof PageUnavailableError) return new ErreurPronote("Page Pronote introuvable.", "HOTE");
  const nom = e instanceof Error ? e.name : "";
  const msg = e instanceof Error ? e.message : "erreur inconnue";
  if (msg === "fetch failed" || nom === "TypeError") return new ErreurPronote("Pronote injoignable depuis le serveur.", "RESEAU");
  return new ErreurPronote(`${nom || "Erreur"} : ${msg}`.slice(0, 160), "AUTRE");
}

// --- Liaison par QR code ---

/** `qrTexte` = contenu du QR code (JSON), `pin` = code à 4 chiffres choisi à la création du QR code. */
export async function lierParQr(qrTexte: string, pin: string): Promise<LienPronote> {
  if (!/^\d{4}$/.test(pin)) throw new ErreurPronote("Le code doit faire 4 chiffres.", "PIN");
  let qr: { jeton?: unknown; login?: unknown; url?: unknown };
  try {
    qr = JSON.parse(qrTexte);
  } catch {
    throw new ErreurPronote("Ce texte n'est pas un QR code Pronote.", "QR");
  }
  if (typeof qr.jeton !== "string" || typeof qr.login !== "string") throw new ErreurPronote("Ce texte n'est pas un QR code Pronote.", "QR");
  const url = verifierUrlPronote(qr.url);

  try {
    const deviceUUID = randomUUID();
    const session = createSessionHandle();
    const info = await loginQrCode(session, { deviceUUID, pin, qr: { jeton: qr.jeton, login: qr.login, url } });
    return { url: info.url, kind: info.kind, username: info.username, token: info.token, deviceUUID, navigatorIdentifier: info.navigatorIdentifier };
  } catch (e) {
    throw traduire(e);
  }
}

// --- Lecture des notes ---

/**
 * Se reconnecte avec le jeton, lit les notes et renvoie AUSSI le nouveau jeton (à conserver !).
 * Si la lecture échoue après la connexion, le nouveau jeton est quand même renvoyé.
 */
export async function lireNotes(
  lien: LienPronote,
  periodeId?: string,
): Promise<{ lien: LienPronote; notes?: Notes; erreur?: ErreurPronote }> {
  verifierUrlPronote(lien.url);
  const session = createSessionHandle();
  let neuf: LienPronote;
  try {
    const info = await loginToken(session, {
      url: lien.url,
      kind: lien.kind as AccountKind,
      username: lien.username,
      token: lien.token,
      deviceUUID: lien.deviceUUID,
      navigatorIdentifier: lien.navigatorIdentifier,
    });
    neuf = { ...lien, url: info.url, kind: info.kind, username: info.username, token: info.token, navigatorIdentifier: info.navigatorIdentifier };
  } catch (e) {
    const err = traduire(e);
    // Jeton refusé : le lien n'est plus valable, il faut refaire un QR code.
    return { lien, erreur: err.code === "PIN" ? new ErreurPronote("Liaison Pronote expirée : refais un QR code.", "LIEN") : err };
  }

  try {
    const onglet = session.userResource.tabs.get(TabLocation.Grades);
    if (!onglet || onglet.periods.length === 0) throw new ErreurPronote("L'onglet Notes n'est pas disponible sur ce compte.", "AUTRE");
    const periode = onglet.periods.find((p) => p.id === periodeId) ?? onglet.defaultPeriod ?? onglet.periods[0];
    const g = await gradesOverview(session, periode);
    return { lien: neuf, notes: formaterNotes(g, onglet.periods, periode) };
  } catch (e) {
    return { lien: neuf, erreur: traduire(e) };
  }
}
