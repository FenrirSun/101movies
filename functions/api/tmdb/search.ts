import {
  computeSearchRelevance,
  searchTmdb,
} from "../../_shared/tmdbSearch";
import { getTmdbKey } from "../../_shared/tmdb";

export { computeSearchRelevance };

export const onRequestGet: PagesFunction = async (context) => {
  const url = new URL(context.request.url);
  const query = url.searchParams.get("q")?.trim() || "";
  if (query.length > 80) {
    return Response.json(
      { error: "Query too long" },
      { status: 400, headers: { "Cache-Control": "no-store" } }
    );
  }
  const apiKey = getTmdbKey(context.env);

  if (!apiKey) return Response.json({ error: "TMDB unavailable" }, { status: 503 });
  if (!query) {
    return Response.json(
      { results: [] },
      { headers: { "Cache-Control": "public, max-age=0, s-maxage=60" } }
    );
  }

  try {
    const results = await searchTmdb(query, apiKey);
    const hasResults = results.length > 0;
    return Response.json(
      { page: 1, results },
      {
        headers: {
          "Cache-Control": hasResults
            ? "public, max-age=300, s-maxage=1800, stale-while-revalidate=1800"
            : "public, max-age=0, s-maxage=60",
        },
      }
    );
  } catch (err: any) {
    console.warn("TMDB search unavailable");
    return Response.json({ error: "Failed to fetch from TMDB" }, { status: 502 });
  }
};
