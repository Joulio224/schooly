// Schooly — interface (devoirs et messagerie : Mon Bureau Numérique ; notes : Pronote).
"use strict";

const $ = (id) => document.getElementById(id);
const VUES = ["accueil", "devoirs", "notes", "messages"];
const MOIS = ["janvier", "février", "mars", "avril", "mai", "juin", "juillet", "août", "septembre", "octobre", "novembre", "décembre"];
const MOIS_COURT = ["janv.", "févr.", "mars", "avr.", "mai", "juin", "juil.", "août", "sept.", "oct.", "nov.", "déc."];

// Tout ce qui est affiché passe par textContent : aucun texte reçu n'est interprété comme du HTML.
function el(tag, classe, texte) {
  const n = document.createElement(tag);
  if (classe) n.className = classe;
  if (texte !== undefined) n.textContent = texte;
  return n;
}

function bouton(texte, classe, action) {
  const b = el("button", classe, texte);
  b.type = "button";
  if (action) b.addEventListener("click", action);
  return b;
}

async function appel(chemin, options) {
  const r = await fetch(chemin, options);
  let data = {};
  try { data = await r.json(); } catch (e) { /* réponse vide */ }
  return { ok: r.ok, status: r.status, data };
}

// ---------- Dates ----------

function dateDe(texte) {
  const m = /(\d{1,2})\s+(\S+)\s+(\d{4})/.exec(texte || "");
  if (!m) return null;
  const mo = MOIS.indexOf(m[2].toLowerCase());
  return mo < 0 ? null : new Date(Number(m[3]), mo, Number(m[1]));
}

// "vendredi 4 décembre 2026" -> "Aujourd'hui" / "Demain" / "Lun. 7 déc."
function libelleJour(texte) {
  const d = dateDe(texte);
  if (!d) return texte;
  const auj = new Date();
  auj.setHours(0, 0, 0, 0);
  const diff = Math.round((d - auj) / 86400000);
  if (diff === 0) return "Aujourd'hui";
  if (diff === 1) return "Demain";
  if (diff < 0) return "En retard";
  const jour = texte.trim().split(/\s+/)[0];
  return jour.charAt(0).toUpperCase() + jour.slice(1, 3) + ". " + d.getDate() + " " + MOIS_COURT[d.getMonth()];
}

function dateCourte(ms) {
  const d = new Date(ms);
  const auj = new Date();
  if (d.toDateString() === auj.toDateString()) return d.toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
  const base = d.getDate() + " " + MOIS_COURT[d.getMonth()];
  return d.getFullYear() === auj.getFullYear() ? base : base + " " + d.getFullYear();
}

function heure(ms) {
  return new Date(ms).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" });
}

function joliMatiere(m) {
  const s = (m || "").toLowerCase();
  return (s.charAt(0).toUpperCase() + s.slice(1)).replace(/\blv(\d)\b/g, "LV$1");
}

// ---------- Etat ----------

const etat = {
  vue: "accueil",
  devoirs: null, devoirsAt: 0, filtre: "afaire", matiere: null,
  notes: null, notesLie: null, notesMessage: "", periode: null,
  resume: null,
  msg: { dossier: "inbox", q: "", liste: [], encore: false, charge: false, ouvert: null },
  derniereActivite: Date.now(),
};

function sessionExpiree(message) {
  etat.devoirs = null; etat.notes = null; etat.notesLie = null; etat.resume = null;
  etat.msg = { dossier: "inbox", q: "", liste: [], encore: false, charge: false, ouvert: null };
  $("badge").hidden = true;
  $("login-err").textContent = message && message !== "Non connecté" ? message : "";
  montrer("login");
}

function montrer(vue) {
  $("login").hidden = vue !== "login";
  $("app").hidden = vue !== "app";
  if (vue === "login") $("user").focus();
}

// ---------- Chargements ----------

async function chargerDevoirs() {
  const r = await appel("/api/devoirs");
  if (r.status === 401) { sessionExpiree(r.data.error); return false; }
  if (!r.ok) { etat.devoirsErreur = r.data.error || "Erreur serveur"; return true; }
  etat.devoirsErreur = null;
  etat.devoirs = r.data.devoirs;
  etat.devoirsAt = r.data.misAJour;
  return true;
}

