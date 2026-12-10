import {
  applyApiCorsHeaders,
  buildForbiddenResponse,
  evaluateSameOriginGuard,
  isAllowedOrigin,
  isLocalDevHost,
  isOgApiPath,
  isVodProxyApiPath,
} from "../_shared/apiGuard";
import { getVodConfigVersion, loadVodSitesWithKv } from "../_shared/tvboxService";
import { canFallbackToVodProxySignature, getVodProxySigningSecret } from "../_shared/vodProxySign";

// Per-isolate burst protection. No user identifiers are persisted.
const windows = new Map<string, { until: number; count: number }>();
function exceedsBurst(request: Request, path: string): boolean {
  const ip = request.headers.get("CF-Connecting-IP");
  if (!ip) return false;
  const limit = path === "/api/vod/proxy" ? 180 : path === "/api/vod/resolve" ? 40
    : path === "/api/tmdb/countries" ? 30 : path === "/api/tmdb/search" ? 90 : path === "/api/sync/state" ? 120 : 0;
  if (!limit) return false;
  const key = path + ":" + ip;
  const now = Date.now();
  let bucket = windows.get(key);
  if (!bucket || now >= bucket.until) {
    bucket = { until: now + 60_000, count: 0 };
    if (windows.size >= 2048) windows.delete(windows.keys().next().value!);
    windows.set(key, bucket);
  }
  return ++bucket.count > limit;
}

const EDGE_CACHE_VERSION = "v9";
const REVALIDATION_LOCK_TTL_MS = 20_000;
const inflightRevalidations = new Map<string, number>();

async function normalizeCacheKeyUrl(url: URL, env: Record<string, any>): Promise<string> {
  const normalized = new URL(
    `https://api-cache.101movies.internal${url.pathname}`
  );
  normalized.searchParams.set("__ecv", EDGE_CACHE_VERSION);
  const sortedParams = Array.from(url.searchParams.entries())
    .filter(([k]) => k !== "_r")
    .sort((a, b) =>
      a[0] === b[0]
        ? a[1] < b[1]
          ? -1
          : a[1] > b[1]
          ? 1
          : 0
        : a[0] < b[0]
        ? -1
        : 1
    );
  for (const [k, v] of sortedParams) {
    normalized.searchParams.append(k, v);
  }
  if (url.pathname === "/api/vod/resolve" || url.pathname.startsWith("/api/tmdb/trending/")) {
    normalized.searchParams.set("__sites", getVodConfigVersion());
  }
  // Rotating or enabling the signing key must invalidate cached proxy grants.
  if (url.pathname === "/api/vod/resolve") {
    const secret = getVodProxySigningSecret(env);
    const digest = secret && await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
    normalized.searchParams.set("__signer", digest
      ? Array.from(new Uint8Array(digest, 0, 12), b => b.toString(16).padStart(2, "0")).join("")
      : "off");
  }
  return normalized.toString();
}

function parseCacheControlTtl(cc: string): {
  freshSec: number;
  swrSec: number;
} {
  const sMaxMatch = cc.match(/(?:^|,)\s*s-maxage=(\d+)/i);
  const maxMatch = cc.match(/(?:^|,)\s*max-age=(\d+)/i);
  const swrMatch = cc.match(/(?:^|,)\s*stale-while-revalidate=(\d+)/i);
  const freshSec = sMaxMatch
    ? Number(sMaxMatch[1])
    : maxMatch
    ? Number(maxMatch[1])
    : 0;
  const swrSec = swrMatch ? Number(swrMatch[1]) : 0;
  return {
    freshSec: Number.isFinite(freshSec) ? freshSec : 0,
    swrSec: Number.isFinite(swrSec) ? swrSec : 0,
  };
}

