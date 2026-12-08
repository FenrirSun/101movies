import {
  fetchTmdb,
  fetchTrendingRegion,
  getTmdbKey,
  isValidGenreParam,
  resolveTmdbGenre,
} from "../../../_shared/tmdb";
import { configureVodSitesFromEnv } from "../../../_shared/tvboxService";

export const onRequestGet: PagesFunction = async (context) => {
  const url = new URL(context.request.url);
  const genre = url.searchParams.get("genre")?.trim() || "";
  if (!isValidGenreParam(genre)) {
    return Response.json(
      { error: "Invalid genre" },
      { status: 400, headers: { "Cache-Control": "no-store" } }
    );
  }
  const genreLower = genre.toLowerCase();
  configureVodSitesFromEnv(context.env as Record<string, any>);
  const catalogDb = (context.env as any)?.CATALOG_DB;
  const apiKey = getTmdbKey(context.env);

  if (genreLower === "hk" || genreLower === "cn") {
    if (!apiKey) {
      return Response.json(
        { results: [] },
        { headers: { "Cache-Control": "public, max-age=0, s-maxage=60" } }
      );
    }
    try {
      const results = await fetchTrendingRegion("movie", apiKey, genreLower, catalogDb);
      return Response.json(
        {
          page: 1,
          results,
          total_pages: 1,
          total_results: results.length,
        },
        {
          headers: {
            "Cache-Control":
              results.length > 0
                ? "public, max-age=1800, s-maxage=14400, stale-while-revalidate=86400"
                : "public, max-age=0, s-maxage=60",
          },
        }
      );
    } catch (err: any) {
      console.error(err);
      return Response.json(
        { error: "Failed to fetch HK movies from TMDB" },
        { status: 500 }
      );
    }
  }

  try {
    let data;
    if (genre && genre !== "all") {
      const resolvedGenre = resolveTmdbGenre("movie", genre);
      data = await fetchTmdb(
        `/discover/movie?sort_by=popularity.desc&vote_count.gte=10&with_genres=${encodeURIComponent(
          resolvedGenre
        )}`,
        "movie",
        apiKey,
        3,
        catalogDb
      );
    } else {
      data = await fetchTmdb("/trending/movie/week", "movie", apiKey, 3, catalogDb);
    }
    const hasResults = Array.isArray(data?.results) && data.results.length > 0;
    return Response.json(data, {
      headers: {
        "Cache-Control": hasResults
          ? "public, max-age=1800, s-maxage=14400, stale-while-revalidate=86400"
          : "public, max-age=0, s-maxage=60",
      },
    });
  } catch (err: any) {
    console.error(err);
    return Response.json({ error: "Failed to fetch from TMDB" }, { status: 500 });
  }
};