async function chargerNotes(periode) {
  const r = await appel("/api/pronote/notes" + (periode ? "?periode=" + encodeURIComponent(periode) : ""));
  if (r.status === 401) {
    etat.notes = null; etat.notesLie = false;
    etat.notesMessage = r.data.code === "LIEN" ? r.data.error : "";
  } else if (!r.ok) {
    etat.notesLie = true; etat.notes = null;
    etat.notesMessage = (r.data.error || "Erreur serveur") + (r.data.code ? " [" + r.data.code + "]" : "");
    etat.notesErreur = true;
    return;
  } else {
    etat.notes = r.data; etat.notesLie = true; etat.periode = r.data.periode.id; etat.notesMessage = "";
  }
  etat.notesErreur = false;
}

async function chargerResume() {
  const r = await appel("/api/messages?resume=1");
  if (r.status === 401) { sessionExpiree(r.data.error); return false; }
  if (!r.ok) { etat.resume = { erreur: r.data.error || "Erreur serveur", detail: r.data.detail || "" }; return true; }
  etat.resume = r.data;
  majBadge(r.data.nonLus);
  return true;
}

function majBadge(n) {
  const b = $("badge");
  b.hidden = !n;
  b.textContent = n >= 99 ? "99+" : String(n || "");
}

// ---------- Navigation ----------

function montrerVue(v) {
  etat.vue = v;
  ecrire("schooly-vue", v);
  document.querySelectorAll(".vue").forEach((b) => b.classList.toggle("on", b.dataset.vue === v));
  for (const x of VUES) $("v-" + x).hidden = x !== v;
  window.scrollTo(0, 0);
  ouvrirVue(v, false);
}

async function ouvrirVue(v, force) {
  etat.derniereActivite = Date.now();
  if (v === "accueil") {
    if (force || !etat.devoirs || etat.notesLie === null || !etat.resume) {
      $("v-accueil").replaceChildren(el("p", "info", "Chargement…"));
      const [a] = await Promise.all([chargerDevoirs(), chargerNotes(null), chargerResume()]);
      if (a === false) return;
    }
    if (etat.vue === "accueil") rendreAccueil();
  } else if (v === "devoirs") {
    if (force || !etat.devoirs) {
      $("v-devoirs").replaceChildren(el("p", "info", "Chargement…"));
      if ((await chargerDevoirs()) === false) return;
    }
    if (etat.vue === "devoirs") rendreDevoirs();
  } else if (v === "notes") {
    if (force || etat.notesLie === null) {
      $("v-notes").replaceChildren(el("p", "info", "Chargement des notes…"));
      await chargerNotes(force ? etat.periode : null);
    }
    if (etat.vue === "notes") rendreNotes();
  } else if (v === "messages") {
    if (force || !etat.msg.charge) await chargerMessages(true);
    else rendreMessages();
  }
}

// ---------- Accueil ----------

function panneau(titre, versVue) {
  const p = el("div", "panneau");
  const tete = el("div", "tete");
  tete.append(el("b", "", titre));
  if (versVue) tete.append(bouton("Voir", "lien", () => montrerVue(versVue)));
  p.append(tete);
  return p;
}

