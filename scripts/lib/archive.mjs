// Archiv der Live-Prognosen (alle ~6 h eine) und Abgleich mit den später gemessenen Werten.
// Gespeichert wird es auf der veröffentlichten Seite (data/archive.json); jeder stündliche Lauf lädt es von dort,
// ergänzt und veröffentlicht es wieder. Monatlich wird eine Sicherung ins Repo übernommen (data/archive/forecasts.json).
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR, SITE_URL } from "../config.mjs";
import { HOUR, DAY } from "./time.mjs";

export const ARCHIVE_BACKUP = path.join(DATA_DIR, "archive", "forecasts.json");
export const STEP_H = 6; // Zeitschritt der archivierten Prognosen
const KEEP_DAYS = 400;

export async function loadArchive({ allowOffline = false } = {}) {
  const items = new Map();
  const add = (arr) => { for (const e of arr || []) if (e && Number.isFinite(e.t)) items.set(e.t, e); };
  if (fs.existsSync(ARCHIVE_BACKUP)) add(JSON.parse(fs.readFileSync(ARCHIVE_BACKUP, "utf8")).items);
  try {
    const r = await fetch(SITE_URL + "data/archive.json", { signal: AbortSignal.timeout(30000), headers: { "Cache-Control": "no-cache" } });
    if (r.ok) add((await r.json()).items);
    else if (r.status !== 404) throw new Error("HTTP " + r.status);
  } catch (e) {
    // Ohne das bisherige Archiv nicht veröffentlichen, sonst ginge es verloren
    if (!allowOffline) throw new Error("Prognosearchiv nicht ladbar: " + e.message);
  }
  return [...items.values()].sort((a, b) => a.t - b.t);
}

// Prognose anhängen, wenn die letzte archivierte älter als ~6 h ist.
// qc: angewandte Bias-Korrektur (log) je 6-h-Schritt – nötig, um den Fehler der unkorrigierten Prognose zu bestimmen.
export function appendForecast(items, tIssue, bands /* {w:[p10,p50,p90], q:[...]} je Float-Array ab Lead 1 h */, qc = null) {
  const last = items.at(-1);
  if (last && tIssue - last.t < (STEP_H - 0.5) * HOUR) return false;
  const pick = (arr, d) => { const o = []; for (let L = STEP_H; L <= arr.length; L += STEP_H) o.push(+arr[L - 1].toFixed(d)); return o; };
  const item = { t: tIssue, w: pick(bands.w[1], 0), wl: pick(bands.w[0], 0), wh: pick(bands.w[2], 0), q: pick(bands.q[1], 1) };
  if (qc && qc.some((x) => x !== 0)) item.qc = Array.from(qc, (x) => +x.toFixed(3));
  items.push(item);
  const cut = tIssue - KEEP_DAYS * DAY;
  while (items.length && items[0].t < cut) items.shift();
  return true;
}

/**
 * Abgleich: obsW(tMs) liefert den gemessenen Wasserstand (cm) zur vollen Stunde oder NaN.
 * Rückgabe: Tabelle je Vorlaufzeit (MAE, Persistenz, Trefferquote 80-%-Spanne) über die letzten `days` Tage.
 */
export function liveStats(items, obsW, nowMs, { days = 90, leads = [6, 12, 24, 48, 72, 120, 168, 240, 336] } = {}) {
  const from = nowMs - days * DAY;
  const rows = leads.map((L) => ({ lead_h: L, n: 0, e: 0, ep: 0, hit: 0 }));
  let used = 0, first = null;
  for (const it of items) {
    if (it.t < from - 14 * DAY) continue;
    // Ohne Messwert zum Ausgabezeitpunkt keine Persistenz -> Prognose nicht werten (gleiche Stichprobe für beide)
    const w0 = obsW(it.t);
    if (!Number.isFinite(w0)) continue;
    let any = false;
    leads.forEach((L, k) => {
      const tt = it.t + L * HOUR;
      if (tt < from || tt > nowMs) return;
      const j = L / STEP_H - 1;
      if (!Number.isInteger(j) || it.w[j] == null) return;
      const o = obsW(tt);
      if (!Number.isFinite(o)) return;
      const r = rows[k];
      r.n++; r.e += Math.abs(it.w[j] - o);
      r.ep += Math.abs(w0 - o);
      if (o >= it.wl[j] - 0.5 && o <= it.wh[j] + 0.5) r.hit++;
      any = true;
    });
    if (any) { used++; if (first == null) first = it.t; }
  }
  return {
    since: first, forecasts: used,
    table: rows.map((r) => ({ lead_h: r.lead_h, n: r.n, mae_w: r.n ? +(r.e / r.n).toFixed(1) : null, mae_w_pers: r.n ? +(r.ep / r.n).toFixed(1) : null, cover80: r.n ? +(r.hit / r.n).toFixed(2) : null })),
  };
}

// ---------------------------------------------------------------- Gleitende Bias-Korrektur
// bc = {days, kS, kL} aus forecast_config.json (bestimmt in verify.mjs). corr[j] = mittlerer log-Fehler
// log(gemessen / Prognose) der unkorrigierten Prognosen bei Vorlauf (j+1)·6 h, aus allen Prognosen der letzten
// bc.days Tage, die schon überprüfbar sind (mind. 5, sonst 0).
export const BIAS_STEP = STEP_H;
export function biasFromArchive(items, obsQ, nowMs, bc, H) {
  const nS = H / BIAS_STEP, sum = new Float64Array(nS), cnt = new Uint32Array(nS);
  for (const it of items) {
    if (it.t < nowMs - bc.days * DAY || !it.q) continue;
    for (let j = 0; j < Math.min(nS, it.q.length); j++) {
      const tt = it.t + (j + 1) * BIAS_STEP * HOUR;
      if (tt > nowMs) break;
      const o = obsQ(tt), q = it.q[j] / Math.exp(it.qc?.[j] ?? 0);
      if (o > 0 && q > 0) { sum[j] += Math.log(o / q); cnt[j]++; }
    }
  }
  return { corr: Array.from(sum, (x, j) => (cnt[j] >= 5 ? x / cnt[j] : 0)), n: Array.from(cnt) };
}
// Faktor für Vorlaufstunde lead: corr linear zwischen den 6-h-Schritten (0 bei Vorlauf 0), Anteil kS bis 6 Tage,
// kL ab 8 Tagen, dazwischen linear übergehend.
export function biasFactor(corr, lead, bc) {
  if (!bc) return 1;
  const p = lead / BIAS_STEP - 1, j = Math.floor(p);
  const c = j < 0 ? corr[0] * (lead / BIAS_STEP) : j >= corr.length - 1 ? corr[corr.length - 1] : corr[j] + (corr[j + 1] - corr[j]) * (p - j);
  const x = Math.min(1, Math.max(0, (lead - 144) / 48));
  return Math.exp(((1 - x) * bc.kS + x * bc.kL) * c);
}

// Frühere Prognosen für den Vergleich im Diagramm (vor 1, 3, 7 Tagen)
export function pastForecasts(items, tIssue, agoDays = [1, 3, 7]) {
  const out = [];
  for (const d of agoDays) {
    const target = tIssue - d * DAY;
    let best = null;
    for (const it of items) if (Math.abs(it.t - target) <= 4 * HOUR && (!best || Math.abs(it.t - target) < Math.abs(best.t - target))) best = it;
    if (best) out.push({ days: d, t: best.t, step: STEP_H * HOUR, w: best.w, wl: best.wl, wh: best.wh, q: best.q });
  }
  return out;
}
