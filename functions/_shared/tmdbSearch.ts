import { TMDB_BASE_URL, normalizeMediaItemTitles } from "./tmdb.js";
import { isChineseTitle, toSimplifiedChinese } from "./tvboxService.js";

export function extractTrailingYear(rawQuery: string): {
  cleanTitle: string;
  targetYear?: string;
} {
  const trimmed = rawQuery.trim();
  const match = trimmed.match(/^(.*?)(?:\s+|[（(]\s*|(?<=[\u4e00-\u9fff]))((?:19|20)\d{2})[)）]?\s*$/);
  if (!match) return { cleanTitle: trimmed };
  const candidateTitle = match[1].replace(/[:：\-\s]+$/, "").trim();
  if (!candidateTitle || /^\d+$/.test(candidateTitle)) {
    return { cleanTitle: trimmed };
  }
  return { cleanTitle: candidateTitle, targetYear: match[2] };
}

export function computeSearchRelevance(
  item: any,
  query: string,
  cleanQuery: string,
  targetYear?: string
): number {
  const norm = (s: string) =>
    toSimplifiedChinese(String(s || ""))
      .toLowerCase()
      .replace(/[:：\s\-_'"’“”·.,!?！？()（）]/g, "");

  const titles = [
    item?.title,
    item?.name,
    item?.zh_title,
    item?.en_title,
    item?.original_title,
    item?.original_name,
  ]
    .filter(Boolean)
    .map((s) => norm(String(s)));

  const q = norm(query);
  const cq = norm(cleanQuery);
  let score = 0;

  if (titles.some((t) => t === q || (cq && t === cq))) {
    score += 1400;
  } else if (titles.some((t) => (q && t.startsWith(q)) || (cq && t.startsWith(cq)))) {
    score += 500;
  } else if (titles.some((t) => (q && t.includes(q)) || (cq && t.includes(cq)))) {
    score += 200;
  }

  const votes = Math.max(0, Number(item?.vote_count) || 0);
  const pop = Math.max(0, Number(item?.popularity) || 0);
  score += Math.log10(votes + 1) * 100 + Math.log10(pop + 1) * 40;

  const yearStr = String(item?.release_date || item?.first_air_date || "").slice(0, 4);
  if (targetYear && yearStr === targetYear) {
    score += 800;
  }
  return score;
}

// Search metadata first. Resolve availability only on the player page.
export async function searchTmdb(query: string, apiKey: string): Promise<any[]> {
  if (!query || !apiKey) return [];
  const { cleanTitle, targetYear } = extractTrailingYear(query);
  const candidates = new Map<string, any>();
  let successes = 0;
  const deadline = Date.now() + 6500;

  const crowdedTypes = new Set<string>();
  async function searchTitle(
    title: string, languages: string[], year?: string, page = 1, types = ["movie", "tv"]
  ) {
    const jobs = types.flatMap(type => languages.map(async language => {
      const params = new URLSearchParams({ query: title, language, api_key: apiKey });
      if (page > 1) params.set("page", String(page));
      if (year) params.set(type === "movie" ? "primary_release_year" : "first_air_date_year", year);
      const response = await fetch(TMDB_BASE_URL + "/search/" + type + "?" + params, {
        signal: AbortSignal.timeout(Math.max(1, Math.min(page > 1 ? 1500 : 4200, deadline - Date.now()))),
      });
      if (!response.ok) throw new Error("TMDB search request failed");
      const data = await response.json() as { results?: any[]; total_pages?: number };
      if (!Array.isArray(data.results)) throw new Error("Invalid TMDB search response");
      if (language === "zh-CN" && page === 1 && Number(data.total_pages) > 1) crowdedTypes.add(type);
      return { type, language, items: data.results };
    }));
    for (const result of await Promise.allSettled(jobs)) {
      if (result.status !== "fulfilled") continue;
      successes++;
      const { type, language, items } = result.value;
      for (const item of items) {
        if (!Number.isInteger(item?.id) || item.id <= 0) continue;
        const key = type + ":" + item.id;
        const field = type === "movie" ? "title" : "name";
        const name = String(item[field] || "").trim();
        const entry = candidates.get(key) || { ...item, media_type: type };
        if (name && (language === "en-US" || !entry[field])) entry[field] = name;
        if (isChineseTitle(name)) entry.zh_title = toSimplifiedChinese(name);
        if (!entry.poster_path && item.poster_path) entry.poster_path = item.poster_path;
        candidates.set(key, entry);
      }
    }
  }

  // Separate endpoints keep people and one media type from crowding out the other.
  const title = toSimplifiedChinese(cleanTitle);
  const localized = isChineseTitle(title) ? ["zh-CN"] : ["zh-CN", "en-US"];
  await searchTitle(title, localized, targetYear);
  if (Date.now() < deadline - 500) {
    if (targetYear) {
      // Also preserve literal titles such as Blade Runner 2049.
      await Promise.all([searchTitle(title, ["zh-CN"]), searchTitle(query, localized)]);
    } else {
      const fallback = title.replace(/(?:第[一二三四五六七八九十\d]+[季部]|[：:].+)$/u, "")
        .replace(/[·•，。！？!?,\s-]+/g, " ").trim();
      const extra: Promise<void>[] = [];
      if (crowdedTypes.size) extra.push(searchTitle(title, ["zh-CN"], undefined, 2, [...crowdedTypes]));
      if (cleanTitle !== title) extra.push(searchTitle(cleanTitle, ["zh-TW"]));
      if (fallback && fallback !== title && (candidates.size < 6 || /第.+季|[：:]/.test(title))) {
        extra.push(searchTitle(fallback, localized));
      } else if (!candidates.size && localized.length === 1 && cleanTitle === title) {
        extra.push(searchTitle(title, ["en-US"]));
      }
      await Promise.all(extra);
    }
  }
  if (!successes) throw new Error("TMDB search unavailable");
  return Array.from(candidates.values())
    .map(normalizeMediaItemTitles)
    .map(item => ({ item, score: computeSearchRelevance(item, query, title, targetYear) }))
    .sort((a, b) => b.score - a.score)
    // Cards fetch details separately. Avoid caching full synopses for dozens of matches.
    .map(({ item }) => ({ ...item, overview: "" }));
}
