import * as cheerio from "cheerio";
import { Session, type Reponse } from "./session.js";
import { parseDevoirs, type Devoir } from "./parse.js";

export type { Devoir };

/** Identifiant ou mot de passe refusé. */
export class ErreurAuth extends Error {}
/** La session MBN a expiré : il faut se reconnecter. */
export class ErreurSession extends Error {}

export class MbnClient {
  private session = new Session();
  private base: string;

  /** etab = sous-domaine de l'établissement, ex. "lyc-vincent" */
  constructor(etab: string) {
    this.base = `https://${etab}.monbureaunumerique.fr`;
  }

  /** Connexion via CAS -> EduConnect (SAML). Lève une erreur si ça échoue. */
  async login(user: string, pass: string): Promise<void> {
    let page = await this.session.request(`${this.base}/sg.do?PROC=PAGE_ACCUEIL&ACTION=VALIDER`);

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
