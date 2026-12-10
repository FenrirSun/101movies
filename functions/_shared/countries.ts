import { TMDB_BASE_URL } from "./tmdb";

const countries = new Map<string, { code: string; until: number }>();

// TMDB movie lists often omit origin_country. Only look up the missing IDs on a rendered page.
export async function countryPage(query: URLSearchParams, key: string): Promise<Response> {
  const type = query.get("type");
  const ids = [...new Set((query.get("ids") || "").split(","))];
  if ((type !== "movie" && type !== "tv") || ids.length > 20 || ids.some(id => !/^[1-9]\d{0,11}$/.test(id))) {
    return Response.json({ error: "Invalid media identifiers" }, { status: 400 });
  }
  if (!key) return Response.json({ error: "TMDB unavailable" }, { status: 503 });
  const result: Record<string, string> = {};
  let cursor = 0;
  const deadline = Date.now() + 6000;
  const worker = async () => {
    while (cursor < ids.length) {
      const id = ids[cursor++];
      const cacheKey = type + ":" + id;
      const cached = countries.get(cacheKey);
      if (cached && cached.until > Date.now()) {
        result[id] = cached.code;
        continue;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) continue;
      try {
        const res = await fetch(TMDB_BASE_URL + "/" + type + "/" + id + "?api_key=" + encodeURIComponent(key), {
          signal: AbortSignal.timeout(Math.min(2500, remaining)),
        });
        if (!res.ok) { await res.body?.cancel(); continue; }
        const data = await res.json() as { origin_country?: string[]; production_countries?: { iso_3166_1: string }[] };
        const code = data.origin_country?.[0] || data.production_countries?.[0]?.iso_3166_1 || "";
        if (code && !/^[A-Z]{2}$/.test(code)) continue;
        if (countries.size >= 2000) countries.delete(countries.keys().next().value!);
        countries.set(cacheKey, { code, until: Date.now() + (code ? 86400_000 : 3600_000) });
        result[id] = code;
      } catch { /* Leave transient failures uncached so a later page can retry. */ }
    }
  };
  await Promise.all(Array.from({ length: Math.min(5, ids.length) }, worker));
  const complete = Object.keys(result).length === ids.length;
  return Response.json(result, { headers: {
    "Cache-Control": complete ? "public, max-age=3600, s-maxage=86400" : "no-store",
  } });
}
