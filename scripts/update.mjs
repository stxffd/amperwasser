// Live-Aktualisierung: aktuelle Messwerte + Ensemble-Vorhersage -> site/data/*.json
//   node scripts/update.mjs
import fs from "node:fs";
import path from "node:path";
import { SERIES, MODEL_SERIES, METEO_POINTS, ENS_POINTS, ENS_MAP, HIST_DIR, MODEL_DIR, SITE_DATA_DIR, SITE_URL, ZONE_AREAS, AREAS, GRAFRATH_STATS, GRAFRATH_RATING, SNOW_STATIONS } from "./config.mjs";
import { loadAll, zoneForcing, lastValid } from "./lib/data.mjs";
import { fetchRecent, fetchHndSnapshot, toHourly } from "./lib/gkd.mjs";
import { forecast as omForecast, ensemble as omEnsemble } from "./lib/openmeteo.mjs";
import { zoneState, runZone, mmh2cms, quantile, wQuantiles, wFromQ } from "./lib/model.mjs";
import { runChain } from "./lib/forecast.mjs";
import { readSnow, fetchStation, snowSetup, snowCorrect, cloneSnow, lastObsHour, runZonesSnow } from "./lib/snow.mjs";
import { loadArchive, appendForecast, liveStats, pastForecasts, biasFromArchive, biasFactor, BIAS_STEP } from "./lib/archive.mjs";
import { HOUR, DAY, floorHour, sleep } from "./lib/time.mjs";
import { fillGaps } from "./lib/store.mjs";

const T_START = Date.now();
const log = (...a) => console.log(`[${((Date.now() - T_START) / 1000).toFixed(1)}s]`, ...a);
const readJson = (f, d = null) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : d);
const P = readJson(path.join(MODEL_DIR, "params.json"));
const SKILL = readJson(path.join(MODEL_DIR, "skill.json"));
const BIAS = readJson(path.join(MODEL_DIR, "precip_bias.json"), { factors: {} }).factors;
const bf = (k) => BIAS[k] ?? 1;
// Mit Reforecasts geprüfte Prognose-Einstellungen (scripts/verify.mjs)
const CFG = readJson(path.join(MODEL_DIR, "forecast_config.json"), {});
const VERIFY = readJson(path.join(MODEL_DIR, "verify.json"));
if (CFG.TA) P.TA = CFG.TA;
if (CFG.TG) P.TG = CFG.TG;
const LOCAL = process.argv.includes("--local"); // lokaler Testlauf: Archiv darf fehlen
const H = 14 * 24; // Vorhersagehorizont (h)
const now = Date.now();
const nowH = floorHour(now);

// Probleme dieses Laufs (major = zählt für die Fehlermeldung, siehe status.json)
const issues = [];
const issue = (major, msg) => { issues.push({ major, msg }); log(major ? "PROBLEM" : "Hinweis", msg); };
// Zwischenspeicher der Wetterdaten auf der veröffentlichten Seite (für Ausfälle von Open-Meteo)
// Vorheriger Stand einer Datei der Seite (lokal: aus site/data/, sonst von der veröffentlichten Seite)
const previous = (f) =>
  LOCAL
    ? Promise.resolve(readJson(path.join(SITE_DATA_DIR, f)))
    : fetch(SITE_URL + "data/" + f, { signal: AbortSignal.timeout(60e3), headers: { "Cache-Control": "no-cache" } })
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
let cacheP = null;
const weatherCache = () => (cacheP ??= previous("weather.json"));
const weatherOut = { det: null, ens: {} };
const ageH = (ms) => Math.round((now - ms) / HOUR);
// Fehlermeldung ohne lange URL (die Open-Meteo-Fehler enthalten die komplette Abfrage)
const shortErr = (e) => String(e?.message ?? e).replace(/https?:\/\/\S+/g, "").trim().slice(0, 160);

// ------------------------------------------------------------------ 1) Historie + aktuelle Messwerte
const D = loadAll({ fromYear: new Date(now).getUTCFullYear() - 3, toMs: nowH + (H + 24) * HOUR });
const { t0, n, gauges: G, meteo: M } = D;
const I = (ms) => Math.round((ms - t0) / HOUR);