function applyDefaultCacheControl(headers: Headers, pathname: string): void {
  if (headers.get("Cache-Control")) return;
  if (pathname.includes("/tmdb/")) {
    headers.set(
      "Cache-Control",
      "public, max-age=1800, s-maxage=3600, stale-while-revalidate=86400"
    );
  } else if (pathname.includes("/vod/resolve")) {
    headers.set(
      "Cache-Control",
      "public, max-age=1800, s-maxage=3600, stale-while-revalidate=43200"
    );
  } else if (pathname.includes("/danmu")) {
    headers.set(
      "Cache-Control",
      "public, max-age=3600, s-maxage=604800, stale-while-revalidate=86400"
    );
  }
}

function buildEdgeCacheResponse(
  baseResponse: Response,
  outgoingHeaders: Headers
): Response | null {
  const clientCc = outgoingHeaders.get("Cache-Control") || "";
  const lowerCc = clientCc.toLowerCase();
  if (lowerCc.includes("no-store") || lowerCc.includes("private")) {
    return null;
  }

  const { freshSec, swrSec } = parseCacheControlTtl(clientCc);
  const storeHeaders = new Headers(outgoingHeaders);
  storeHeaders.delete("X-Cache-Status");
  storeHeaders.delete("Access-Control-Allow-Origin");
  storeHeaders.delete("Vary");

  // Store extended SWR entries cleanly so stale reads trigger async waitUntil revalidation
  // instead of a synchronous cold miss on Cloudflare's Cache API (which lacks native SWR).
  if (freshSec >= 300 && swrSec > 0) {
    storeHeaders.set("Cache-Control", `public, max-age=${freshSec + swrSec}`);
    storeHeaders.set("X-Cached-At", String(Date.now()));
    storeHeaders.set("X-Fresh-Ttl", String(freshSec));
    storeHeaders.set("X-Client-Cache-Control", clientCc);
  }

  return new Response(baseResponse.body, {
    status: baseResponse.status,
    statusText: baseResponse.statusText,
    headers: storeHeaders,
  });
}