function rendreAccueil() {
  const zone = $("v-accueil");
  zone.replaceChildren();

  // Moyenne générale
  const pm = panneau("Moyenne générale", "notes");
  if (etat.notes) {
    const g = el("div", "gros", etat.notes.moyenneGenerale || "–");
    g.append(el("small", "", " / 20"));
    pm.append(g);
    pm.append(el("div", "discret", (etat.notes.moyenneClasse ? "Classe : " + etat.notes.moyenneClasse + " · " : "") + etat.notes.periode.nom));
  } else if (etat.notesLie === false) {
    pm.append(el("p", "discret", "Lie ton compte Pronote pour voir ta moyenne générale et tes notes."));
    pm.append(bouton("Lier Pronote", "btn", () => montrerVue("notes")));
  } else {
    pm.append(el("p", "discret", etat.notesMessage || "Moyenne indisponible."));
  }
  zone.append(pm);

  // Prochains devoirs
  const pd = panneau("Prochains devoirs", "devoirs");
  const afaire = (etat.devoirs || []).filter((d) => !d.fait);
  if (etat.devoirsErreur) pd.append(el("p", "discret", etat.devoirsErreur));
  else if (!afaire.length) pd.append(el("p", "discret", "Rien à faire, bravo !"));
  for (const d of afaire.slice(0, 4)) {
    const l = el("div", "ligne cliquable");
    const g = el("div");
    g.append(el("div", "matiere", joliMatiere(d.matiere)), el("div", "", d.titre));
    l.append(g, el("span", "discret", libelleJour(d.pourLe)));
    l.addEventListener("click", () => montrerVue("devoirs"));
    pd.append(l);
  }
  if (afaire.length > 4) pd.append(el("div", "discret", "+ " + (afaire.length - 4) + " autre" + (afaire.length - 4 > 1 ? "s" : "")));
  zone.append(pd);

  // Messages
  const pmsg = panneau("Messagerie", "messages");
  if (!etat.resume || etat.resume.erreur) {
    pmsg.append(el("p", "discret", (etat.resume && etat.resume.erreur) || "Messagerie indisponible."));
    if (etat.resume && etat.resume.detail) pmsg.append(el("p", "discret", "[" + etat.resume.detail + "]"));
  } else {
    pmsg.append(el("div", "discret", etat.resume.nonLus ? etat.resume.nonLus + " message" + (etat.resume.nonLus > 1 ? "s" : "") + " non lu" + (etat.resume.nonLus > 1 ? "s" : "") : "Aucun message non lu"));
    for (const m of etat.resume.messages.slice(0, 3)) {
      const l = el("div", "ligne cliquable");
      const g = el("div");
      g.append(el("div", m.nonLu ? "g" : "", m.de || "(inconnu)"), el("div", "discret", m.sujet));
      l.append(g, el("span", "discret", dateCourte(m.date)));
      l.addEventListener("click", () => { montrerVue("messages"); ouvrirMessage(m.id); });
      pmsg.append(l);
    }
  }
  zone.append(pmsg);

  // Dernières notes
  if (etat.notes && etat.notes.notes.length) {
    const pn = panneau("Dernières notes", "notes");
    for (const n of etat.notes.notes.slice(0, 3)) {
      const l = el("div", "ligne");
      const g = el("div");
      g.append(el("div", "matiere", joliMatiere(n.matiere)), el("div", "discret", dateCourte(new Date(n.date).getTime())));
      l.append(g, el("span", "g", n.note + " / " + n.sur));
      pn.append(l);
    }
    zone.append(pn);
  }

  zone.append(el("div", "maj", "Mis à jour à " + heure(Date.now())));
}

// ---------- Devoirs ----------

function rendreDevoirs() {
  const zone = $("v-devoirs");
  zone.replaceChildren();
  if (etat.devoirsErreur) { zone.append(el("p", "info erreur", "Impossible de charger les devoirs : " + etat.devoirsErreur)); return; }
  const tous = etat.devoirs || [];

  const onglets = el("div", "tabs");
  for (const [id, nom] of [["afaire", "À faire"], ["tout", "Tout"]]) {
    onglets.append(bouton(nom, "tab" + (etat.filtre === id ? " on" : ""), () => { etat.filtre = id; rendreDevoirs(); }));
  }
  zone.append(onglets);

  const matieres = [...new Set(tous.map((d) => d.matiere))].sort((a, b) => a.localeCompare(b, "fr"));
  if (matieres.length > 1) {
    const chips = el("div", "chips");
    chips.append(bouton("Toutes", "chip" + (etat.matiere ? "" : " on"), () => { etat.matiere = null; rendreDevoirs(); }));
    for (const m of matieres) chips.append(bouton(joliMatiere(m), "chip" + (etat.matiere === m ? " on" : ""), () => { etat.matiere = m; rendreDevoirs(); }));
    zone.append(chips);
  }

  const visibles = tous.filter((d) => (etat.filtre === "tout" || !d.fait) && (!etat.matiere || d.matiere === etat.matiere));
  if (!visibles.length) {
    zone.append(el("p", "info", etat.filtre === "afaire" ? "Rien à faire, bravo !" : "Aucun devoir."));
  }
  let jour = null;
  for (const d of visibles) {
    if (d.pourLe !== jour) {
      jour = d.pourLe;
      const l = libelleJour(jour);
      zone.append(el("h2", "", l === jour || /\d/.test(l) ? "Pour le " + jour : l + " · " + jour));
    }
    const carte = el("div", "card" + (d.fait ? " fait" : ""));
    const ligne = el("div", "row");
    ligne.append(el("span", "matiere", joliMatiere(d.matiere)), el("span", "etat", d.fait ? "Fait" : "À faire"));
    carte.append(ligne, el("div", "titre", d.titre));
    const detail = el("div", "detail", d.detail || "Pas de détail.");
    if (d.donneLe) detail.append(el("div", "", "Donné le " + d.donneLe));
    carte.append(detail);
    carte.addEventListener("click", () => carte.classList.toggle("ouvert"));
    zone.append(carte);
  }
  if (etat.devoirsAt) zone.append(el("div", "maj", "Mis à jour à " + heure(etat.devoirsAt)));
}