// Zwischenspeicher der Pegel auf der Seite (gauges.json): Stundenwerte der letzten GAUGE_CACHE_DAYS Tage.
// Überbrückt Ausfälle der Pegelquellen und dient der monatlichen Wartung als Quelle für die Historie,
// falls GKD und HND dann nicht erreichbar sind.
// Last bei den Quellen gering halten: stündlich nur die HND-Übersichtskarte (1 Abruf, aktueller Wert aller
// Pegel). Die 15-min-Tabellen (10 Abrufe, GKD bzw. HND) nur alle TABLE_EVERY oder wenn die Übersicht für einen
// Pegel der Prognose (MODEL_SERIES) fehlt, veraltet ist oder dort eine Lücke entstanden ist. Sie überschreiben dann die vorläufigen Einzelwerte mit Stundenmitteln.
const GAUGE_CACHE_DAYS = 60;
const TABLE_EVERY = 6 * HOUR;
const recentRaw = {};
let gaugeCache = null;
const liveHourly = Object.fromEntries(SERIES.map((s) => [s.key, new Map()]));
{
  const c = await previous("gauges.json");
  let used = 0;
  if (c?.t0 && c.series) {
    for (const [key, vals] of Object.entries(c.series)) {
      if (!liveHourly[key]) continue;
      vals.forEach((v, j) => { if (v != null) liveHourly[key].set(c.t0 + j * HOUR, v); });
    }
    used = Math.max(0, ...Object.values(liveHourly).map((m) => m.size));
  }
  let lastTables = c?.tables ?? 0; // letzter vollständiger Tabellenabruf
  const newest = (key) => Math.max(0, ...liveHourly[key].keys());
  // 1) Übersicht: aktueller Wert aller Pegel
  let snap = null;
  try { snap = await fetchHndSnapshot("isar"); } catch (e) { log("WARNUNG HND-Übersicht", shortErr(e)); }
  const snapVal = (s) => {
    const x = snap?.[s.id];
    const v = x && (s.kind.endsWith("abfluss") ? x.q : x.w);
    return Number.isFinite(x?.t) && Number.isFinite(v) ? [x.t, v] : null;
  };
  const needTables =
    now - lastTables >= TABLE_EVERY - 30 * 60e3 ||
    SERIES.some((s) => { if (!MODEL_SERIES.includes(s.key)) return false; const sv = snapVal(s); return !sv || now - sv[0] > 2 * HOUR || sv[0] - newest(s.key) > 3 * HOUR; });
  log("Pegel-Zwischenspeicher:", used ? `${used} h` : "leer", "· Übersicht", snap ? "ok" : "fehlt", "· Tabellen", needTables ? "abrufen" : `zuletzt vor ${ageH(lastTables)} h`);
  // 2) Tabellen: ab dem älteren von letztem Tabellenabruf und letztem Wert (mind. 2, höchstens 12 Tage zurück)
  const sources = new Map();
  const failed = [];
  if (needTables) {
    const lastCached = Math.min(...SERIES.map((s) => newest(s.key)));
    const from = Math.max(now - 12 * DAY, Math.min(now - 2 * DAY, lastCached - DAY, lastTables - DAY));
    for (const s of SERIES) {
      try {
        const { raw, source } = await fetchRecent(s, from, now + DAY);
        recentRaw[s.key] = raw;
        for (const [h, v] of toHourly(raw)) liveHourly[s.key].set(h, v);
        sources.set(s.key, source);
      } catch (e) {
        failed.push(s.key);
        log("WARNUNG Pegel", s.key, shortErr(e));
      }
      await sleep(300);
    }
    if (!failed.some((k) => MODEL_SERIES.includes(k))) lastTables = now;
  }
  // 3) Übersichtswert als vorläufiger Stundenwert, wenn er neuer ist als die Tabelle
  for (const s of SERIES) {
    const sv = snapVal(s);
    if (!sv) continue;
    const r = recentRaw[s.key];
    if (!r?.length || sv[0] > r.at(-1)[0]) {
      recentRaw[s.key] = [...(r || []), sv];
      const h = Math.floor(sv[0] / HOUR) * HOUR;
      if (!r?.length || h > r.at(-1)[0]) liveHourly[s.key].set(h, sv[1]);
    }
    const k = failed.indexOf(s.key);
    if (k >= 0) failed.splice(k, 1);
  }
  for (const s of SERIES) {
    if (!G[s.key]) G[s.key] = new Float64Array(n).fill(NaN);
    for (const [h, v] of liveHourly[s.key]) { const i = I(h); if (i >= 0 && i < n) G[s.key][i] = v; }
    fillGaps(G[s.key], 6);
  }
  const viaHnd = [...sources].filter(([, src]) => src.includes("HND")).map(([k]) => k);
  if (viaHnd.length) issue(false, `Pegel teilweise vom HND statt GKD (${viaHnd.length === SERIES.length ? "alle" : viaHnd.join(", ")})`);
  if (failed.length) issue(false, `Pegel nicht abrufbar, Stand aus dem Zwischenspeicher: ${failed.join(", ")}`);
  // Zwischenspeicher für den nächsten Lauf (geschrieben am Ende)
  const cut = floorHour(now) - GAUGE_CACHE_DAYS * DAY;
  const cacheT0 = Math.min(...Object.values(liveHourly).flatMap((m) => [...m.keys()].filter((t) => t >= cut)), floorHour(now));
  const len = Math.round((floorHour(now) - cacheT0) / HOUR) + 1;
  gaugeCache = { t0: cacheT0, step: HOUR, tables: lastTables, series: Object.fromEntries(SERIES.map((s) => [s.key, Array.from({ length: len }, (_, j) => { const v = liveHourly[s.key].get(cacheT0 + j * HOUR); return Number.isFinite(v) ? +v.toFixed(s.key === "ammersee_w" ? 3 : 2) : null; })])) };
}
const i0 = lastValid(G.grafrath_q, I(nowH));
if (i0 < 0) throw new Error("Keine aktuellen Messwerte für Grafrath");
const tIssue = t0 + i0 * HOUR;
// Ohne aktuelle Messwerte (GKD nicht erreichbar) keine neue Prognose veröffentlichen
if (now - tIssue > 12 * HOUR) throw new Error(`Letzter Messwert Grafrath ist ${ageH(tIssue)} h alt – GKD nicht erreichbar?`);
if (now - tIssue > 3 * HOUR) issue(true, `Letzter Messwert Grafrath ist ${ageH(tIssue)} h alt`);
log("Letzter Messwert Grafrath:", new Date(tIssue).toISOString(), G.grafrath_q[i0]);

