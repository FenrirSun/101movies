#!/usr/bin/env node
/**
 * 101Movies 通用视频源定时巡检与 Cloudflare KV 同步脚本（Node.js 20+，覆盖率检测需先执行 npm ci）
 *
 * 候选源输入方式（按优先级，支持合并去重）：
 *   1. 环境变量 CANDIDATE_FEED_URL：一个或多个远程 JSON 地址（逗号或换行分隔）
 *      兼容格式：数组 [...]、{ resources: [...] }、{ data: [...] }、{ sites: [...] }、{ list: [...] }、{ items: [...] }
 *   2. 环境变量 CANDIDATE_VOD_JSON：直接传入 JSON 字符串
 *   3. 本地文件：--input <path> 或默认 .local/candidate-sources.json
 *
 * 写入 Cloudflare KV 所需环境变量（除 --dry-run 外均必填）：
 *   - CF_ACCOUNT_ID
 *   - CF_API_TOKEN         (需具备 Workers KV Storage:Edit 权限)
 *   - CF_KV_NAMESPACE_ID
 *
 * 可选调节环境变量：
 *   - VOD_BROWSE_ORIGIN       (已部署的首页域名，未设置时沿用健康分排序)
 *   - VOD_SITES_KV_KEY        (默认: vod_sites_json)
 *   - VOD_SITES_REPORT_KV_KEY (默认: vod_sites_report)
 *   - MAX_SITES               (默认: 10，建议 5~10 以契合 Cloudflare 50 子请求上限)
 *   - FAST_PROBE_COUNT        (默认: 2)
 *   - MIN_SITES               (默认: 1，低于此数量时拒绝覆盖 KV 防止线上断服)
 *   - PROBE_TIMEOUT_MS        (默认: 5000)
 *   - MAX_LATENCY_MS          (默认: 4500)
 *   - CONCURRENCY             (默认: 8)
 */

import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

const DEFAULT_HEADERS = {
  "User-Agent": "okhttp/4.12.0",
  Accept: "application/json, text/plain, */*",
};

const MACCMS_FALLBACK_PATHS = [
  "/api.php/provide/vod",
  "/api.php/provide/vod/at/json",
  "/inc/apijson.php",
];

function parseArgs(argv) {
  const opts = {
    dryRun: false,
    input: "",
    out: "",
    reportOut: "",
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--input" && argv[i + 1]) {
      opts.input = argv[++i];
    } else if (arg === "--out" && argv[i + 1]) {
      opts.out = argv[++i];
    } else if (arg === "--report-out" && argv[i + 1]) {
      opts.reportOut = argv[++i];
    }
  }
  return opts;
}

function getEnvInt(name, fallback, min = 1, max = 60000) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, parsed));
}

function normalizeApiUrl(rawUrl) {
  return String(rawUrl || "")
    .trim()
    .replace(/\/+\?ac=(?:list|videolist|detail)$/i, "")
    .replace(/\?ac=(?:list|videolist|detail)$/i, "")
    .replace(/\/+$/, "");
}

