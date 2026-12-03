import { MbnClient } from "./mbn.js";

const { MBN_ETAB, MBN_USER, MBN_PASS } = process.env;
if (!MBN_ETAB || !MBN_USER || !MBN_PASS) {
  console.error("Remplis MBN_ETAB, MBN_USER et MBN_PASS dans server/.env (voir .env.example).");
  process.exit(1);
}

const client = new MbnClient(MBN_ETAB);
await client.login(MBN_USER, MBN_PASS);
console.log("✅ Connecté");

const devoirs = await client.devoirs();
console.log(`${devoirs.length} devoir(s) :\n`);
for (const d of devoirs) {
  console.log(`${d.fait ? "✔" : "•"} [${d.matiere}] pour le ${d.pourLe}\n  ${d.titre}\n`);
}