// ------------------------------------------------------------------ 2) Wetter: Lücke seit Archiv + deterministische Vorhersage
const pKey = `P_${METEO_POINTS[0].key}`;
let lastMet = lastValid(M[pKey]);
// Fallback: Historie lange nicht nachgeführt -> Lücke aus dem Archiv holen
if ((i0 - lastMet) * HOUR > 60 * DAY && !process.argv.includes("--no-archive")) {
  const { archive } = await import("./lib/openmeteo.mjs");
  const s = new Date(t0 + (lastMet + 1) * HOUR).toISOString().slice(0, 10);
  const e = new Date(now - 5 * DAY).toISOString().slice(0, 10);
  log("Archiv-Lücke", s, "bis", e);
  const a = await archive(METEO_POINTS, s, e);
  METEO_POINTS.forEach((p, k) => a.time.forEach((t, j) => {
    const i = I(t); if (i < 0 || i >= n) return;
    const pt = a.points[k];
    if (pt.precipitation[j] != null) M[`P_${p.key}`][i] = pt.precipitation[j];
    if (pt.temperature_2m[j] != null) M[`T_${p.key}`][i] = pt.temperature_2m[j];
    if (pt.et0_fao_evapotranspiration[j] != null) M[`E_${p.key}`][i] = pt.et0_fao_evapotranspiration[j];
  }));
  lastMet = lastValid(M[pKey]);
}
const pastDays = Math.min(92, Math.max(3, Math.ceil(((i0 - lastMet) * HOUR) / DAY) + 2));
let det;
try {
  det = await omForecast(METEO_POINTS, { pastDays, days: 16 });
  det.fetched = now;
} catch (e) {
  // Ausfall/Kontingent bei Open-Meteo: mit den Wetterdaten des letzten erfolgreichen Laufs weiterrechnen
  const c = await weatherCache();
  if (!c?.det || now - c.det.fetched > 48 * HOUR) throw e;
  det = c.det;
  issue(true, `Wettervorhersage nicht abrufbar (${shortErr(e)}); verwendet Stand von vor ${ageH(det.fetched)} h`);
}
weatherOut.det = det;
METEO_POINTS.forEach((p, k) => {
  det.time.forEach((t, j) => {
    const i = I(t);
    if (i <= lastMet || i < 0 || i >= n) return;
    const pt = det.points[k];
    if (pt.precipitation[j] != null) M[`P_${p.key}`][i] = pt.precipitation[j] * bf("best_match");
    if (pt.temperature_2m[j] != null) M[`T_${p.key}`][i] = pt.temperature_2m[j];
    if (pt.et0_fao_evapotranspiration[j] != null) M[`E_${p.key}`][i] = pt.et0_fao_evapotranspiration[j];
  });
});
for (const k of Object.keys(M)) fillGaps(M[k], 6);
log("Wetter ergänzt ab", new Date(t0 + (lastMet + 1) * HOUR).toISOString(), `(past_days=${pastDays})`);