// ---------- Notes (Pronote) ----------

function nombre(s) {
  const v = parseFloat(String(s).replace(",", "."));
  return Number.isNaN(v) ? null : v;
}

// Moyenne d'une matière (sur 20, pondérée par les coefficients), éventuellement avec une note en plus.
function moyenneMatiere(notes, matiere, extra) {
  let somme = 0, poids = 0;
  const liste = notes.filter((n) => n.matiere === matiere).map((n) => ({ v: nombre(n.note), s: nombre(n.sur) || 20, c: n.coef }));
  if (extra) liste.push(extra);
  for (const n of liste) {
    if (n.v === null || !n.c) continue;
    somme += (n.v / n.s) * 20 * n.c;
    poids += n.c;
  }
  return poids ? somme / poids : null;
}

const fr = (x) => (Math.round(x * 100) / 100).toString().replace(".", ",");

function rendreNotes() {
  if (etat.notesLie === false) return rendreLiaison(etat.notesMessage);
  const zone = $("v-notes");
  zone.replaceChildren();
  if (!etat.notes) { zone.append(el("p", "info erreur", etat.notesMessage || "Notes indisponibles.")); return; }
  const n = etat.notes;

  if (n.periodes.length > 1) {
    const sel = el("select", "champ");
    for (const p of n.periodes) {
      const o = el("option", "", p.nom);
      o.value = p.id;
      sel.append(o);
    }
    sel.value = n.periode.id;
    sel.addEventListener("change", async () => {
      zone.replaceChildren(el("p", "info", "Chargement des notes…"));
      await chargerNotes(sel.value);
      rendreNotes();
    });
    zone.append(sel);
  }

  const resume = el("div", "resume");
  const b1 = el("div", "bloc");
  b1.append(el("div", "grand", n.moyenneGenerale || "–"), el("div", "lib", "Moyenne générale"));
  const b2 = el("div", "bloc");
  b2.append(el("div", "grand", n.moyenneClasse || "–"), el("div", "lib", "Moyenne de la classe"));
  resume.append(b1, b2);
  zone.append(resume);

  if (n.matieres.length) {
    zone.append(el("h2", "", "Moyennes par matière"));
    const p = el("div", "panneau");
    for (const m of n.matieres) {
      const l = el("div", "ligne");
      l.append(el("span", "", joliMatiere(m.nom)));
      const v = el("span", "moy", m.moyenne || "–");
      if (m.moyenneClasse) v.append(el("small", "", "  classe " + m.moyenneClasse));
      l.append(v);
      p.append(l);
    }
    zone.append(p);

    // Simulateur : « et si j'avais telle note ? »
    zone.append(el("h2", "", "Simuler une note"));
    const sim = el("div", "panneau sim");
    const sel = el("select", "champ");
    sel.style.marginTop = "0";
    for (const m of n.matieres) {
      const o = el("option", "", joliMatiere(m.nom));
      o.value = m.nom;
      sel.append(o);
    }
    const champs = el("div", "champs");
    const mk = (lib, def, mode) => {
      const l = el("label", "", lib);
      const i = document.createElement("input");
      i.type = "text"; i.inputMode = mode; i.value = def; i.autocomplete = "off";
      l.append(i);
      champs.append(l);
      return i;
    };
    const iNote = mk("Note", "", "decimal");
    const iSur = mk("Sur", "20", "decimal");
    const iCoef = mk("Coef.", "1", "decimal");
    const res = el("div", "resultat discret", "Entre une note pour voir l'effet sur la moyenne de la matière.");
    const calcul = () => {
      const v = nombre(iNote.value), s = nombre(iSur.value), c = nombre(iCoef.value);
      if (v === null || !s || !c || c < 0) { res.textContent = "Entre une note pour voir l'effet sur la moyenne de la matière."; return; }
      const avant = moyenneMatiere(n.notes, sel.value, null);
      const apres = moyenneMatiere(n.notes, sel.value, { v, s, c });
      res.textContent = avant === null ? "Moyenne estimée : " + fr(apres) : "Moyenne estimée : " + fr(avant) + " → " + fr(apres) + " (" + (apres >= avant ? "+" : "") + fr(apres - avant) + "). Estimation d'après les notes affichées.";
    };
    [sel, iNote, iSur, iCoef].forEach((x) => x.addEventListener("input", calcul));
    sim.append(sel, champs, res);
    zone.append(sim);
  }

  zone.append(el("h2", "", "Dernières notes"));
  if (!n.notes.length) zone.append(el("p", "info", "Aucune note sur cette période."));
  for (const x of n.notes) {
    const c = el("div", "card note-carte");
    const ligne = el("div", "row");
    ligne.append(el("span", "matiere", joliMatiere(x.matiere)), el("span", "grand", x.note + " / " + x.sur));
    c.append(ligne);
    const date = new Date(x.date).toLocaleDateString("fr-FR", { day: "numeric", month: "short" });
    const infos = [date, "coef. " + x.coef];
    if (x.moyenneClasse) infos.push("classe " + x.moyenneClasse);
    if (x.min && x.max) infos.push("min " + x.min + " · max " + x.max);
    c.append(el("div", "meta", infos.join(" · ")));
    if (x.commentaire) c.append(el("div", "titre", x.commentaire));
    zone.append(c);
  }

  zone.append(bouton("Délier Pronote", "lien-delier", async () => {
    await appel("/api/pronote/unlink", { method: "POST" });
    etat.notes = null; etat.notesLie = false; etat.notesMessage = "";
    rendreNotes();
  }));
}

