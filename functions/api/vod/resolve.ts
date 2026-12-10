import { authorizeStreams, getVodProxySigningSecret } from "../../_shared/vodProxySign";
import { getTmdbKey } from "../../_shared/tmdb";
import {
  getVodConfigVersion,
  resolveStreamsForMedia,
} from "../../_shared/tvboxService";

export const onRequestGet: PagesFunction = async (context) => {
  const url = new URL(context.request.url);
  const typeParam = url.searchParams.get("type");
  const type: "tv" | "movie" = typeParam === "tv" ? "tv" : "movie";
  const tmdbId = (url.searchParams.get("id") || "").trim();
  if (!/^\d{1,12}$/.test(tmdbId)) {
    return Response.json(
      { error: "Invalid TMDB id" },
      { status: 400, headers: { "Cache-Control": "no-store" } }
    );
  }
  const customKeyword = url.searchParams.get("wd") || undefined;
  const seasonParam = url.searchParams.get("season");
  const parsedSeason = seasonParam ? parseInt(seasonParam, 10) : NaN;
  const seasonNumber =
    Number.isFinite(parsedSeason) && parsedSeason > 0 ? parsedSeason : undefined;
  const rawMode = url.searchParams.get("raw") === "1";
  const disabledStr = url.searchParams.get("disabled") || "";
  if ((customKeyword?.length || 0) > 100 || disabledStr.length > 1024) {
    return Response.json({ error: "Invalid filters" }, { status: 400 });
  }
  const disabledSiteIds = disabledStr
    ? disabledStr
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [];

  const apiKey = getTmdbKey(context.env);
  const env = context.env as Record<string, any>;
  const catalogDb = env.CATALOG_DB || (env.VOD_CATALOG_ENABLED === "1" ? env.DB : undefined);

  try {
    const resolved = await resolveStreamsForMedia({
      tmdbId,
      type,
      customKeyword,
      disabledSiteIds,
      tmdbApiKey: apiKey,
      seasonNumber,
      rawMode,
      bypassCache: url.searchParams.has("_r"),
      catalogDb,
      waitUntil: (promise) => context.waitUntil(promise),
    });
    const hasSources = Array.isArray(resolved?.sources) && resolved.sources.length > 0;
    const edgeTtl = !hasSources ? 30 : rawMode || resolved.isOngoing || seasonNumber ? 300 : 900;
    const cacheControl = resolved.hadTransientErrors ? "no-store" : "public, max-age=0, s-maxage=" + edgeTtl;
    return Response.json(await authorizeStreams(resolved, getVodProxySigningSecret(env)), {
      headers: {
        "Cache-Control": cacheControl,
        "X-Vod-Version": getVodConfigVersion(),
      },
    });
  } catch (err: any) {
    console.error("Failed to resolve VOD streams:", err);
    return Response.json(
      { error: "Failed to resolve VOD streams" },
      { status: 500 }
    );
  }
};