function isUnsupportedUrl(url) {
  if (!/^https?:\/\//i.test(url)) return true;
  const lower = url.toLowerCase();
  return (
    lower.endsWith(".js") ||
    lower.endsWith(".py") ||
    lower.endsWith(".jar") ||
    lower.includes("/at/xml")
  );
}

function looksLikeVodApiEndpoint(url) {
  const lower = url.toLowerCase();
  return (
    lower.includes("/provide/vod") ||
    lower.includes("api.php/provide") ||
    lower.includes("apijson.php") ||
    lower.includes("provide/vod")
  );
}

function buildCandidateApiUrls(rawUrl) {
  const normalized = normalizeApiUrl(rawUrl);
  if (isUnsupportedUrl(normalized)) return [];

  if (looksLikeVodApiEndpoint(normalized)) {
    return [normalized];
  }

  let parsed;
  try {
    parsed = new URL(normalized);
  } catch {
    return [];
  }

  const origin = parsed.origin;
  const candidates = [];
  for (const suffix of MACCMS_FALLBACK_PATHS) {
    candidates.push(`${origin}${suffix}`);
  }
  // 若用户给的本身就是自定义非标准路径（非根路径），也保留作兜底尝试
  if (parsed.pathname && parsed.pathname !== "/") {
    candidates.push(normalized);
  }
  return [...new Set(candidates)];
}

/**
 * 与 src/server/tvboxService.ts 的 hasPlayableStreamWithoutParsing 规则保持一致：
 * 检查 vod_play_from / vod_play_url 是否包含直链 .m3u8 或 .mp4（排除预告与花絮）
 */
function inspectPlayableStreams(vodPlayFrom, vodPlayUrl) {
  const fromStr = String(vodPlayFrom || "").trim();
  const urlStr = String(vodPlayUrl || "").trim();
  if (!fromStr || !urlStr) {
    return { playable: false, hasM3u8: false };
  }

  let playable = false;
  let hasM3u8 = false;

  const groups = urlStr.split("$$$");
  for (const group of groups) {
    const items = group.split("#");
    for (const part of items) {
      if (!part) continue;
      const dollarIdx = part.indexOf("$");
      const epName = dollarIdx >= 0 ? part.slice(0, dollarIdx) : "";
      const epUrl = (dollarIdx >= 0 ? part.slice(dollarIdx + 1) : part).trim();
      const lowerUrl = epUrl.toLowerCase();
      if (
        !(lowerUrl.startsWith("http://") || lowerUrl.startsWith("https://"))
      ) {
        continue;
      }
      const isM3u8 = lowerUrl.includes(".m3u8");
      const isMp4 = lowerUrl.includes(".mp4");
      if (!isM3u8 && !isMp4) continue;
      if (epName.includes("预告") || epName.includes("花絮")) continue;

      playable = true;
      if (isM3u8) {
        hasM3u8 = true;
        return { playable: true, hasM3u8: true };
      }
    }
  }

  return { playable, hasM3u8 };
}

function extractEntriesFromPayload(payload) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== "object") return [];
  for (const key of ["resources", "data", "sites", "list", "items", "sources"]) {
    if (Array.isArray(payload[key])) {
      return payload[key];
    }
  }
  return [];
}

function parseCandidateEntry(entry) {
  if (!entry || typeof entry !== "object") return null;

  // 上游的 down / offline 描述主页状态，播放 API 另行实测。
  if (entry.enabled === false || entry.disabled === true ||
      String(entry.status || "").trim().toLowerCase() === "disabled") return null;

  const rawApi =
    entry.api ||
    entry.api_url ||
    entry.apiUrl ||
    entry.vod_api ||
    entry.vodApi ||
    entry.url ||
    entry.link;

  if (typeof rawApi !== "string" || !rawApi.trim()) return null;

  const name = String(
    entry.name || entry.title || entry.siteName || entry.key || ""
  ).trim();

  const candidateApis = buildCandidateApiUrls(rawApi);
  if (candidateApis.length === 0) return null;

  let fallbackName = name;
  if (!fallbackName) {
    try {
      fallbackName = new URL(candidateApis[0]).hostname;
    } catch {
      fallbackName = "VOD Source";
    }
  }

  return {
    name: fallbackName,
    rawUrl: rawApi.trim(),
    candidateApis,
  };
}

