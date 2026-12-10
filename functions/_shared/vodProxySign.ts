import type { VodEpisode, VodResolveResponse } from "../../src/types.js";
export const VOD_PROXY_SIGN_TTL_SEC = 6 * 3600;
export const VOD_PROXY_MAX_FUTURE_SKEW_SEC = 300;
const SIGN_DOMAIN_PREFIX = "101movies:vod-proxy:v1:";

const textEncoder = new TextEncoder();

export type VodProxyMode = "full" | "manifest";

export interface VodProxySigner {
  exp: number;
  signExactUrl: (targetUrl: string, mode: VodProxyMode) => Promise<string>;
  signToken: (targetUrl: string, mode: VodProxyMode) => Promise<string>;
}

export function getVodProxySigningSecret(env?: Record<string, any>): string {
  const key = env?.VOD_PROXY_SECRET;
  return typeof key === "string" && key.trim().length >= 32 ? key.trim() : "";
}

// Only server-selected media URLs get a grant. Never sign a client-supplied URL.
export async function authorizeStreams(data: VodResolveResponse, secret: string): Promise<VodResolveResponse> {
  if (!data.sources.length || !secret) return data;
  const signer = await createVodProxySigner(secret);
  if (!signer) return data;
  const result = structuredClone(data);
  const byTarget = new Map<string, VodEpisode[]>();
  for (const source of result.sources) {
    for (const group of [source, ...(source.seasons || []), ...source.playGroups]) {
      for (const episode of group.episodes) {
        if (!/\.m3u8/i.test(episode.url)) continue;
        try {
          const target = new URL(episode.url).href;
          const list = byTarget.get(target);
          if (list) list.push(episode);
          else byTarget.set(target, [episode]);
        } catch { /* A malformed episode cannot be proxied. */ }
      }
    }
  }
  // Reuse one grant across duplicate season/play-group entries, with bounded concurrency.
  const targets = [...byTarget];
  for (let i = 0; i < targets.length; i += 32) {
    await Promise.all(targets.slice(i, i + 32).map(async ([target, episodes]) => {
      const auth = "exp=" + signer.exp + "&sig=" + await signer.signToken(target, "manifest");
      for (const episode of episodes) episode.proxyAuth = auth;
    }));
  }
  return result;
}

function getWebCrypto(): Crypto | undefined {
  return typeof crypto !== "undefined" ? crypto : (globalThis as any).crypto;
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  const webCrypto = getWebCrypto()!;
  return webCrypto.subtle.importKey(
    "raw",
    textEncoder.encode(`${SIGN_DOMAIN_PREFIX}${secret}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

async function computeHmacToken(
  key: CryptoKey,
  payload: string
): Promise<string> {
  const webCrypto = getWebCrypto()!;
  const sigBuf = await webCrypto.subtle.sign(
    "HMAC",
    key,
    textEncoder.encode(payload)
  );
  return bytesToBase64Url(new Uint8Array(sigBuf, 0, 16));
}

function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export async function createVodProxySigner(
  signingSecret: string,
  exp?: number
): Promise<VodProxySigner | null> {
  const trimmed = typeof signingSecret === "string" ? signingSecret.trim() : "";
  if (!trimmed || !getWebCrypto()?.subtle) return null;

  const key = await importHmacKey(trimmed);
  const expSec =
    typeof exp === "number" && Number.isInteger(exp)
      ? exp
      : Math.floor(Date.now() / 1000) + VOD_PROXY_SIGN_TTL_SEC;
  const signToken = (target: string, mode: VodProxyMode) =>
    computeHmacToken(key, [mode, expSec, "u:" + target].join("\n"));
  return {
    exp: expSec,
    signToken,
    async signExactUrl(target, mode) {
      const sig = await signToken(target, mode);
      return "/api/vod/proxy?mode=" + mode + "&url=" + encodeURIComponent(target) +
        "&exp=" + expSec + "&sig=" + sig;
    },
  };
}

export async function verifyVodProxySignature(
  reqUrl: URL,
  signingSecret: string,
  manifestOnlyEnforced = false
): Promise<boolean> {
  const trimmedSecret =
    typeof signingSecret === "string" ? signingSecret.trim() : "";
  if (!trimmedSecret || !getWebCrypto()?.subtle) return false;

  const targetUrl = (reqUrl.searchParams.get("url") || "").trim();
  const sig = (reqUrl.searchParams.get("sig") || "").trim();
  const expRaw = (reqUrl.searchParams.get("exp") || "").trim();
  if (reqUrl.searchParams.has("p") || reqUrl.searchParams.has("sign")) return false;

  if (!targetUrl || !sig || !/^\d+$/.test(expRaw)) return false;

  const exp = Number(expRaw);
  const nowSec = Math.floor(Date.now() / 1000);
  if (
    !Number.isInteger(exp) ||
    exp < nowSec ||
    exp > nowSec + VOD_PROXY_SIGN_TTL_SEC + VOD_PROXY_MAX_FUTURE_SKEW_SEC
  ) {
    return false;
  }

  let targetParsed: URL;
  try {
    targetParsed = new URL(targetUrl);
  } catch {
    return false;
  }

  const effectiveMode: VodProxyMode =
    !manifestOnlyEnforced && reqUrl.searchParams.get("mode") === "full"
      ? "full"
      : "manifest";

  const key = await importHmacKey(trimmedSecret);

  const expectedRaw = await computeHmacToken(
    key,
    `${effectiveMode}\n${exp}\nu:${targetUrl}`
  );
  if (timingSafeEqualStr(sig, expectedRaw)) return true;

  const normalizedTarget = targetParsed.toString();
  if (normalizedTarget !== targetUrl) {
    const expectedNorm = await computeHmacToken(
      key,
      `${effectiveMode}\n${exp}\nu:${normalizedTarget}`
    );
    if (timingSafeEqualStr(sig, expectedNorm)) return true;
  }

  return false;
}

export function canFallbackToVodProxySignature(
  request: Request,
  url: URL,
  isAllowedOriginFn: (candidate: string, url: URL) => boolean
): boolean {
  const rawOrigin = request.headers.get("Origin");
  if (rawOrigin !== null) {
    const trimmedOrigin = rawOrigin.trim();
    // Sandboxed WebViews (Android/iOS) may send Origin: null; permit ONLY into HMAC sig verification
    if (
      trimmedOrigin.toLowerCase() !== "null" &&
      !isAllowedOriginFn(trimmedOrigin, url)
    ) {
      return false;
    }
  }

  const rawReferer = request.headers.get("Referer");
  if (rawReferer !== null) {
    const referer = rawReferer.trim();
    if (!referer) return false;
    try {
      const refOrigin = new URL(referer).origin;
      if (!isAllowedOriginFn(refOrigin, url)) {
        return false;
      }
    } catch {
      return false;
    }
  }

  return true;
}