// ------------------------------------------------------------------ 3) Modell-Warmlauf bis i0 (mit Schnee-Assimilation)
const F = { ammer: zoneForcing(M, "ammer"), see: zoneForcing(M, "see"), amper: zoneForcing(M, "amper") };
const states = { ammer: zoneState(F.ammer.w.length), see: zoneState(F.see.w.length), amper: zoneState(F.amper.w.length) };
const simPast = { ammer: new Float64Array(n).fill(NaN), amper: new Float64Array(n).fill(NaN) };
const snowData = readSnow();
for (const s of SNOW_STATIONS) {
  try {
    for (const [d, v] of await fetchStation(s.id)) snowData.get(s.id).set(d, v);
  } catch (e) {
    log("WARNUNG Schneehöhe", s.name, e.message);
  }
}
const snowOpt = CFG.snow && CFG.snow.mode !== "off" && CFG.snow.alpha > 0 ? { ...CFG.snow, t0 } : null;
const st = snowSetup(snowData, t0, n, F, METEO_POINTS);
{
  const q = runZonesSnow(runZone, { ammer: P.ammer, see: P.see, amper: P.amper }, F, states, st, 0, i0 + 1, snowOpt);
  for (let i = 0; i <= i0; i++) { simPast.ammer[i] = mmh2cms(q.ammer[i], ZONE_AREAS.ammer); simPast.amper[i] = mmh2cms(q.amper[i], ZONE_AREAS.amper); }
  if (snowOpt?.mode === "once") snowCorrect(cloneSnow(st), states, lastObsHour(i0, t0), snowOpt);
}
// Schneespeicher (mm Wasser) im Ammer-Gebiet, flächengewichtet
const sweAmmer = F.ammer.w.reduce((a, w, k) => a + w * (states.ammer.sp[k] + states.ammer.wc[k]), 0);
log("Schnee", snowOpt ? CFG.snow.name : "ohne Assimilation", "· Wasseräquivalent Ammergebiet", sweAmmer.toFixed(1), "mm");
const obs = { weilheim_q: G.weilheim_q, stegen_q: G.stegen_q, ammersee_w: G.ammersee_w, grafrath_q: G.grafrath_q };
const baseCtx = { i0, H, tIssue, states, forcing: F, lakeP: M.P_ammersee, lakeE: M.E_ammersee, obs, simPast };
const detRun = runChain(P, baseCtx);
log("Deterministischer Lauf: Grafrath +24h", detRun.qG[23].toFixed(2), "+72h", detRun.qG[71].toFixed(2));

// ------------------------------------------------------------------ 4) Ensembles
// Ensemble-Stützpunkte; jeder Wetterpunkt nutzt den nächstgelegenen (Temperatur höhenkorrigiert).
const MAP = ENS_MAP;
const MODELS = [
  { model: "icon_d2", days: 2, label: "ICON-D2-EPS", bias: "icon_d2" },
  { model: "icon_eu_eps", days: 5, label: "ICON-EU-EPS", bias: "icon_eu" },
  { model: "ecmwf_ifs025", days: 15, label: "ECMWF-ENS", bias: "ecmwf_ifs025" },
];
const ens = {};
for (const m of MODELS) {
  let r = null;
  try {
    const model = m.model === "icon_d2" ? "icon_d2_eps" : m.model;
    r = await omEnsemble(ENS_POINTS, model, m.days);
    r.fetched = now;
  } catch (e) {
    const c = (await weatherCache())?.ens?.[m.model];
    if (c && now - c.fetched < 36 * HOUR) {
      r = c;
      issue(false, `Ensemble ${m.label} nicht abrufbar; verwendet Stand von vor ${ageH(c.fetched)} h`);
    } else issue(false, `Ensemble ${m.label} fehlt (${shortErr(e)})`);
  }
  if (!r) continue;
  weatherOut.ens[m.model] = { fetched: r.fetched, time: r.time, points: r.points };
  ens[m.model] = { ...r, bias: bf(m.bias) };
  log("Ensemble", m.label, r.points[0].members.length, "Member");
}
if (!Object.keys(ens).length) issue(true, "Keine Ensemble-Vorhersage verfügbar – Prognose nur deterministisch");
else if (Object.values(weatherOut.ens).every((e) => e.fetched < now)) issue(true, "Alle Ensembles aus dem Zwischenspeicher");

// Baut für ein Member die Zukunftswerte je Wetterpunkt. chain = [[ensObj, memberIdx], ...] (Fallback-Kette)
function memberSeries(chain, ptIdx, varName, ti) {
  for (const [E, mi] of chain) {
    if (!E) continue;
    const j = E.idx.get(ti);
    if (j === undefined) continue;
    const v = E.points[ptIdx].members[mi % E.points[ptIdx].members.length][varName][j];
    if (v != null) return varName === "precipitation" ? v * E.bias : v;
  }
  return null;
}
for (const E of Object.values(ens)) E.idx = new Map(E.time.map((t, j) => [t, j]));

const chains = [];
const ec = ens.ecmwf_ifs025, eu = ens.icon_eu_eps, d2 = ens.icon_d2;
const nEC = ec ? ec.points[0].members.length : 0, nEU = eu ? eu.points[0].members.length : 0, nD2 = d2 ? d2.points[0].members.length : 0;
for (let k = 0; k < nEC; k++) chains.push([[ec, k]]);
for (let k = 0; k < nEU; k++) chains.push([[eu, k], [ec, k]]);
for (let k = 0; k < nD2; k++) chains.push([[d2, k], [eu, k], [ec, k]]);
// Gewichte: ICON-Gruppe (EU/D2-Ketten) zusammen wIcon, ECMWF-Gruppe 1 − wIcon (in verify.mjs bestimmt)
const wIcon = CFG.wIcon ?? (nEU + nD2) / Math.max(1, chains.length);
const nI = nEU + nD2;
const memberW = chains.map((_, k) => (k < nEC ? (nI ? (1 - wIcon) / nEC : 1 / nEC) : nEC ? wIcon / nI : 1 / nI));
log("Member gesamt:", chains.length, `· Gewicht ICON ${(nI && nEC ? wIcon : nI ? 1 : 0).toFixed(2)}`);
// Niederschlagsfaktor je Vorlauftag (Tag 0–2 / 3–7 / ab 8)
const facAt = (l) => { const d = Math.floor((l - 1) / 24); return d <= 2 ? CFG.fS ?? 1 : d <= 7 ? CFG.fM ?? 1 : 1; };