// Décodage d'un QR code depuis une image (photo ou capture d'écran)
function lireQr(fichier) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(fichier);
    const img = new Image();
    img.onload = () => {
      const e = Math.min(1, 1400 / Math.max(img.width, img.height));
      const c = document.createElement("canvas");
      c.width = Math.round(img.width * e);
      c.height = Math.round(img.height * e);
      const ctx = c.getContext("2d");
      ctx.drawImage(img, 0, 0, c.width, c.height);
      const d = ctx.getImageData(0, 0, c.width, c.height);
      const r = window.jsQR ? window.jsQR(d.data, d.width, d.height, { inversionAttempts: "attemptBoth" }) : null;
      URL.revokeObjectURL(url);
      if (r) resolve(r.data);
      else reject(new Error("QR code non lu. Essaie une capture d'écran plus nette, en entier."));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("Image illisible.")); };
    img.src = url;
  });
}

function rendreLiaison(message) {
  let qrTexte = "";
  const zone = $("v-notes");
  zone.replaceChildren();
  zone.append(el("h2", "", "Lier Pronote"));
  const etapes = el("ol", "etapes");
  for (const t of [
    "Sur ordinateur, ouvre Pronote et génère un QR code de connexion (tu choisis un code à 4 chiffres).",
    "Ici, choisis une capture d'écran ou une photo du QR code.",
    "Entre ton code à 4 chiffres et appuie sur Lier, dans les minutes qui suivent (le QR code expire vite).",
  ]) etapes.append(el("li", "", t));
  zone.append(etapes);

  const form = el("div", "formulaire");
  const choix = el("label", "fichier", "Choisir une image du QR code");
  const fichier = document.createElement("input");
  fichier.type = "file";
  fichier.accept = "image/*";
  choix.append(fichier);
  const infoQr = el("div", "ok");
  form.append(choix, infoQr);

  form.append(el("label", "", "ou colle le texte du QR code"));
  const zoneTexte = document.createElement("textarea");
  zoneTexte.placeholder = '{"jeton":"…","login":"…","url":"…"}';
  zoneTexte.autocapitalize = "none";
  zoneTexte.spellcheck = false;
  form.append(zoneTexte);

  form.append(el("label", "", "Code à 4 chiffres"));
  const pin = document.createElement("input");
  pin.type = "text";
  pin.inputMode = "numeric";
  pin.maxLength = 4;
  pin.autocomplete = "off";
  pin.placeholder = "0000";
  form.append(pin);

  const lier = bouton("Lier Pronote", "btn large");
  const err = el("div", "info erreur", message || "");
  err.style.padding = "12px 0 0";
  err.setAttribute("role", "alert");
  form.append(lier, err);
  zone.append(form);

  fichier.addEventListener("change", async () => {
    if (!fichier.files[0]) return;
    infoQr.textContent = "Lecture du QR code…";
    infoQr.style.color = "";
    try {
      qrTexte = await lireQr(fichier.files[0]);
      infoQr.style.color = "var(--done)";
      infoQr.textContent = "QR code lu ✔";
      err.textContent = "";
    } catch (e) {
      qrTexte = "";
      infoQr.style.color = "var(--err)";
      infoQr.textContent = e.message;
    }
  });

  lier.addEventListener("click", async () => {
    const qr = zoneTexte.value.trim() || qrTexte;
    if (!qr) { err.textContent = "Ajoute d'abord le QR code."; return; }
    if (!/^\d{4}$/.test(pin.value.trim())) { err.textContent = "Le code doit faire 4 chiffres."; return; }
    lier.disabled = true;
    lier.textContent = "Liaison…";
    err.textContent = "";
    try {
      const r = await appel("/api/pronote/link", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ qr, pin: pin.value.trim() }),
      });
      if (!r.ok) { err.textContent = r.data.error || "Liaison impossible."; return; }
      zone.replaceChildren(el("p", "info", "Chargement des notes…"));
      await chargerNotes(null);
      etat.resume = null; // l'accueil se rechargera avec la moyenne
      rendreNotes();
    } catch (e) {
      err.textContent = "Serveur injoignable.";
    } finally {
      lier.disabled = false;
      lier.textContent = "Lier Pronote";
    }
  });
}

