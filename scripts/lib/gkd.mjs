// Abruf von Messwerten beim Gewässerkundlichen Dienst Bayern (gkd.bayern.de).
// Die Tabellenansicht liefert alle 15-min-Werte eines beliebigen Zeitraums (getestet: 1 Jahr pro Abruf).
// Ausweichquelle für die letzten bis zu 60 Tage: Tabellen des Hochwassernachrichtendienstes (hnd.bayern.de),
// gleiche Rohdaten. Die Web-Firewall des GKD weist die IP-Adressen der GitHub-Runner zeitweise ab
// ("Request Rejected", oft über einen Tag lang).
// Lizenz der Daten: CC BY 4.0, Bayerisches Landesamt für Umwelt.
import { UA } from "../config.mjs";
import { parseGermanLocal, gkdDate, sleep, HOUR, DAY } from "./time.mjs";

const BASE = "https://www.gkd.bayern.de/de/";
const HND_BASE = "https://www.hnd.bayern.de/pegel/isar/";
// Test des Notbetriebs: SIMULATE_OUTAGE=gkd, =hnd oder =gkd,hnd
const simulated = (src) => (process.env.SIMULATE_OUTAGE || "").split(",").map((x) => x.trim()).includes(src);

async function get(url, tries = 4) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, {
        headers: { "User-Agent": UA, Accept: "text/html", "Accept-Language": "de-DE,de;q=0.9" },
        signal: AbortSignal.timeout(90e3),
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      if (text.includes("Request Rejected")) throw new Error("WAF rejected request");
      return text;
    } catch (e) {
      lastErr = e;
      if (i < tries - 1) await sleep(2000 * (i + 1));
    }
  }
  throw new Error(`${new URL(url).hostname} ${url}: ${lastErr?.message}`);
}

const num = (s) => {
  const v = parseFloat(s.replace(/\./g, "").replace(",", "."));
  return Number.isFinite(v) ? v : null;
};

// Tabelle (Zeit | Wert) -> [[utcMs, wert], ...] aufsteigend sortiert
function parseTable(html, scale = 1) {
  const out = [];
  const re = /<tr[^>]*>\s*<td[^>]*>([^<]*)<\/td>\s*<td[^>]*>([^<]*)<\/td>/g;
  let m;
  while ((m = re.exec(html))) {
    const t = parseGermanLocal(m[1]);
    const v = num(m[2].trim());
    if (Number.isFinite(t) && v !== null) out.push([t, +(v * scale).toFixed(6)]);
  }
  out.sort((a, b) => a[0] - b[0]);
  return out;
}

// GKD: Liefert [[utcMs, wert], ...] aufsteigend sortiert.
export async function fetchRaw(series, from, to, tries = 4) {
  // from/to: {y,m,d}
  const url = `${BASE}${series.kind}/isar/p-${series.id}/messwerte/tabelle?beginn=${gkdDate(from.y, from.m, from.d)}&ende=${gkdDate(to.y, to.m, to.d)}`;
  if (simulated("gkd")) throw new Error("GKD: simulierter Ausfall");
  return parseTable(await get(url, tries));
}

// HND: 15-min-Werte der letzten `days` Tage (max. 60)
export async function fetchHnd(series, days, tries = 2) {
  if (!series.hnd) throw new Error(`HND: keine Seite für ${series.key}`);
  const methode = series.kind.endsWith("abfluss") ? "abfluss" : "wasserstand";
  const url = `${HND_BASE}${series.hnd}/tabelle?methode=${methode}&setdiskr=15&days=${Math.max(1, Math.min(60, Math.ceil(days)))}`;
  if (simulated("hnd")) throw new Error("HND: simulierter Ausfall");
  return parseTable(await get(url, tries), series.hndScale ?? 1);
}

// Quellen, die in diesem Lauf wiederholt gescheitert sind, werden übersprungen (spart bei einer Sperre
// je Pegel mehrere vergebliche Versuche).
const failures = { gkd: 0, hnd: 0 };
const SKIP_AFTER = 2;
export const sourceDown = (src) => failures[src] >= SKIP_AFTER;

/**
 * Letzte Messwerte einer Reihe im Zeitraum [fromMs, toMs], zuerst vom GKD, bei Fehlern oder veralteten
 * Daten (letzter Wert älter als staleAfter) zusätzlich vom HND. Rückgabe {raw, source}; wirft, wenn
 * keine Quelle Werte liefert.
 */
export async function fetchRecent(series, fromMs, toMs, { tries = 2, staleAfter = 2 * HOUR } = {}) {
  const ymd = (ms) => { const d = new Date(ms); return { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() }; };
  const errs = [];
  let raw = null;
  const src = [];
  if (!sourceDown("gkd")) {
    try { raw = await fetchRaw(series, ymd(fromMs), ymd(toMs), tries); failures.gkd = 0; src.push("GKD"); }
    catch (e) { failures.gkd++; errs.push(e.message); }
  } else errs.push("GKD übersprungen");
  const stale = !raw?.length || Date.now() - raw.at(-1)[0] > staleAfter;
  if (stale && series.hnd && !sourceDown("hnd") && Date.now() - fromMs <= 60 * DAY) {
    try {
      const h = await fetchHnd(series, (Date.now() - fromMs) / DAY + 1, tries);
      failures.hnd = 0;
      if (h.length) {
        const m = new Map(raw || []);
        for (const [t, v] of h) if (t >= fromMs && t <= toMs && !m.has(t)) m.set(t, v);
        raw = [...m].sort((a, b) => a[0] - b[0]);
        src.push("HND");
      }
    } catch (e) { failures.hnd++; errs.push(e.message); }
  }
  if (!raw?.length) throw new Error(errs.join(" | ") || "keine Werte");
  // Angebrochene erste Stunde verwerfen (ihr Stundenmittel wäre unvollständig)
  const h0 = Math.ceil(raw[0][0] / HOUR) * HOUR;
  if (h0 > raw[0][0]) raw = raw.filter(([t]) => t >= h0);
  return { raw, source: src.join("+") };
}

// Mittelwert je UTC-Stunde [h, h+1) -> Map(hourMs -> wert)
export function toHourly(raw) {
  const sum = new Map(), cnt = new Map();
  for (const [t, v] of raw) {
    const h = Math.floor(t / HOUR) * HOUR;
    sum.set(h, (sum.get(h) || 0) + v);
    cnt.set(h, (cnt.get(h) || 0) + 1);
  }
  const out = new Map();
  for (const [h, s] of sum) out.set(h, s / cnt.get(h));
  return out;
}

// Aktuelle Werte aller Pegel einer Flussgebiets-Karte des HND (ein Abruf für alle Pegel).
export async function fetchHndSnapshot(region = "isar", tries = 2) {
  if (simulated("hnd")) throw new Error("HND: simulierter Ausfall");
  const html = await get(`https://www.hnd.bayern.de/pegel/${region}`, tries);
  const attr = (s, a) => (s.match(new RegExp(a + '="([^"]*)"')) || [])[1];
  const out = {};
  for (const tag of html.match(/<img[^>]*data-name[^>]*>/g) || []) {
    const id = (attr(tag, "id") || "").replace(/^p/, "");
    out[id] = {
      w: num(attr(tag, "data-wert") || ""),
      q: num(attr(tag, "data-wert2") || ""),
      ms: attr(tag, "data-ms") || null,
      t: parseGermanLocal(attr(tag, "data-datum") || ""),
    };
  }
  return out;
}