function runMember(chain) {
  // Kopie der Zukunftsabschnitte der Wetterreihen
  const Mm = {};
  for (const p of METEO_POINTS) {
    const e = MAP[p.key], dz = (ENS_POINTS[e].elev - p.elev) * 0.0065;
    const Pa = M[`P_${p.key}`].slice(), Ta = M[`T_${p.key}`].slice();
    for (let l = 1; l <= H; l++) {
      const i = i0 + l, ti = t0 + i * HOUR;
      const pr = memberSeries(chain, e, "precipitation", ti), te = memberSeries(chain, e, "temperature_2m", ti);
      if (pr != null) Pa[i] = pr * facAt(l);
      if (te != null) Ta[i] = te + dz;
    }
    Mm[`P_${p.key}`] = Pa; Mm[`T_${p.key}`] = Ta; Mm[`E_${p.key}`] = M[`E_${p.key}`];
  }
  const Fm = { ammer: zoneForcing(Mm, "ammer"), see: zoneForcing(Mm, "see"), amper: zoneForcing(Mm, "amper") };
  return { r: runChain(P, { ...baseCtx, forcing: Fm, lakeP: Mm.P_ammersee }), pf: futurePrecip(Mm, true) };
}
// Nur der Gebietsniederschlag der Zukunft wird je Member behalten (Speicher!); angezeigt wird der unskalierte Wert
function futurePrecip(Mx, scaled = false) {
  const out = new Float64Array(H);
  for (let l = 1; l <= H; l++) out[l - 1] = areaPrecip(Mx, i0 + l) / (scaled ? facAt(l) : 1);
  return out;
}

// Gebietsniederschlag (flächengewichtet)
const zoneW = { ammer: ZONE_AREAS.ammer, see: ZONE_AREAS.see + AREAS.ammersee, amper: ZONE_AREAS.amper };
const zoneWsum = Object.values(zoneW).reduce((a, b) => a + b, 0);
function areaPrecip(Mx, i) {
  let s = 0;
  for (const zone of Object.keys(zoneW)) {
    const pts = METEO_POINTS.filter((p) => p.zone === zone);
    const ws = pts.reduce((a, p) => a + p.w, 0);
    let z = 0;
    for (const p of pts) z += (p.w / ws) * Math.max(0, Mx[`P_${p.key}`][i] || 0);
    s += (zoneW[zone] / zoneWsum) * z;
  }
  return s;
}

const members = chains.length ? chains.map(runMember) : [{ r: detRun, pf: futurePrecip(M) }];
const mW = chains.length ? memberW : [1];
log("Ensemble gerechnet");

// ------------------------------------------------------------------ 5) Unsicherheit
// Mischung zweier Stichproben zu gleichen Teilen:
//  A) Ensemble-Member × Modellfehler bei bekanntem Wetter (Kalibrierungs-Hindcasts) – situationsabhängige Streuung
//  B) Ensemble-Median × Gesamtfehler der Reforecast-Hindcasts (echte Vorhersagen) – historisch geeichte Streuung
const errAtOf = (EQ) => (lead) => {
  let k = EQ.leads.findIndex((L) => L >= lead);
  if (k < 0) k = EQ.leads.length - 1;
  return EQ.values[k];
};
const errPW = errAtOf(SKILL.errQuantiles), errRF = CFG.errQuantiles ? errAtOf(CFG.errQuantiles) : null;
const PCT = [0.1, 0.25, 0.5, 0.75, 0.9];
const qBands = PCT.map(() => new Float64Array(H));
const lakeBands = [0.1, 0.5, 0.9].map(() => new Float64Array(H));
for (let l = 0; l < H; l++) {
  const vals = [], wts = [];
  const ea = errPW(l + 1), shareA = errRF ? 0.5 : 1;
  members.forEach(({ r }, k) => { for (const e of ea) { vals.push(r.qG[l] * Math.exp(e)); wts.push((shareA * mW[k]) / ea.length); } });
  if (errRF) {
    const med = wQuantiles(members.map(({ r }) => r.qG[l]), mW, [0.5])[0];
    const eb = errRF(l + 1);
    for (const e of eb) { vals.push(med * Math.exp(e)); wts.push(0.5 / eb.length); }
  }
  wQuantiles(vals, wts, PCT).forEach((v, k) => (qBands[k][l] = v));
  wQuantiles(members.map(({ r }) => r.H[l]), mW, [0.1, 0.5, 0.9]).forEach((v, k) => (lakeBands[k][l] = v));
}

