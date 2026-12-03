import * as cheerio from "cheerio";

export interface Devoir {
  id: string;
  matiere: string;
  titre: string;
  pourLe: string; // ex. "jeudi 3 décembre 2026"
  donneLe: string | null;
  fait: boolean;
  detail: string;
}

const clean = (s: string): string => s.replace(/\s+/g, " ").trim();

/** Lit la page "Travail à faire" (HTML) et renvoie la liste des devoirs. */
export function parseDevoirs(html: string): Devoir[] {
  const $ = cheerio.load(html);
  const out: Devoir[] = [];

  $(".js-taf-container").each((_, el) => {
    const c = $(el);
    const id = c.attr("data-id") ?? "";

    const matiereP = c.find("p.b-like").first().clone();
    matiereP.find("span").remove();
    const matiere = clean(matiereP.text());

    const titre = clean(c.find("a.js-taf__modal-trigger").first().text());

    const pour = clean(c.find(".col--xs-4 p").first().text()).replace(/^Pour le\s*/i, "");

    const modal = c.find(".js-taf__modal-content");
    const donne = clean(modal.text().match(/Donné le ([^\n]+?)(?=\s{2,}|$)/)?.[1] ?? "");
    const donneLe = donne ? donne : null;

    const fait = c.find(".js-taf__content span.icon[title]").toArray().some((i) => {
      return /fait/i.test($(i).attr("title") ?? "") && !/non/i.test($(i).attr("title") ?? "");
    });

    const detail = clean(modal.find(".panel--full p").text());

    out.push({ id, matiere, titre, pourLe: pour, donneLe, fait, detail });
  });

  return out;
}
