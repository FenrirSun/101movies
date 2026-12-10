import { MEDIA_CATEGORIES, resolveGenreId } from "../../src/types";
import { TMDB_BASE_URL } from "./tmdb";

export async function browsePage(query: URLSearchParams, apiKey: string): Promise<Response> {
  const type = query.get("type");
  const page = Number(query.get("page") || 1);
  const genre = query.get("genre") || "all";
  const region = query.get("region") || "";
  if ((type !== "movie" && type !== "tv") || !Number.isInteger(page) ||
      page < 1 || page > 500 || (region && !/^[A-Z]{2}$/.test(region)) ||
      !MEDIA_CATEGORIES.some(c => c.id === genre)) {
    return Response.json({ error: "Invalid browse filters" }, { status: 400 });
  }
  if (!apiKey) return Response.json({ error: "TMDB unavailable" }, { status: 503 });
  const country = region || (genre === "hk" ? "HK" : "");
  const discover = Boolean(country || genre !== "all");
  const endpoint = discover ? `/discover/${type}` : `/trending/${type}/week`;
  const params = new URLSearchParams({
    page: String(page), language: query.get("lang") === "zh" ? "zh-CN" : "en-US",
    api_key: apiKey,
  });
  if (discover) {
    params.set("sort_by", "popularity.desc");
    params.set(type === "movie" ? "primary_release_date.lte" : "first_air_date.lte",
      new Date().toISOString().slice(0, 10));
    if (country) params.set("with_origin_country", country);
    if (genre !== "all" && genre !== "hk") params.set("with_genres", resolveGenreId(type, genre));
  }
  try {
    const res = await fetch(`${TMDB_BASE_URL}${endpoint}?${params}`, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error("TMDB request failed");
    const data = await res.json() as { results: object[]; total_pages: number };
    if (!Array.isArray(data.results) || !Number.isInteger(data.total_pages)) throw new Error("Invalid list");
    return Response.json({ page, total_pages: Math.min(500, data.total_pages),
      results: data.results.map(item => ({ ...item, media_type: type })) },
      { headers: { "Cache-Control": "public, max-age=300, s-maxage=1800" } });
  } catch {
    return Response.json({ error: "Failed to load page" }, { status: 502 });
  }
}