// Gleitende Bias-Korrektur (Einstellungen aus verify.mjs): mittlerer Fehler der archivierten Prognosen der
// letzten Wochen je Vorlaufzeit, anteilig auf alle Quantile angewandt
const archive = await loadArchive({ allowOffline: LOCAL });
const BC = CFG.bias && (CFG.bias.kS > 0 || CFG.bias.kL > 0) ? CFG.bias : null;
const obsQ = (ms) => { const i = I(ms); return i >= 0 && i < n && G.grafrath_q[i] > 0 ? G.grafrath_q[i] : NaN; };
const bias = BC ? biasFromArchive(archive, obsQ, tIssue, BC, H) : null;
const qc = new Float64Array(H / BIAS_STEP); // angewandte Korrektur (log) je 6-h-Schritt, wird mitarchiviert
if (bias) {
  for (let l = 0; l < H; l++) { const fct = biasFactor(bias.corr, l + 1, BC); for (const b of qBands) b[l] *= fct; }
  for (let j = 0; j < qc.length; j++) qc[j] = Math.log(biasFactor(bias.corr, (j + 1) * BIAS_STEP, BC));
  const pct = (L) => ((biasFactor(bias.corr, L, BC) - 1) * 100).toFixed(1);
  log(`Bias-Korrektur (${BC.days} d, ${bias.n[11]} Prognosen bei 72 h): 24 h ${pct(24)} %, 72 h ${pct(72)} %, 7 d ${pct(168)} %, 14 d ${pct(336)} %`);
}

// Wasserstand über Abflusstafel, auf aktuellen Messwert geeicht
const wObs = G.grafrath_w[i0], qObs = G.grafrath_q[i0];
const dW = Number.isFinite(wObs) ? wObs - wFromQ(GRAFRATH_RATING, qObs) : 0;
const wBands = qBands.map((b) => b.map((q) => wFromQ(GRAFRATH_RATING, q) + dW));

// Gebietsniederschlag – Vergangenheit und Ensemble
const precipPast = [];
for (let i = i0 - 7 * 24 + 1; i <= i0; i++) precipPast.push(+areaPrecip(M, i).toFixed(2));
const precipFc = { p50: [], p90: [] };
for (let l = 1; l <= H; l++) {
  const [p50, p90] = wQuantiles(members.map(({ pf }) => pf[l - 1]), mW, [0.5, 0.9]);
  precipFc.p50.push(+p50.toFixed(2));
  precipFc.p90.push(+p90.toFixed(2));
}

// ------------------------------------------------------------------ 6) Historie, Klimatologie, Einordnung
const dailyFile = path.join(HIST_DIR, "grafrath_daily.csv");
const daily = new Map();
for (const l of fs.existsSync(dailyFile) ? fs.readFileSync(dailyFile, "utf8").trim().split("\n").slice(1) : []) {
  const [d, qm, qx, wm, wx] = l.split(",");
  daily.set(d, { q: qm === "" ? null : +qm, qx: qx === "" ? null : +qx, w: wm === "" ? null : +wm, wx: wx === "" ? null : +wx });
}
// Tage nach dem CSV-Ende aus Stundenwerten ergänzen (MEZ-Tag)
{
  const agg = new Map();
  for (let i = Math.max(0, i0 - 400 * 24); i <= i0; i++) {
    const q = G.grafrath_q[i], w = G.grafrath_w[i];
    if (!Number.isFinite(q)) continue;
    const d = new Date(t0 + i * HOUR + HOUR).toISOString().slice(0, 10);
    const a = agg.get(d) || { qs: 0, qx: -1, ws: 0, wx: -1, n: 0, nw: 0 };
    a.qs += q; a.qx = Math.max(a.qx, q); a.n++;
    if (Number.isFinite(w)) { a.ws += w; a.wx = Math.max(a.wx, w); a.nw++; }
    agg.set(d, a);
  }
  for (const [d, a] of agg) if (!daily.has(d) || a.n >= 20) daily.set(d, { q: +(a.qs / a.n).toFixed(2), qx: +a.qx.toFixed(2), w: a.nw ? Math.round(a.ws / a.nw) : null, wx: a.nw ? Math.round(a.wx) : null });
}
// Lückenloses Tagesraster (Index = Tage seit Start)
const days = [];
{
  const ks = [...daily.keys()].sort();
  for (let t = Date.parse(ks[0] + "T00:00Z"), end = Date.parse(ks.at(-1) + "T00:00Z"); t <= end; t += DAY) {
    const d = new Date(t).toISOString().slice(0, 10);
    if (!daily.has(d)) daily.set(d, { q: null, qx: null, w: null, wx: null });
    days.push(d);
  }
}
const thisYear = new Date(now).getUTCFullYear();