async function loadRawCandidates(opts, timeoutMs) {
  const collected = [];
  const feedTimestamps = [];

  // 1. 远程 JSON Feed（支持逗号或换行分隔多个 URL）
  const feedEnv = (process.env.CANDIDATE_FEED_URL || "").trim();
  if (feedEnv) {
    const feedUrls = feedEnv
      .split(/[\n,]+/)
      .map((u) => u.trim())
      .filter((u) => /^https?:\/\//i.test(u));

    // 兼容已配置在 GitHub Secret 中的旧地址，同时保留其他自定义订阅。
    const feeds = new Set();
    for (const raw of feedUrls) {
      if (!URL.canParse(raw)) {
        console.warn("[feed] 跳过格式无效的订阅地址");
        continue;
      }
      const url = new URL(raw);
      if (url.hostname === "mylazily.github.io" && url.pathname === "/ziyuanzhan/data/online.json") {
        url.pathname = "/ziyuanzhan/data/latest.json";
      }
      feeds.add(url.href);
    }
    for (const feedUrl of feeds) {
      try {
        const res = await fetch(feedUrl, {
          headers: DEFAULT_HEADERS,
          signal: AbortSignal.timeout(Math.max(timeoutMs, 10000)),
        });
        if (!res.ok) {
          console.warn(`[feed] 拉取失败 HTTP ${res.status}: ${maskUrl(feedUrl)}`);
          continue;
        }
        const json = await res.json();
        if (typeof json?.timestamp === "string") {
          const time = Date.parse(json.timestamp.replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})$/, "$1T$2Z"));
          if (Number.isFinite(time)) {
            const stale = Date.now() - time > 12 * 3600000;
            feedTimestamps.push({ timestamp: new Date(time).toISOString(), stale });
            if (stale) console.warn("[feed] 数据已超过 12 小时，继续逐站实测");
          }
        }
        const entries = extractEntriesFromPayload(json);
        console.log(`[feed] 从远程列表读取 ${entries.length} 条记录`);
        collected.push(...entries);
      } catch (err) {
        console.warn(`[feed] 拉取异常: ${err?.message || err}`);
      }
    }
  }

  // 2. 环境变量内联 JSON
  const inlineJson = (process.env.CANDIDATE_VOD_JSON || "").trim();
  if (inlineJson) {
    try {
      const parsed = JSON.parse(inlineJson);
      const entries = extractEntriesFromPayload(parsed);
      console.log(`[env] 从 CANDIDATE_VOD_JSON 读取 ${entries.length} 条记录`);
      collected.push(...entries);
    } catch (err) {
      console.warn(`[env] CANDIDATE_VOD_JSON 解析失败: ${err?.message || err}`);
    }
  }

  // 3. 本地文件（显式 --input 或未配置远程/内联输入时默认读 .local/candidate-sources.json）
  const inputPath = opts.input
    ? path.resolve(process.cwd(), opts.input)
    : collected.length === 0
    ? path.resolve(process.cwd(), ".local/candidate-sources.json")
    : "";

  if (inputPath) {
    try {
      const text = await fs.readFile(inputPath, "utf8");
      const parsed = JSON.parse(text);
      const entries = extractEntriesFromPayload(parsed);
      console.log(`[file] 从 ${path.basename(inputPath)} 读取 ${entries.length} 条记录`);
      collected.push(...entries);
    } catch (err) {
      if (opts.input) {
        throw new Error(`无法读取输入文件 ${inputPath}: ${err?.message || err}`);
      }
    }
  }

  const parsedCandidates = [];
  const seenKeys = new Set();
  for (const entry of collected) {
    const item = parseCandidateEntry(entry);
    if (!item) continue;
    const dedupKey = item.candidateApis[0].toLowerCase();
    if (seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);
    parsedCandidates.push(item);
  }

  return { candidates: parsedCandidates, feedTimestamps };
}

async function fetchJsonTimed(url, timeoutMs) {
  const start = Date.now();
  const res = await fetch(url, {
    headers: DEFAULT_HEADERS,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const latencyMs = Date.now() - start;
  if (!res.ok) {
    return { ok: false, latencyMs, reason: `http_${res.status}` };
  }
  const text = await res.text();
  try {
    const data = JSON.parse(text);
    if (!data || typeof data !== "object") {
      return { ok: false, latencyMs, reason: "invalid_json_object" };
    }
    return { ok: true, latencyMs, data };
  } catch {
    return { ok: false, latencyMs, reason: "non_json_response" };
  }
}

function pickSearchProbeKeyword(list) {
  for (const item of list) {
    const rawName = String(item?.vod_name || "").trim();
    if (!rawName) continue;
    const cleaned = rawName
      .replace(/[(（【\[][^)\]）】]*[)\]）】]/g, "")
      .replace(/第[一二两三四五六七八九十\d]+[季部集期].*$/g, "")
      .trim();
    if (cleaned.length >= 2) {
      return cleaned.slice(0, 12);
    }
  }
  return "";
}

