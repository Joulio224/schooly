import * as cheerio from "cheerio";
import { Session, type Cookie, type Reponse } from "./session.js";
import { parseDevoirs, type Devoir } from "./parse.js";
import { Zimbra } from "./zimbra.js";

export type { Devoir };
export type CookieMbn = Cookie;

/** Identifiant ou mot de passe refusé. */
export class ErreurAuth extends Error {}
/** La session MBN a expiré : il faut se reconnecter. */
export class ErreurSession extends Error {}
/** Établissement introuvable ou nom invalide. `detail` aide à comprendre pourquoi (sans donnée secrète). */
export class ErreurEtab extends Error {
  constructor(message: string, readonly detail: string = "") {
    super(message);
  }
}

/** Texte court décrivant une erreur réseau (ex. "fetch failed / ENOTFOUND"), sans donnée secrète. */
export function decrire(e: unknown): string {
  if (!(e instanceof Error)) return "erreur inconnue";
  const cause = (e as { cause?: { code?: string; message?: string } }).cause;
  return [e.message, cause?.code ?? cause?.message].filter(Boolean).join(" / ");
}

/** Accepte "lyc-vincent" ou l'adresse complète collée depuis le navigateur. */
export function normaliserEtab(saisie: string): string {
  let s = saisie.trim().toLowerCase();
  if (s.includes(".") || s.includes("/")) {
    try {
      s = new URL(s.startsWith("http") ? s : `https://${s}`).hostname;
    } catch {
      /* on garde la saisie telle quelle, elle sera rejetée plus bas */
    }
    s = s.replace(/\.monbureaunumerique\.fr$/, "");
  }
  return s;
}

export class MbnClient {
  private session = new Session();
  private base: string;
  /** Sous-domaine normalisé de l'établissement, ex. "lyc-vincent" */
  readonly etab: string;

  /** etab = sous-domaine de l'établissement, ex. "lyc-vincent" (ou son adresse complète) */
  constructor(etab: string) {
    const e = normaliserEtab(etab);
    // Liste stricte : le serveur ne contacte jamais autre chose que *.monbureaunumerique.fr
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(e)) throw new ErreurEtab("Nom d'établissement invalide.");
    this.etab = e;
    this.base = `https://${e}.monbureaunumerique.fr`;
  }

  /** Recrée un client à partir de cookies de session sauvegardés (sans se reconnecter). */
  static depuis(etab: string, cookies: CookieMbn[]): MbnClient {
    const c = new MbnClient(etab);
    c.session.importer(cookies);
    return c;
  }

  /**
   * Cookies de session MBN à sauvegarder : ceux de l'établissement et, si `avecCas`,
   * ceux du CAS (nécessaires pour ouvrir la messagerie sans se reconnecter).
   */
  exporterCookies(avecCas = true): CookieMbn[] {
    const tous = [...this.session.cookiesPour(new URL(this.base)), ...(avecCas ? this.session.cookiesPour(new URL("https://cas.monbureaunumerique.fr/")) : [])];
    const vus = new Set<string>();
    return tous.filter((c) => {
      const cle = `${c.domain}|${c.path}|${c.name}`;
      return vus.has(cle) ? false : (vus.add(cle), true);
    });
  }

  /** Ouvre la messagerie (Zimbra) via l'authentification unique de MBN. */
  ouvrirMessagerie(hote?: string): Promise<Zimbra> {
    return Zimbra.ouvrir(this.session, hote);
  }

  /** Connexion via CAS -> EduConnect (SAML). Lève une erreur si ça échoue. */
  async login(user: string, pass: string): Promise<void> {
    let page: Reponse;
    try {
      page = await this.session.request(`${this.base}/sg.do?PROC=PAGE_ACCUEIL&ACTION=VALIDER`);
    } catch (e) {
      throw new ErreurEtab("Établissement introuvable.", "réseau : " + decrire(e));
    }
    // Pas redirigé vers la connexion et pas connecté : cette adresse n'est pas un ENT MBN.
    if (page.url.startsWith(this.base) && !this.csrfAccueil(page)) {
      const titre = /<title[^>]*>([^<]{0,60})/i.exec(page.text)?.[1]?.replace(/\s+/g, " ").trim() ?? "";
      throw new ErreurEtab("Établissement introuvable.", `HTTP ${page.status}${titre ? ', page « ' + titre + ' »' : ""}`);
    }

    // Page de choix du fournisseur (WAYF du CAS) : on choisit EduConnect (EDU)
    if (page.url.startsWith("https://cas.monbureaunumerique.fr/login")) {
      const service = new URL(page.url).searchParams.get("service") ?? "";
      page = await this.session.request(
        `https://cas.monbureaunumerique.fr/login?selection=EDU&service=${encodeURIComponent(service)}`,
      );
    }

    let credsEnvoyes = 0;
    for (let i = 0; i < 10; i++) {
      if (this.csrfAccueil(page)) return; // connecté

      const $ = cheerio.load(page.text);
      const saml = $("form").filter((_, f) => $(f).find('input[name="SAMLRequest"], input[name="SAMLResponse"]').length > 0).first();
      const auth = $("form#validerAuth").first();
      const relais = $('form[name="form1"]').first();

      if (saml.length) {
        page = await this.soumettre(page, $, saml, {});
      } else if (auth.length) {
        if (++credsEnvoyes > 1) throw new ErreurAuth("Identifiants refusés par EduConnect.");
        page = await this.soumettre(page, $, auth, {
          j_username: user,
          j_password: pass,
          _eventId_proceed: "",
        });
      } else if (relais.length) {
        page = await this.soumettre(page, $, relais, { _eventId_proceed: "" });
      } else {
        throw new Error(`Étape de connexion inconnue : ${page.url.split("?")[0]}`);
      }
    }
    throw new Error("Connexion impossible (trop d'étapes).");
  }

  /** Devoirs à venir. */
  async devoirs(): Promise<Devoir[]> {
    const r = await this.session.request(
      `${this.base}/sg.do?PROC=TRAVAIL_A_FAIRE&ACTION=AFFICHER_ELEVES_TAF&filtreAVenir=true&withTypesRemise=true&withRessourcesConsigne=true`,
    );
    if (!this.csrfAccueil(r)) throw new ErreurSession("Session expirée.");
    return parseDevoirs(r.text);
  }

  // --- utilitaires internes ---

  private csrfAccueil(page: Reponse): string | null {
    if (!page.url.startsWith(this.base)) return null;
    return cheerio.load(page.text)('meta[name="csrf-token"]').attr("content") ?? null;
  }

  private soumettre(
    page: Reponse,
    $: cheerio.CheerioAPI,
    form: cheerio.Cheerio<any>,
    surcharge: Record<string, string>,
  ): Promise<Reponse> {
    const champs: Record<string, string> = {};
    form.find("input[name]").each((_, inp) => {
      const type = ($(inp).attr("type") ?? "text").toLowerCase();
      if (type === "hidden") champs[$(inp).attr("name")!] = $(inp).attr("value") ?? "";
    });
    const action = new URL(form.attr("action") ?? "", page.url).toString();
    return this.session.request(action, { form: { ...champs, ...surcharge } });
  }
}