// Klimatologie je Kalendertag (±7 Tage Fenster), Jahre bis Vorjahr
const CLIM_W_FROM = 2000; // Wasserstand nur jüngere Jahre (Sohlveränderungen)
const doyOf = (d) => { const dt = Date.parse(d + "T00:00Z"); return Math.min(365, Math.floor((dt - Date.UTC(+d.slice(0, 4), 0, 1)) / DAY)); };
const byDoy = Array.from({ length: 366 }, () => []);
const byDoyW = Array.from({ length: 366 }, () => []);
for (const d of days) {
  if (+d.slice(0, 4) >= thisYear) continue;
  const v = daily.get(d);
  const k = doyOf(d);
  for (let o = -7; o <= 7; o++) {
    const kk = (k + o + 366) % 366;
    if (v.q != null) byDoy[kk].push(v.q);
    if (v.w != null && +d.slice(0, 4) >= CLIM_W_FROM) byDoyW[kk].push(v.w);
  }
}
const CPCT = [0, 0.1, 0.25, 0.5, 0.75, 0.9, 1];
const clim = { q: CPCT.map(() => []), w: CPCT.map(() => []) };
for (let k = 0; k < 366; k++) {
  const a = byDoy[k].sort((x, y) => x - y), b = byDoyW[k].sort((x, y) => x - y);
  CPCT.forEach((p, j) => { clim.q[j].push(+quantile(a, p).toFixed(2)); clim.w[j].push(Math.round(quantile(b, p))); });
}
// Perzentil des aktuellen Abflusses (Mittel letzte 24 h) im Jahresvergleich
const q24 = (() => { let s = 0, c = 0; for (let i = i0 - 23; i <= i0; i++) if (Number.isFinite(G.grafrath_q[i])) { s += G.grafrath_q[i]; c++; } return s / c; })();
const todayDoy = doyOf(new Date(tIssue + HOUR).toISOString().slice(0, 10));
const ref = byDoy[todayDoy];
const pctRank = ref.length ? ref.filter((x) => x < q24).length / ref.length : null;
const allQ = days.filter((d) => +d.slice(0, 4) < thisYear).map((d) => daily.get(d).q).filter((x) => x != null);
const MQ = allQ.reduce((a, b) => a + b, 0) / allQ.length;

// ------------------------------------------------------------------ 7) Ausgabe
fs.mkdirSync(SITE_DATA_DIR, { recursive: true });
const r2 = (x, d = 2) => (Number.isFinite(x) ? +x.toFixed(d) : null);
const at = (key, i) => (G[key] && Number.isFinite(G[key][i]) ? G[key][i] : null);
const lastRaw = (key) => {
  const r = recentRaw[key];
  if (r && r.length) return r[r.length - 1];
  const j = G[key] ? lastValid(G[key], I(nowH)) : -1; // Abruf gescheitert: letzter Stundenwert (Zwischenspeicher)
  return j >= 0 && now - (t0 + j * HOUR) < 3 * DAY ? [t0 + j * HOUR, G[key][j]] : null;
};
const delta24 = (key) => { const j = lastValid(G[key] || [], i0); const a = at(key, j), b = at(key, j - 24); return a != null && b != null ? a - b : null; };

const upstream = SERIES.filter((s) => !s.key.startsWith("grafrath")).map((s) => {
  const lr = lastRaw(s.key);
  return { key: s.key, name: s.name, unit: s.unit, t: lr ? lr[0] : null, value: lr ? lr[1] : null, delta24: r2(delta24(s.key), s.key === "ammersee_w" ? 3 : 2) };
});
const lrQ = lastRaw("grafrath_q"), lrW = lastRaw("grafrath_w");

const recentFrom = i0 - 30 * 24 + 1;
const series = (key, from, to, d) => { const o = []; for (let i = from; i <= to; i++) o.push(r2(at(key, i), d)); return o; };

// Tagesübersicht der Prognose (MEZ/MESZ-Tage nach Ortszeit vereinfacht als UTC+1)
const fcDays = [];
{
  const firstT = tIssue + HOUR;
  const byDay = new Map();
  for (let l = 0; l < H; l++) {
    const d = new Date(firstT + l * HOUR + HOUR).toISOString().slice(0, 10);
    if (!byDay.has(d)) byDay.set(d, []);
    byDay.get(d).push(l);
  }
  for (const [d, ls] of byDay) {
    if (ls.length < 12) continue;
    const mean = (arr) => ls.reduce((a, l) => a + arr[l], 0) / ls.length;
    // Niederschlag: erst Tagessumme je Member, dann Quantile (Summe der Stundenmediane wäre viel zu klein)
    const [p50, p90] = wQuantiles(members.map(({ pf }) => ls.reduce((a, l) => a + pf[l], 0)), mW, [0.5, 0.9]);
    fcDays.push({
      date: d,
      q: [r2(mean(qBands[0])), r2(mean(qBands[2])), r2(mean(qBands[4]))],
      w: [Math.round(mean(wBands[0])), Math.round(mean(wBands[2])), Math.round(mean(wBands[4]))],
      p: r2(p50, 1),
      p90: r2(p90, 1),
    });
  }
}

