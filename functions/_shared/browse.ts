import { HOME_PAGE_SIZE, MEDIA_CATEGORIES, TMDB_PAGE_SIZE } from "../../src/types";
import { isValidGenreParam, resolveTmdbGenre, TMDB_BASE_URL } from "./tmdb";

export async function browsePage(query: URLSearchParams, apiKey: string): Promise<Response> {
  const type = query.get("type");
  const page = Number(query.get("page") || 1);
  const genre = query.get("genre") || "all";
  const region = query.get("region") || "";
  const year = query.get("year") || "";
  if (year && !/^(19|20)\d{2}$/.test(year)) {
    const range = /^(\d{4})-(\d{4})$/.exec(year);
    if (!range || Number(range[1]) < 1896 || Number(range[2]) > 2015 ||
        Number(range[2]) - Number(range[1]) !== 4 || Number(range[2]) % 5 !== 0) {
      return Response.json({ error: "Invalid year range" }, { status: 400 });
    }
  }
  if ((type !== "movie" && type !== "tv") || !Number.isInteger(page) ||
      page < 1 || page > 500 || (region && region !== "CN|HK|TW" && !/^[A-Z]{2}$/.test(region)) ||
      !MEDIA_CATEGORIES.some(c => c.id === genre)) {
    return Response.json({ error: "Invalid browse filters" }, { status: 400 });
  }
  return fetchPage(type, apiKey, query.get("lang"), page, genre, region, year, HOME_PAGE_SIZE);
}

// 年度榜单与首页均展示 TMDB 片单，播放源在进入详情时匹配。
export async function rankingsPage(type: string, query: URLSearchParams, apiKey: string): Promise<Response> {
  const page = Number(query.get("page") || 1);
  const year = query.get("year")?.trim() || String(new Date().getUTCFullYear());
  const genre = query.get("genre")?.trim().toLowerCase() || "all";
  if (!Number.isInteger(page) || page < 1 || page > 500 ||
      (type !== "movie" && type !== "tv") || !/^(19|20)\d{2}$/.test(year) || !isValidGenreParam(genre)) {
    return Response.json({ error: "Invalid ranking filters" }, { status: 400 });
  }
  return fetchPage(type, apiKey, query.get("lang"), page, genre, "", year);
}

async function fetchPage(
  type: "movie" | "tv",
  apiKey: string,
  lang: string | null,
  page: number,
  genre: string,
  region: string,
  year: string,
  pageSize = TMDB_PAGE_SIZE
): Promise<Response> {
  if (!apiKey) return Response.json({ error: "TMDB unavailable" }, { status: 503 });
  const country = region || (genre === "hk" ? "HK" : genre === "cn" ? "CN|HK|TW" : "");
  const discover = Boolean(year || country || genre !== "all");
  const endpoint = discover ? `/discover/${type}` : `/trending/${type}/week`;
  const params = new URLSearchParams({
    language: lang === "zh" ? "zh-CN" : "en-US",
    api_key: apiKey,
  });
  if (discover) {
    params.set("sort_by", "popularity.desc");
    const dateField = type === "movie" ? "primary_release_date" : "first_air_date";
    const [start, end] = (year || "").split("-");
    params.set(dateField + ".lte", end ? end + "-12-31" : new Date().toISOString().slice(0, 10));
    if (end) params.set(dateField + ".gte", start + "-01-01");
    else if (start) params.set(type === "movie" ? "primary_release_year" : "first_air_date_year", start);
    if (country) params.set("with_origin_country", country);
    if (genre !== "all" && genre !== "hk" && genre !== "cn") {
      params.set("with_genres", resolveTmdbGenre(type, genre));
    }
  }
  async function load(sourcePage: number) {
    const res = await fetch(`${TMDB_BASE_URL}${endpoint}?${params}&page=${sourcePage}`, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error("TMDB request failed");
    const data = await res.json() as { results: object[]; total_pages: number; total_results: number };
    if (!Array.isArray(data.results) || !Number.isInteger(data.total_pages)) throw new Error("Invalid list");
    return data;
  }
  try {
    // Each 24-item home page spans two consecutive 20-item TMDB pages.
    const offset = (page - 1) * pageSize;
    const first = Math.min(500, Math.floor(offset / TMDB_PAGE_SIZE) + 1);
    const [data, next] = await Promise.all([
      load(first),
      pageSize > TMDB_PAGE_SIZE && first < 500 ? load(first + 1).catch(() => null) : null,
    ]);
    const sourcePages = Math.min(500, data.total_pages);
    let totalPages = sourcePages;
    let results = data.results;
    if (pageSize > TMDB_PAGE_SIZE) {
      if (!Number.isInteger(data.total_results)) throw new Error("Invalid result count");
      totalPages = Math.ceil(Math.min(data.total_results, sourcePages * TMDB_PAGE_SIZE) / pageSize);
      if (first < sourcePages && !next) throw new Error("Missing continuation");
      const start = offset % TMDB_PAGE_SIZE;
      results = results.concat(next?.results ?? []).slice(start, start + pageSize);
    }
    return Response.json({ page, total_pages: totalPages,
      results: results.map(item => ({ ...item, media_type: type })) },
      { headers: { "Cache-Control": "public, max-age=300, s-maxage=1800" } });
  } catch {
    return Response.json({ error: "Failed to load page" }, { status: 502 });
  }
}
