// Stündlicher Lauf mit Notbetrieb (wird von .github/workflows/update.yml aufgerufen).
//   node scripts/run-update.mjs
// Scheitert update.mjs (z. B. Open-Meteo oder GKD und HND nicht erreichbar und kein Zwischenspeicher),
// wird die bisher veröffentlichte Seite unverändert erneut veröffentlicht und nur der Fehlerzähler
// in status.json erhöht. So bleibt die Seite (inkl. Prognosearchiv) erhalten, und eine
// E-Mail-Benachrichtigung gibt es erst, wenn mehrere Läufe in Folge betroffen sind.
import fs from "node:fs";
import path from "node:path";
import { SITE_DATA_DIR, SITE_URL } from "./config.mjs";

try {
  await import("./update.mjs");
} catch (e) {
  console.error("FEHLER im Lauf:", e);
  console.log("Notbetrieb: bisherige Seite wird erneut veröffentlicht.");
  const get = async (f) => {
    for (let i = 0; i < 3; i++) {
      try {
        const r = await fetch(SITE_URL + "data/" + f, { signal: AbortSignal.timeout(60e3), headers: { "Cache-Control": "no-cache" } });
        if (r.status === 404) return null;
        if (r.ok) return Buffer.from(await r.arrayBuffer());
      } catch {}
      await new Promise((res) => setTimeout(res, 5000 * (i + 1)));
    }
    throw new Error("Seite nicht erreichbar: " + f);
  };
  fs.rmSync(SITE_DATA_DIR, { recursive: true, force: true });
  fs.mkdirSync(SITE_DATA_DIR, { recursive: true });
  // Pflichtdateien: ohne sie (insbesondere das Prognosearchiv) darf nichts veröffentlicht werden
  for (const f of ["latest.json", "history.json", "archive.json", "verify.json", "weather.json", "gauges.json"]) {
    const b = await get(f);
    if (!b && ["latest.json", "history.json"].includes(f)) throw new Error(`${f} fehlt auf der Seite – Notbetrieb nicht möglich`);
    if (b) fs.writeFileSync(path.join(SITE_DATA_DIR, f), b);
  }
  let prev = null;
  try { prev = JSON.parse((await get("status.json"))?.toString() || "null"); } catch {}
  const msg = String(e?.message ?? e).replace(/https?:\/\/\S+/g, "").trim().slice(0, 200);
  const status = {
    generated: Date.now(),
    ok: false,
    failed: true,
    issues: [{ major: true, msg: `Lauf fehlgeschlagen, Daten nicht aktualisiert: ${msg}` }],
    problemRuns: (prev?.problemRuns ?? 0) + 1,
    lastOk: prev?.lastOk ?? null,
    weather: prev?.weather ?? null,
  };
  fs.writeFileSync(path.join(SITE_DATA_DIR, "status.json"), JSON.stringify(status));
  console.log(`Status: ${status.problemRuns}. Problemlauf in Folge`);
}