export const onRequest: PagesFunction = async (context) => {
  const url = new URL(context.request.url);
  const isOg = isOgApiPath(url.pathname);
  const isVodProxy = isVodProxyApiPath(url.pathname);

  let allowedCorsOrigin = url.origin;
  if (!isOg) {
    const requireSignal = isVodProxy || !isLocalDevHost(url);
    const guard = evaluateSameOriginGuard(context.request, url, requireSignal);
    // Native HLS clients may omit browser headers. The proxy handler always checks HMAC.
    const nativeProxy = isVodProxy && context.request.method === "GET" &&
      canFallbackToVodProxySignature(context.request, url, isAllowedOrigin);
    if (!guard.allowed && !nativeProxy) {
      return buildForbiddenResponse(url, isVodProxy ? "guard-forbidden" : undefined);
    }
    if (guard.allowed) allowedCorsOrigin = guard.corsOrigin;
    if (exceedsBurst(context.request, url.pathname)) {
      return Response.json({ error: "Too many requests" }, {
        status: 429, headers: { "Retry-After": "60", "Cache-Control": "no-store", "X-Rate-Limit": "burst" },
      });
    }
  }

  if (context.request.method === "OPTIONS") {
    const optHeaders = new Headers({
      "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, Range",
      "Access-Control-Max-Age": "86400",
    });
    applyApiCorsHeaders(optHeaders, isOg, allowedCorsOrigin);
    return new Response(null, {
      status: 204,
      headers: optHeaders,
    });
  }

  const isGet = context.request.method === "GET";
  if (isGet && (url.pathname === "/api/vod/resolve" || url.pathname.startsWith("/api/tmdb/trending/"))) {
    await loadVodSitesWithKv(context.env as Record<string, any>);
  }
  const isCacheableApiGet =
    isGet &&
    !isVodProxy &&
    !isOg &&
    !url.pathname.includes("/sync/");

  const bypassCacheRead = url.searchParams.has("_r");
  const cache = typeof caches !== "undefined" ? (caches as any).default : null;
  const cacheUrl = isCacheableApiGet ? await normalizeCacheKeyUrl(url, context.env) : "";
  const cacheKey = isCacheableApiGet
    ? new Request(cacheUrl, { method: "GET" })
    : null;

  if (cache && cacheKey && !bypassCacheRead) {
    try {
      const cached: Response | undefined = await cache.match(cacheKey);
      if (cached) {
        const cachedAt = Number(cached.headers.get("X-Cached-At") || 0);
        const freshTtl = Number(cached.headers.get("X-Fresh-Ttl") || 0);
        const clientCc = cached.headers.get("X-Client-Cache-Control");
        const isStale =
          freshTtl > 0 &&
          cachedAt > 0 &&
          (Date.now() - cachedAt) / 1000 > freshTtl;

        const outHeaders = new Headers(cached.headers);
        if (clientCc) {
          outHeaders.set("Cache-Control", clientCc);
        }
        outHeaders.delete("X-Cached-At");
        outHeaders.delete("X-Fresh-Ttl");
        outHeaders.delete("X-Client-Cache-Control");
        outHeaders.set("X-Cache-Status", isStale ? "STALE" : "HIT");
        applyApiCorsHeaders(outHeaders, isOg, allowedCorsOrigin);

        const now = Date.now();
        const lockUntil = inflightRevalidations.get(cacheUrl) || 0;
        if (isStale && context.waitUntil && lockUntil <= now) {
          if (inflightRevalidations.size > 200) {
            for (const [k, exp] of inflightRevalidations) {
              if (exp <= now) inflightRevalidations.delete(k);
            }
          }
          inflightRevalidations.set(cacheUrl, now + REVALIDATION_LOCK_TTL_MS);
          const revalidatePromise = (async () => {
            try {
              const freshRes = await context.next();
              if (freshRes.status !== 200) {
                await freshRes.body?.cancel().catch(() => {});
                return;
              }
              const freshHeaders = new Headers(freshRes.headers);
              applyApiCorsHeaders(freshHeaders, isOg, url.origin);
              applyDefaultCacheControl(freshHeaders, url.pathname);
              const { freshSec } = parseCacheControlTtl(
                freshHeaders.get("Cache-Control") || ""
              );
              // Do not overwrite good stale cache with short s-maxage=60 empty-result fallback responses
              if (freshSec < 300) {
                await freshRes.body?.cancel().catch(() => {});
                return;
              }
              const toStore = buildEdgeCacheResponse(freshRes, freshHeaders);
              if (toStore) {
                await cache.put(cacheKey, toStore);
              }
            } catch {
              // Keep stale cache intact on background refresh errors
            } finally {
              inflightRevalidations.delete(cacheUrl);
            }
          })();
          try {
            context.waitUntil(revalidatePromise);
          } catch {
            inflightRevalidations.delete(cacheUrl);
          }
        }

        return new Response(cached.body, {
          status: cached.status,
          statusText: cached.statusText,
          headers: outHeaders,
        });
      }
    } catch {}
  }

  if (!isCacheableApiGet) {
    const response = await context.next();
    const headers = new Headers(response.headers);
    applyApiCorsHeaders(headers, isOg, allowedCorsOrigin);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  // Execute per-request without cross-request Promise sharing (workerd client aborts can strand shared Promises)
  const response = await context.next();
  const headers = new Headers(response.headers);
  applyApiCorsHeaders(headers, isOg, allowedCorsOrigin);

  if (response.status === 200) {
    headers.set("X-Cache-Status", "MISS");
    applyDefaultCacheControl(headers, url.pathname);
  }

  const body = await response.arrayBuffer();

  if (response.status === 200 && cache && cacheKey) {
    const toStore = buildEdgeCacheResponse(
      new Response(body, {
        status: response.status,
        statusText: response.statusText,
      }),
      headers
    );
    if (toStore) {
      if (context.waitUntil) {
        try {
          context.waitUntil(cache.put(cacheKey, toStore));
        } catch {}
      } else {
        cache.put(cacheKey, toStore).catch(() => {});
      }
    }
  }

  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
};
