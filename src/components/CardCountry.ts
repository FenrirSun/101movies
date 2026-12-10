import { api } from "../api";
import { isZh } from "../i18n";
import type { MediaItem } from "../types";

const labels: Record<string, [string, string]> = {
  CN: ["中国大陆", "China"], HK: ["中国香港", "Hong Kong"], TW: ["中国台湾", "Taiwan"],
  US: ["美国", "USA"], GB: ["英国", "UK"], JP: ["日本", "Japan"], KR: ["韩国", "South Korea"],
  FR: ["法国", "France"], DE: ["德国", "Germany"], IT: ["意大利", "Italy"], IN: ["印度", "India"],
  CA: ["加拿大", "Canada"], AU: ["澳大利亚", "Australia"], ES: ["西班牙", "Spain"], TH: ["泰国", "Thailand"],
};
const names = new Map<string, Intl.DisplayNames>();
function countryName(code: string): string {
  if (!/^[A-Z]{2}$/.test(code)) return "—";
  if (labels[code]) return labels[code][isZh() ? 0 : 1];
  const lang = isZh() ? "zh-CN" : "en";
  try {
    if (!names.has(lang)) names.set(lang, new Intl.DisplayNames([lang], { type: "region" }));
    return names.get(lang)!.of(code) || code;
  } catch { return code; } // Older TV browsers lack Intl.DisplayNames.
}

type Card = { node: HTMLElement; signal: AbortSignal };
const pending = new Map<string, Card[]>();
const queued = new Set<string>();
const cache = new Map<string, string>();
let timer: ReturnType<typeof setTimeout> | undefined;

async function lookup(type: string, ids: string[]) {
  const ctrl = new AbortController();
  const timeout = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch("/api/tmdb/countries?type=" + type + "&ids=" + ids.join(","), { signal: ctrl.signal });
    if (!res.ok) return;
    const data = await res.json();
    for (const id of ids) {
      const key = type + ":" + id;
      const code = data[id];
      if (typeof code !== "string" || (code && !/^[A-Z]{2}$/.test(code))) continue;
      if (cache.size >= 1000) cache.delete(cache.keys().next().value!);
      cache.set(key, code);
      for (const card of pending.get(key) || []) {
        if (!card.signal.aborted) card.node.textContent = countryName(code);
      }
    }
  } catch { /* Country is optional. Keep the list usable when TMDB is slow. */ }
  finally {
    clearTimeout(timeout);
    for (const id of ids) pending.delete(type + ":" + id);
  }
}

function flush() {
  timer = undefined;
  for (const type of ["movie", "tv"]) {
    const ids: string[] = [];
    for (const key of queued) {
      if (!key.startsWith(type + ":")) continue;
      queued.delete(key);
      if (pending.get(key)?.some(card => !card.signal.aborted)) ids.push(key.split(":")[1]);
      else pending.delete(key);
    }
    ids.sort();
    for (let i = 0; i < ids.length; i += 20) void lookup(type, ids.slice(i, i + 20));
  }
}

export function showCardCountry(node: HTMLElement, item: MediaItem, type: "movie" | "tv", signal: AbortSignal) {
  const key = type + ":" + item.id;
  const code = item.origin_country?.[0] || item.production_countries?.[0]?.iso_3166_1;
  const details = code || cache.has(key) ? undefined : api.getCachedDetails(type, String(item.id));
  const known = code || details?.origin_country?.[0] || details?.production_countries?.[0]?.iso_3166_1 || cache.get(key);
  node.textContent = countryName(known || "");
  if (known !== undefined) return;
  const waiting = pending.get(key);
  if (waiting) { waiting.push({ node, signal }); return; }
  pending.set(key, [{ node, signal }]);
  queued.add(key);
  if (timer === undefined) timer = setTimeout(flush, 80);
}