async function probeApiEndpoint(apiUrl, timeoutMs) {
  const sep = apiUrl.includes("?") ? "&" : "?";

  // 步骤 1：校验 videolist 接口格式及直链播放流
  let listRes;
  try {
    listRes = await fetchJsonTimed(`${apiUrl}${sep}ac=videolist&pg=1`, timeoutMs);
  } catch (err) {
    return { ok: false, reason: err?.name === "TimeoutError" ? "timeout" : "network_error" };
  }
  if (!listRes.ok) {
    return { ok: false, reason: listRes.reason };
  }

  const list = Array.isArray(listRes.data?.list) ? listRes.data.list : [];
  if (list.length === 0) {
    return { ok: false, reason: "empty_list" };
  }

  let playableCount = 0;
  let m3u8Count = 0;
  const playableItems = [];

  for (const item of list) {
    const check = inspectPlayableStreams(item?.vod_play_from, item?.vod_play_url);
    if (check.playable) {
      playableCount++;
      playableItems.push(item);
      if (check.hasM3u8) m3u8Count++;
    }
  }

  if (playableCount === 0) {
    return { ok: false, reason: "no_direct_stream" };
  }

  // 步骤 2：校验 wd= 关键词搜索能力（101movies 匹配与解析强依赖 wd=）
  const keyword = pickSearchProbeKeyword(playableItems);
  let searchLatencyMs = listRes.latencyMs;
  if (keyword) {
    let searchRes;
    try {
      searchRes = await fetchJsonTimed(
        `${apiUrl}${sep}ac=videolist&wd=${encodeURIComponent(keyword)}`,
        timeoutMs
      );
    } catch (err) {
      return {
        ok: false,
        reason: err?.name === "TimeoutError" ? "search_timeout" : "search_network_error",
      };
    }
    if (!searchRes.ok) {
      return { ok: false, reason: `search_${searchRes.reason}` };
    }
    const searchList = Array.isArray(searchRes.data?.list)
      ? searchRes.data.list
      : [];
    const searchPlayable = searchList.some(
      (item) => inspectPlayableStreams(item?.vod_play_from, item?.vod_play_url).playable
    );
    if (!searchPlayable) {
      return { ok: false, reason: "search_no_playable_match" };
    }
    searchLatencyMs = searchRes.latencyMs;
  }

  const totalNum = Number(listRes.data?.total || 0);
  const avgLatencyMs = Math.round((listRes.latencyMs + searchLatencyMs) / 2);

  return {
    ok: true,
    api: apiUrl,
    latencyMs: avgLatencyMs,
    listLatencyMs: listRes.latencyMs,
    searchLatencyMs,
    hasM3u8: m3u8Count > 0,
    playableRatio: Number((playableCount / list.length).toFixed(2)),
    totalCatalog: Number.isFinite(totalNum) && totalNum > 0 ? totalNum : 0,
  };
}

async function probeCandidate(candidate, timeoutMs, maxLatencyMs) {
  let lastReason = "unreachable";

  for (const apiUrl of candidate.candidateApis) {
    const result = await probeApiEndpoint(apiUrl, timeoutMs);
    if (result.ok) {
      if (result.latencyMs > maxLatencyMs) {
        return {
          ok: false,
          name: candidate.name,
          reason: `slow_${result.latencyMs}ms`,
        };
      }
      return {
        ok: true,
        name: candidate.name,
        ...result,
      };
    }
    lastReason = result.reason;
  }

  return {
    ok: false,
    name: candidate.name,
    reason: lastReason,
  };
}

async function mapWithConcurrency(items, concurrency, workerFn) {
  const results = new Array(items.length);
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= items.length) break;
        results[idx] = await workerFn(items[idx], idx);
      }
    })
  );

  return results;
}

function makeStableSiteId(apiUrl, fallbackIndex, usedIds) {
  let base = `vod_${fallbackIndex + 1}`;
  try {
    const host = new URL(apiUrl)
      .hostname.toLowerCase()
      .replace(/^www\./, "")
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "");
    if (host) {
      base = `vod_${host.slice(0, 28)}`;
    }
  } catch {}

  let candidate = base;
  let seq = 2;
  while (usedIds.has(candidate)) {
    candidate = `${base}_${seq++}`;
  }
  usedIds.add(candidate);
  return candidate;
}