// ---------- Messagerie ----------

async function chargerMessages(depart) {
  const m = etat.msg;
  if (depart) { m.liste = []; m.encore = false; m.ouvert = null; }
  const zone = $("v-messages");
  if (depart) zone.replaceChildren(el("p", "info", "Chargement des messages…"));
  const params = new URLSearchParams({ dossier: m.dossier, offset: String(m.liste.length) });
  if (m.q) params.set("q", m.q);
  const r = await appel("/api/messages?" + params);
  if (r.status === 401) { sessionExpiree(r.data.error); return; }
  if (!r.ok) {
    zone.replaceChildren(el("p", "info erreur", (r.data.error || "Erreur serveur") + (r.data.detail ? " [" + r.data.detail + "]" : "")));
    zone.append(bouton("Réessayer", "btn", () => chargerMessages(true)));
    return;
  }
  m.liste = m.liste.concat(r.data.messages);
  m.encore = r.data.encore;
  m.charge = true;
  if (etat.vue === "messages") rendreMessages();
}

function rendreMessages() {
  const m = etat.msg;
  const zone = $("v-messages");
  zone.replaceChildren();
  if (m.ouvert) return rendreLecture();

  const onglets = el("div", "tabs");
  for (const [id, nom] of [["inbox", "Reçus"], ["sent", "Envoyés"]]) {
    onglets.append(bouton(nom, "tab" + (m.dossier === id ? " on" : ""), () => { m.dossier = id; chargerMessages(true); }));
  }
  zone.append(onglets);

  const rech = el("div", "recherche");
  const champ = document.createElement("input");
  champ.type = "search";
  champ.placeholder = "Rechercher";
  champ.value = m.q;
  champ.autocomplete = "off";
  const go = () => { m.q = champ.value.trim(); chargerMessages(true); };
  champ.addEventListener("keydown", (e) => { if (e.key === "Enter") go(); });
  rech.append(champ, bouton("OK", "btn", go));
  zone.append(rech);

  if (!m.liste.length) zone.append(el("p", "info", m.q ? "Aucun résultat." : "Aucun message."));
  for (const x of m.liste) {
    const c = el("div", "card msg" + (x.nonLu ? " nonlu" : ""));
    const ligne = el("div", "row");
    const qui = m.dossier === "sent" ? "À : " + (x.destinataires.join(", ") || "(inconnu)") : x.de || x.deAdresse || "(inconnu)";
    ligne.append(el("span", "de", qui), el("span", "date", dateCourte(x.date)));
    c.append(ligne, el("div", "objet", (x.pieceJointe ? "📎 " : "") + x.sujet), el("div", "apercu", x.apercu));
    c.addEventListener("click", () => ouvrirMessage(x.id));
    zone.append(c);
  }
  if (m.encore) {
    const plus = bouton("Charger plus", "btn sec large", async () => { plus.disabled = true; await chargerMessages(false); });
    zone.append(plus);
  }
}

