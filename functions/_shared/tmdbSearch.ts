import { TMDB_BASE_URL, filterReleasedMedia, getTmdbKey } from "./tmdb.js";
import {
  filterItemsByServerAvailability,
  hasJapaneseOrKoreanScript,
  isChineseTitle,
  toSimplifiedChinese,
  type CatalogDbLike,
} from "./tvboxService.js";

/** Open-source baseline query parser; extended ranking/alias logic stays in private build overlay. */
export function extractTrailingYear(rawQuery: string): {
  cleanTitle: string;
  targetYear?: string;
} {
  const trimmed = rawQuery.trim();
  const match = trimmed.match(/^(.*?)\s+[（(]?((?:19|20)\d{2})[)）]?\s*$/);
  if (!match) return { cleanTitle: trimmed };
  const candidateTitle = match[1].replace(/[:：\-\s]+$/, "").trim();
  if (!candidateTitle || /^\d+$/.test(candidateTitle)) {
    return { cleanTitle: trimmed };
  }
  return { cleanTitle: candidateTitle, targetYear: match[2] };
}

/** Open-source baseline relevance scorer. */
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
    item?.original_title,
    item?.original_name,
  ]
    .filter(Boolean)
    .map((s) => norm(String(s)));

  const q = norm(query);
  const cq = norm(cleanQuery);
  let score = 0;

  if (titles.some((t) => t === q || (cq && t === cq))) {
    score += 1000;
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
    score += 400;
  }
  return score;
}

/** Open-source baseline TMDB multi-search + VOD availability filter. */
export async function searchTmdbWithVodAvailability(
  query: string,
  apiKey: string,
  catalogDb?: CatalogDbLike
): Promise<any[]> {
  if (!query || !apiKey) return [];

  const { cleanTitle, targetYear } = extractTrailingYear(query);
  const effectiveQuery = targetYear && cleanTitle ? cleanTitle : query.trim();

  const configs = [
    {
      url: `${TMDB_BASE_URL}/search/multi?query=${encodeURIComponent(effectiveQuery)}&page=1&api_key=${apiKey}`,
      isZh: false,
    },
    {
      url: `${TMDB_BASE_URL}/search/multi?query=${encodeURIComponent(effectiveQuery)}&page=1&language=zh-CN&api_key=${apiKey}`,
      isZh: true,
    },
  ];

  const responses = await Promise.allSettled<any>(
    configs.map((cfg) =>
      fetch(cfg.url, { signal: AbortSignal.timeout(4500) }).then((r) => r.json())
    )
  );

  const zhMap = new Map<string, string>();
  const enMap = new Map<string, string>();
  const candidates = new Map<string, any>();

  responses.forEach((res, i) => {
    if (res.status !== "fulfilled" || !Array.isArray(res.value?.results)) return;
    const isZh = configs[i].isZh;
    for (const item of res.value.results) {
      if (!item || typeof item.id !== "number") continue;
      if (item.media_type !== "movie" && item.media_type !== "tv") continue;
      const key = `${item.media_type}:${item.id}`;
      const title = item.title || item.name;
      if (title) {
        if (isChineseTitle(title)) {
          zhMap.set(key, toSimplifiedChinese(title.trim()));
        } else if ((!isZh || !hasJapaneseOrKoreanScript(title)) && !enMap.has(key)) {
          enMap.set(key, title.trim());
        }
      }
      if (!candidates.has(key)) candidates.set(key, item);
    }
  });

  const merged = Array.from(candidates.values()).map((item) => {
    const key = `${item.media_type}:${item.id}`;
    const zhTitle = zhMap.get(key);
    const enTitle =
      enMap.get(key) ||
      item.original_title ||
      item.original_name ||
      item.title ||
      item.name ||
      "";
    return {
      ...item,
      title: item.title !== undefined ? enTitle || item.title : undefined,
      name: item.name !== undefined ? enTitle || item.name : undefined,
      zh_title: zhTitle,
    };
  });

  merged.sort(
    (a, b) =>
      computeSearchRelevance(b, query, effectiveQuery, targetYear) -
      computeSearchRelevance(a, query, effectiveQuery, targetYear)
  );

  const released = filterReleasedMedia(merged, 1).slice(0, 18);
  return filterItemsByServerAvailability(
    released,
    "movie",
    apiKey,
    12,
    { used: 0, max: 30 },
    catalogDb
  );
}

export { getTmdbKey };