// 使用与首页相同的中文片单。每类取六部周榜作品，再各取两部中、日、韩热门作品。
async function loadSamples(origin, timeoutMs) {
  const today = new Date().toISOString().slice(0, 10);
  const samples = [];
  for (const type of ["movie", "tv"]) {
    const seen = new Set();
    for (const region of ["", "CN", "JP", "KR"]) {
      const url = new URL("/api/tmdb/browse", origin);
      url.search = new URLSearchParams({ type, region, lang: "zh", page: "1" });
      const res = await fetch(url, {
        headers: { Referer: url.origin + "/" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok || !res.headers.get("content-type")?.includes("application/json")) {
        throw new Error(`无法读取 ${type}/${region || "week"} 片单，请检查 VOD_BROWSE_ORIGIN 和首页接口部署状态`);
      }
      const { results } = await res.json();
      if (!Array.isArray(results)) throw new Error("TMDB 片单格式异常");
      let remaining = region ? 2 : 6;
      for (const item of results) {
        const title = (item.title || item.name || "").trim();
        const date = item.release_date || item.first_air_date;
        if (!title || !item.id || seen.has(item.id) || !date || date > today) continue;
        seen.add(item.id);
        samples.push({
          id: `${type}:${item.id}`, type, title, year: date.slice(0, 4),
          original: item.original_title || item.original_name,
          countries: item.origin_country, language: item.original_language,
          animation: item.genre_ids?.includes(16),
        });
        if (--remaining === 0) break;
      }
    }
    if (seen.size < 3) throw new Error(`${type} 有效样本不足，保留上次 KV 配置`);
  }
  return samples;
}

async function measureCoverage(sites, samples, concurrency, timeoutMs) {
  const { tsImport } = await import("tsx/esm/api");
  const { probeVodSiteForMedia } = await tsImport("../functions/_shared/tvboxService.ts", import.meta.url);
  // 同一站点串行查询，避免在一个站点上同时发起整组搜索。
  await mapWithConcurrency(sites, concurrency, async (site) => {
    site.hits = [];
    site.errors = 0;
    for (const sample of samples) {
      const result = await probeVodSiteForMedia(
        site.api, sample.title, [sample.title, sample.original].filter(Boolean),
        sample.year, sample.type, true, Math.min(timeoutMs, 3200), sample.animation,
        undefined, undefined, sample.countries, sample.language
      );
      if (result === "hit") site.hits.push(sample.id);
      if (result === "error") site.errors++;
    }
  });
}

// 按候选 API 标识累计近期表现，避免服务器编号随排名变化后串用历史。
function updateHistory(candidates, results, previous, sampleCount, maxLatencyMs) {
  const history = {};
  results.forEach((site, index) => {
    const key = createHash("sha256").update(candidates[index].candidateApis[0]).digest("hex");
    const last = previous[key];
    const success = site.ok ? 1 - (site.errors || 0) / (sampleCount || 1) : 0;
    const stability = 0.75 * (last?.stability ?? 0.5) + 0.25 * success;
    const coverage = sampleCount ? (site.hits?.length || 0) / sampleCount : null;
    history[key] = {
      stability: Number(stability.toFixed(4)),
      consecutiveFailures: success ? 0 : (last?.consecutiveFailures || 0) + 1,
      coverage,
      searchLatencyMs: site.searchLatencyMs ?? null,
    };
    if (site.ok && sampleCount) {
      const speed = Math.max(0, 1 - site.searchLatencyMs / maxLatencyMs);
      site.stability = history[key].stability;
      site.score = 50 * coverage + 25 * stability + 15 * speed + 10 * site.playableRatio;
    }
  });
  return history;
}

// 首选源按命中数排序，后续优先补齐缺片，新增覆盖相同则比较综合分。
function selectSites(sites, maxSites) {
  const remaining = [...sites];
  const covered = new Set();
  const selected = [];
  while (remaining.length && selected.length < maxSites) {
    for (const site of remaining) {
      site.added = site.hits.filter(id => !covered.has(id)).length;
    }
    remaining.sort((a, b) =>
      b.added - a.added || b.score - a.score ||
      a.errors - b.errors || a.searchLatencyMs - b.searchLatencyMs ||
      computeRankScore(b) - computeRankScore(a)
    );
    const best = remaining.shift();
    selected.push(best);
    for (const id of best.hits) covered.add(id);
  }
  return selected;
}

function computeRankScore(item) {
  let score = 0;
  if (item.hasM3u8) score += 1000;
  if (item.totalCatalog >= 5000) score += 260;
  else if (item.totalCatalog >= 1000) score += 160;
  else if (item.totalCatalog >= 200) score += 60;
  score += Math.round((item.playableRatio || 0) * 100);
  // 延迟越低得分越高
  score -= Math.round(item.latencyMs * 0.25);
  return score;
}

function maskUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const parts = u.hostname.split(".");
    if (parts.length >= 2) {
      const maskedHead = parts[0].length > 2 ? `${parts[0].slice(0, 2)}***` : "***";
      return `${u.protocol}//${maskedHead}.${parts.slice(1).join(".")}`;
    }
    return `${u.protocol}//***`;
  } catch {
    return "***";
  }
}