async function ouvrirMessage(id) {
  const m = etat.msg;
  const zone = $("v-messages");
  zone.replaceChildren(el("p", "info", "Ouverture du message…"));
  const r = await appel("/api/message?id=" + encodeURIComponent(id));
  if (r.status === 401) { sessionExpiree(r.data.error); return; }
  if (!r.ok) {
    m.ouvert = null;
    zone.replaceChildren(el("p", "info erreur", (r.data.error || "Erreur serveur") + (r.data.detail ? " [" + r.data.detail + "]" : "")));
    zone.append(bouton("Retour", "btn sec", rendreMessages));
    return;
  }
  m.ouvert = r.data;
  const dansListe = m.liste.find((x) => x.id === id);
  if (dansListe && dansListe.nonLu) {
    dansListe.nonLu = false;
    if (etat.resume && !etat.resume.erreur && etat.resume.nonLus > 0) { etat.resume.nonLus--; majBadge(etat.resume.nonLus); }
  }
  rendreMessages();
}

function rendreLecture() {
  const m = etat.msg.ouvert;
  const zone = $("v-messages");
  zone.replaceChildren();
  zone.append(bouton("‹ Retour", "lien", () => { etat.msg.ouvert = null; rendreMessages(); }));
  const bloc = el("div", "lecture");
  bloc.append(el("h3", "", m.sujet));
  bloc.append(el("div", "discret", "De : " + (m.de ? m.de + (m.deAdresse ? " <" + m.deAdresse + ">" : "") : m.deAdresse || "(inconnu)")));
  if (m.destinataires.length) bloc.append(el("div", "discret", "À : " + m.destinataires.join(", ")));
  bloc.append(el("div", "discret", new Date(m.date).toLocaleString("fr-FR", { dateStyle: "long", timeStyle: "short" })));
  bloc.append(el("div", "corps", m.texte || "(message vide)"));
  for (const p of m.piecesJointes) bloc.append(el("span", "pj", "📎 " + p));
  if (m.piecesJointes.length) bloc.append(el("p", "discret", "Les pièces jointes se téléchargent depuis Mon Bureau Numérique."));
  zone.append(bloc);
  window.scrollTo(0, 0);
}

// ---------- Connexion ----------

function lire(cle, defaut) {
  try { return JSON.parse(localStorage.getItem(cle)) ?? defaut; } catch (e) { return defaut; }
}
function ecrire(cle, valeur) {
  try { localStorage.setItem(cle, JSON.stringify(valeur)); } catch (e) { /* stockage indisponible */ }
}

// "https://lyc-vincent.monbureaunumerique.fr/..." -> "lyc-vincent"
function normEtab(saisie) {
  let s = saisie.trim().toLowerCase();
  if (s.includes(".") || s.includes("/")) {
    try { s = new URL(s.startsWith("http") ? s : "https://" + s).hostname; } catch (e) { /* on garde tel quel */ }
    s = s.replace(/\.monbureaunumerique\.fr$/, "");
  }
  return s;
}

// Le champ "autre établissement" a priorité s'il est rempli, sinon on prend la liste.
function etabChoisi() {
  const autre = $("etab-autre").value.trim();
  return autre ? normEtab(autre) : $("etab").value;
}