const latest = {
  generated: now,
  issued: tIssue,
  current: {
    t: lrQ ? lrQ[0] : tIssue,
    q: lrQ ? lrQ[1] : qObs,
    w: lrW ? lrW[1] : wObs,
    dq24: r2(delta24("grafrath_q")),
    dw24: r2(delta24("grafrath_w"), 0),
    q24,
    percentile: pctRank,
  },
  stats: { ...GRAFRATH_STATS, MQ: r2(MQ, 1), climYears: [days[0].slice(0, 4), String(thisYear - 1)] },
  upstream,
  recent: { t0: t0 + recentFrom * HOUR, step: HOUR, q: series("grafrath_q", recentFrom, i0, 2), w: series("grafrath_w", recentFrom, i0, 0) },
  forecast: {
    t0: tIssue + HOUR,
    step: HOUR,
    pct: PCT,
    q: qBands.map((b) => Array.from(b, (x) => r2(x))),
    w: wBands.map((b) => Array.from(b, (x) => r2(x, 1))),
    lake: lakeBands.map((b) => Array.from(b, (x) => r2(x, 3))),
    precip: precipFc,
    members: members.length,
    models: MODELS.filter((m) => ens[m.model]).map((m) => m.label),
    days: fcDays,
  },
  precipPast: { t0: tIssue - 7 * 24 * HOUR + HOUR, step: HOUR, p: precipPast },
  snow: {
    swe: r2(sweAmmer, 0),
    assim: snowOpt ? CFG.snow.name : null,
    stations: ["06214", "03677", "02290"].map((id) => {
      const s = SNOW_STATIONS.find((x) => x.id === id), m = snowData.get(id);
      const d = m && m.size ? [...m.keys()].sort().at(-1) : null;
      return { name: s.name, elev: s.elev, date: d, cm: d ? m.get(d) : null };
    }),
  },
  skill: SKILL.skill,
  skillPeriod: SKILL.valPeriod ?? null,
  calibrated: P.calibrated,
};
fs.writeFileSync(path.join(SITE_DATA_DIR, "latest.json"), JSON.stringify(latest));

const history = {
  generated: now,
  start: days[0],
  q: days.map((d) => daily.get(d).q),
  qx: days.map((d) => daily.get(d).qx),
  w: days.map((d) => daily.get(d).w),
  clim: { pct: CPCT, from: { q: +days[0].slice(0, 4), w: CLIM_W_FROM }, q: clim.q, w: clim.w },
};
fs.writeFileSync(path.join(SITE_DATA_DIR, "history.json"), JSON.stringify(history));

// ------------------------------------------------------------------ 8) Prognosearchiv + Prüfung
const added = appendForecast(archive, tIssue, { w: [wBands[0], wBands[2], wBands[4]], q: [qBands[0], qBands[2], qBands[4]] }, qc);
fs.writeFileSync(path.join(SITE_DATA_DIR, "archive.json"), JSON.stringify({ step: 6 * HOUR, items: archive }));
const obsW = (ms) => { const i = I(ms); return i >= 0 && i < n && Number.isFinite(G.grafrath_w[i]) ? G.grafrath_w[i] : NaN; };
const verifyOut = {
  generated: now,
  hindcast: VERIFY && { period: VERIFY.period, split: VERIFY.split, issues: VERIFY.issues, table: VERIFY.table, halves: VERIFY.halves, chosen: VERIFY.chosen },
  live: { ...liveStats(archive, obsW, nowH), archived: archive.length, firstArchived: archive[0]?.t ?? null },
  bias: bias && { ...BC, pct: Object.fromEntries([24, 72, 168, 336].map((L) => [L, +((biasFactor(bias.corr, L, BC) - 1) * 100).toFixed(1)])) },
  past: pastForecasts(archive, tIssue),
};
fs.writeFileSync(path.join(SITE_DATA_DIR, "verify.json"), JSON.stringify(verifyOut));

fs.writeFileSync(path.join(SITE_DATA_DIR, "gauges.json"), JSON.stringify(gaugeCache));
// Wetterdaten für den nächsten Lauf zwischenspeichern (gerundet)
fs.writeFileSync(path.join(SITE_DATA_DIR, "weather.json"), JSON.stringify(weatherOut, (k, v) => (typeof v === "number" && !Number.isInteger(v) ? +v.toFixed(2) : v)));
// Status: Probleme in Folge zählen (Benachrichtigung ab 3, siehe .github/workflows/update.yml)
const prev = await previous("status.json");
const major = issues.filter((x) => x.major);
const status = {
  generated: now,
  ok: !major.length,
  issues,
  problemRuns: major.length ? (prev?.problemRuns ?? 0) + 1 : 0,
  lastOk: major.length ? prev?.lastOk ?? null : now,
  weather: { det: weatherOut.det?.fetched ?? null, ens: Object.fromEntries(Object.entries(weatherOut.ens).map(([k, v]) => [k, v.fetched])) },
};
fs.writeFileSync(path.join(SITE_DATA_DIR, "status.json"), JSON.stringify(status));
log(`Status: ${status.ok ? "ok" : `${status.problemRuns}. Problemlauf in Folge`}`);
log("geschrieben: latest.json, history.json, verify.json, archive.json, gauges.json, weather.json, status.json", `(${archive.length} archivierte Prognosen${added ? ", neu ergänzt" : ""})`);