function createKvClient() {
  const account = process.env.CF_ACCOUNT_ID?.trim();
  const token = process.env.CF_API_TOKEN?.trim();
  const namespace = process.env.CF_KV_NAMESPACE_ID?.trim();
  if (!account || !token || !namespace) {
    throw new Error("正式同步需要 CF_ACCOUNT_ID、CF_API_TOKEN、CF_KV_NAMESPACE_ID，试跑请使用 --dry-run");
  }
  const active = process.env.VOD_SITES_KV_KEY?.trim() || "vod_sites_json";
  const prefix = active === "vod_sites_json" ? "vod_sites" : active;
  const keys = {
    active,
    backup: prefix + "_backup",
    history: prefix + "_history",
    report: process.env.VOD_SITES_REPORT_KV_KEY?.trim() || "vod_sites_report",
  };
  if (new Set(Object.values(keys)).size !== 4) throw new Error("KV 键名冲突");
  const base = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}` +
    `/storage/kv/namespaces/${encodeURIComponent(namespace)}/values/`;

  async function request(key, method, body) {
    const res = await fetch(base + encodeURIComponent(key), {
      method,
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "text/plain; charset=utf-8" },
      body,
      signal: AbortSignal.timeout(15000),
    });
    if (method === "GET" && res.status === 404) return null;
    if (!res.ok) throw new Error(`KV ${method} ${key} 失败 (HTTP ${res.status})`);
    if (method === "GET") return res.text();
    if (!(await res.json()).success) throw new Error(`KV 写入失败：${key}`);
  }

  async function read(key) {
    const raw = await request(key, "GET");
    return raw === null ? null : JSON.parse(raw);
  }

  async function writeVerified(key, data) {
    const value = JSON.stringify(data);
    await request(key, "PUT", value);
    // KV 跨节点传播存在延迟。只重试读取，避免反复覆盖新值。
    const delays = [0, 2000, 5000, 15000, 40000];
    for (const delay of delays) {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      try {
        if (await request(key, "GET") === value) return;
      } catch (error) {
        if (delay === delays.at(-1)) throw error;
      }
    }
    throw new Error(`KV ${key} 回读与提交值不一致，请检查线上值和备份`);
  }
  return { keys, read, writeVerified };
}

async function writeGithubSummary(summary) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;

  const lines = [
    "## 101Movies VOD 视频源巡检报告",
    "",
    `- **更新时间 (UTC)**：\`${summary.updatedAt}\``,
    ...summary.feedTimestamps.map(feed => `- 上游数据时间 ${feed.timestamp}${feed.stale ? "（超过 12 小时）" : ""}`),
    `- **候选总数**：${summary.totalCandidates}`,
    `- **校验通过**：${summary.passedCount}，**最终启用**：${summary.selectedCount}`,
    `- **KV 推送状态**：${summary.kvPushed ? "✅ 已写入并回读校验" : "未完成发布（试跑或保护条件触发）"}`,
    "",
    summary.sampleCount
      ? `- **TMDB 命中**：快速探测源 ${summary.fastCoverage}/${summary.sampleCount}，全部入选源 ${summary.coverage}/${summary.sampleCount}`
      : "- 未配置片单地址，按健康分排序",
    "",
    "| # | 站点名称 | 综合分 | 稳定性 | 命中 | 新增 | 查询错误 | 延迟 | 片库规模 | M3U8 | FastProbe | Tier |",
    "| - | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :---: | :---: | :---: |",
  ];

  for (const s of summary.selectedDetails) {
    lines.push(
      `| ${s.serverNumber} | ${s.name.replace(/\|/g, "/")} | ${s.score ?? "-"} | ${s.stability ?? "-"} | ${s.hits ?? "-"} | ${s.added ?? "-"} | ${s.errors ?? "-"} | ${s.latencyMs} ms | ${
        s.totalCatalog || "-"
      } | ${s.hasM3u8 ? "✅" : "MP4"} | ${s.fastProbe ? "⚡" : "-"} | ${s.tier} |`
    );
  }

  if (Object.keys(summary.failureReasons).length > 0) {
    lines.push("", "### 淘汰原因统计", "");
    for (const [reason, count] of Object.entries(summary.failureReasons)) {
      lines.push(`- \`${reason}\`: ${count}`);
    }
  }

  await fs.appendFile(summaryPath, `${lines.join("\n")}\n`, "utf8");
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const kv = opts.dryRun ? null : createKvClient();
  const [current, previous] = kv
    ? await Promise.all([kv.read(kv.keys.active), kv.read(kv.keys.history)])
    : [null, null];
  if (current !== null && (!Array.isArray(current) || current.some(site => !site?.api))) {
    throw new Error("线上配置格式异常，停止更新以保护备份");
  }
  const timeoutMs = getEnvInt("PROBE_TIMEOUT_MS", 5000, 1000, 20000);
  const maxLatencyMs = getEnvInt("MAX_LATENCY_MS", 4500, 500, 20000);
  const maxSites = getEnvInt("MAX_SITES", 10, 1, 20);
  const fastProbeCount = getEnvInt("FAST_PROBE_COUNT", 2, 1, 4);
  const minSites = getEnvInt("MIN_SITES", 1, 0, 20);
  const concurrency = getEnvInt("CONCURRENCY", 8, 1, 20);

  const origin = process.env.VOD_BROWSE_ORIGIN?.trim();
  const samples = origin ? await loadSamples(origin, Math.max(timeoutMs, 10000)) : [];
  const { candidates, feedTimestamps } = await loadRawCandidates(opts, timeoutMs);
  if (candidates.length === 0) {
    console.error(
      "未获取到任何候选视频源。请配置 CANDIDATE_FEED_URL、CANDIDATE_VOD_JSON，或提供 .local/candidate-sources.json。"
    );
    process.exit(1);
  }

  console.log(
    `[probe] 开始检测 ${candidates.length} 个候选站点（并发=${concurrency}, 超时=${timeoutMs}ms, 延迟上限=${maxLatencyMs}ms）...`
  );

  const probeResults = await mapWithConcurrency(
    candidates,
    concurrency,
    (candidate) => probeCandidate(candidate, timeoutMs, maxLatencyMs)
  );

  const passedMap = new Map();
  const failureReasons = {};

  for (const r of probeResults) {
    if (r.ok) {
      const apiKey = r.api.toLowerCase();
      const existing = passedMap.get(apiKey);
      if (!existing || r.latencyMs < existing.latencyMs) {
        passedMap.set(apiKey, r);
      }
    } else {
      failureReasons[r.reason] = (failureReasons[r.reason] || 0) + 1;
    }
  }

  const ranked = Array.from(passedMap.values()).sort(
    (a, b) => computeRankScore(b) - computeRankScore(a)
  );
  if (samples.length && ranked.length) {
    console.log(`[coverage] 使用 ${samples.length} 部 TMDB 作品检测 ${ranked.length} 个健康源`);
    await measureCoverage(ranked, samples, concurrency, timeoutMs);
  }
  const history = updateHistory(candidates, probeResults, previous || {}, samples.length, maxLatencyMs);
  const selected = samples.length ? selectSites(ranked, maxSites) : ranked.slice(0, maxSites);
  const coverage = new Set(selected.flatMap(site => site.hits || [])).size;
  const fastCoverage = new Set(selected.slice(0, fastProbeCount).flatMap(site => site.hits || [])).size;

  const usedIds = new Set();
  const vodSites = selected.map((item, idx) => ({
    id: makeStableSiteId(item.api, idx, usedIds),
    name: item.name,
    api: item.api,
    enabled: true,
    tier: idx < 3 ? 3 : idx < 7 ? 2 : 1,
    fastProbe: idx < fastProbeCount,
    serverNumber: idx + 1,
  }));

  const updatedAt = new Date().toISOString();
  const report = {
    updatedAt,
    feedTimestamps,
    sampleCount: samples.length,
    sampleIds: samples.map(sample => sample.id),
    coverage,
    fastCoverage,
    totalCandidates: candidates.length,
    passedCount: ranked.length,
    selectedCount: vodSites.length,
    failureReasons,
    selectedDetails: selected.map((item, idx) => ({
      serverNumber: idx + 1,
      id: vodSites[idx].id,
      name: item.name,
      host: maskUrl(item.api),
      score: item.score === undefined ? undefined : Number(item.score.toFixed(2)),
      stability: item.stability,
      hits: item.hits?.length,
      added: item.added,
      errors: item.errors,
      latencyMs: item.latencyMs,
      totalCatalog: item.totalCatalog,
      hasM3u8: item.hasM3u8,
      playableRatio: item.playableRatio,
      tier: vodSites[idx].tier,
      fastProbe: vodSites[idx].fastProbe,
    })),
  };

  console.log(
    `[probe] 检测完成：候选 ${candidates.length} 个，通过 ${ranked.length} 个，入选 ${vodSites.length} 个。`
  );

  if (samples.length) {
    console.log(`[coverage] 快速探测源 ${fastCoverage}/${samples.length}，全部入选源 ${coverage}/${samples.length}`);
    if (!coverage && !opts.dryRun) {
      await writeGithubSummary({ ...report, kvPushed: false });
      throw new Error("所有来源均未命中样本，保留上次 KV 配置");
    }
  }

  // 网络波动造成大量失败时保留现网；主动调小 MAX_SITES 仍然生效。
  const required = Math.max(1, minSites, Math.ceil(Math.min(current?.length || 0, maxSites) / 2));
  if (vodSites.length < required) {
    console.error(
      `[guard] 可用源数量 (${vodSites.length}) 低于安全阈值 (${required})，已中止更新以保护线上现有配置。`
    );
    await writeGithubSummary({ ...report, kvPushed: false });
    process.exit(1);
  }

  // 可选：写出到本地文件方便本地联调或检查
  const writeLocal =
    Boolean(opts.out) || process.env.WRITE_LOCAL_FILES === "1";
  if (writeLocal) {
    const outPath = path.resolve(
      process.cwd(),
      opts.out || ".local/vod-sources.json"
    );
    const reportPath = path.resolve(
      process.cwd(),
      opts.reportOut || ".local/vod-report.json"
    );
    await fs.mkdir(path.dirname(outPath), { recursive: true });
    await fs.writeFile(outPath, `${JSON.stringify(vodSites, null, 2)}\n`, "utf8");
    await fs.writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    console.log(`[file] 已写入本地文件: ${outPath}`);
  }

  if (kv) {
    const { active, backup, history: historyKey, report: reportKey } = kv.keys;
    // 扫描可能持续数分钟。若期间有人手动更改了线上配置，保留该版本。
    if (JSON.stringify(await kv.read(active)) !== JSON.stringify(current)) {
      throw new Error("巡检期间线上配置已变更，本轮停止发布");
    }
    const changed = JSON.stringify(current) !== JSON.stringify(vodSites);
    if (changed && current?.length) await kv.writeVerified(backup, current);
    if (changed) await kv.writeVerified(active, vodSites);
    console.log(`[kv] 已核验线上配置，共 ${vodSites.length} 个源，配置${changed ? "已更新" : "无变化"}`);
    await kv.writeVerified(historyKey, history);
    await kv.writeVerified(reportKey, report);
  } else {
    console.log("[dry-run] 未读写 Cloudflare KV，按首次巡检评分");
    console.table(report.selectedDetails);
  }

  await writeGithubSummary({ ...report, kvPushed: Boolean(kv) });
}

main().catch((err) => {
  console.error("[fatal]", err?.message || err);
  process.exit(1);
});