// Liste = etablissements.json + ceux déjà utilisés sur cet appareil. Tous les champs restent toujours affichés.
async function chargerEtabs(selection) {
  let base = [];
  try {
    const r = await fetch("/etablissements.json");
    if (r.ok) base = await r.json();
  } catch (e) { /* liste de base indisponible : on garde les établissements mémorisés */ }
  const vus = new Set();
  const tous = [...base, ...lire("schooly-etabs", [])]
    .filter((e) => e && e.id && !vus.has(e.id) && vus.add(e.id))
    .sort((a, b) => (a.nom || a.id).localeCompare(b.nom || b.id, "fr"));
  const sel = $("etab");
  sel.replaceChildren();
  const vide = el("option", "", "— Choisir un établissement —");
  vide.value = "";
  sel.append(vide);
  for (const e of tous) {
    const o = el("option", "", e.nom || e.id);
    o.value = e.id;
    sel.append(o);
  }
  const voulu = selection || lire("schooly-etab", "");
  sel.value = tous.some((e) => e.id === voulu) ? voulu : "";
}

// Choisir dans la liste vide le champ libre, et inversement.
$("etab").addEventListener("change", () => { $("etab-autre").value = ""; });
$("etab-autre").addEventListener("input", () => { $("etab").value = ""; });


$("login-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const btn = $("login-btn");
  btn.disabled = true;
  btn.textContent = "Connexion…";
  $("login-err").textContent = "";
  if (!etabChoisi()) {
    $("login-err").textContent = "Choisis ou saisis ton établissement.";
    btn.disabled = false;
    btn.textContent = "Se connecter";
    return;
  }
  try {
    const r = await appel("/api/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ etab: etabChoisi(), user: $("user").value, pass: $("pass").value }),
    });
    if (!r.ok) {
      $("login-err").textContent = (r.data.error || "Connexion impossible.") + (r.data.detail ? " [" + r.data.detail + "]" : "");
      return;
    }
    $("pass").value = "";
    const id = etabChoisi();
    const perso = lire("schooly-etabs", []);
    if (!perso.some((e) => e.id === id)) ecrire("schooly-etabs", [...perso, { id, nom: id }]);
    ecrire("schooly-etab", id);
    $("etab-autre").value = "";
    await chargerEtabs(id);
    montrer("app");
    montrerVue("accueil");
  } catch (e) {
    $("login-err").textContent = "Serveur injoignable.";
  } finally {
    btn.disabled = false;
    btn.textContent = "Se connecter";
  }
});

$("refresh").addEventListener("click", async () => {
  const b = $("refresh");
  b.disabled = true;
  try {
    if (etat.vue === "messages") { etat.msg.ouvert = null; await chargerMessages(true); }
    else await ouvrirVue(etat.vue, true);
    if (etat.vue !== "accueil") { chargerResume(); }
  } finally { b.disabled = false; }
});

$("logout").addEventListener("click", async () => {
  await appel("/api/logout", { method: "POST" });
  sessionExpiree("");
  montrerVue("accueil");
  montrer("login");
});

document.querySelectorAll(".vue").forEach((b) => b.addEventListener("click", () => montrerVue(b.dataset.vue)));

// Au retour dans l'appli après plus de 5 minutes, on actualise la vue affichée.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && !$("app").hidden && Date.now() - etat.derniereActivite > 5 * 60 * 1000) {
    if (etat.vue === "messages" && etat.msg.ouvert) return; // on ne ferme pas un message en cours de lecture
    ouvrirVue(etat.vue, true);
  }
});

// ---------- Démarrage ----------

(async function demarrer() {
  chargerEtabs();
  const r = await appel("/api/devoirs");
  if (r.status === 401) { montrer("login"); if (r.data.error && r.data.error !== "Non connecté") $("login-err").textContent = r.data.error; return; }
  montrer("app");
  if (r.ok) { etat.devoirs = r.data.devoirs; etat.devoirsAt = r.data.misAJour; etat.devoirsErreur = null; }
  else etat.devoirsErreur = r.data.error || "Erreur serveur";
  const v = lire("schooly-vue", "accueil");
  montrerVue(VUES.includes(v) ? v : "accueil");
})();
