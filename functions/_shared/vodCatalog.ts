import { getPublicSourceId, type RawSiteBatch, type CatalogResolveHooks } from "../../src/server/tvboxService.js";
import type { VodSite } from "../../src/types.js";

export interface CatalogPreparedStatementLike {
  bind(...values: unknown[]): CatalogPreparedStatementLike;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results?: T[] }>;
  run(): Promise<{ success?: boolean }>;
}

export interface CatalogDbLike {
  prepare(query: string): CatalogPreparedStatementLike;
}

const FRESH_MS = 24 * 3600_000;

// One indexed row per TMDB title. Avoid storing media URLs, API credentials or user data.
export function createCatalogHooks(db: CatalogDbLike, type: "movie" | "tv", id: string): CatalogResolveHooks {
  let previous = "";
  let canWrite = true;
  return {
    async lookup(sites) {
      try {
        const row = await db.prepare(
          "SELECT ids_json, updated_at FROM vod_catalog WHERE media_type = ? AND tmdb_id = ?"
        ).bind(type, id).first<{ ids_json: string; updated_at: number }>();
        if (!row || row.updated_at < Date.now() - FRESH_MS) return { batches: [], attempts: 0 };
        previous = row.ids_json;
        const map = JSON.parse(previous);
        const targets = sites.flatMap(site => {
          const ids = map?.[getPublicSourceId(site)];
          if (!Array.isArray(ids)) return [];
          const valid = ids.filter(x => typeof x === "string" && /^\d{1,18}$/.test(x)).slice(0, 40);
          return valid.length ? [{ site, ids: valid }] : [];
        });
        // Only use the shortcut when it can avoid a round of keyword queries.
        if (targets.length < 3) return { batches: [], attempts: 0 };
        const batches = await Promise.all(targets.slice(0, 6).map(t => fetchByIds(t.site, t.ids)));
        return { batches: batches.filter((b): b is RawSiteBatch => b !== null), attempts: batches.length };
      } catch (err) {
        canWrite = err instanceof SyntaxError;
        console.warn("VOD index unavailable; using live lookup");
        return { batches: [], attempts: 0 };
      }
    },
    async save(idsBySite) {
      if (!canWrite || !idsBySite.size) return;
      const value = JSON.stringify(Object.fromEntries([...idsBySite].sort(([a], [b]) => a.localeCompare(b))));
      if (value === previous) return;
      try {
        await db.prepare(
          `INSERT INTO vod_catalog (media_type, tmdb_id, ids_json, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT(media_type, tmdb_id) DO UPDATE SET ids_json=excluded.ids_json, updated_at=excluded.updated_at`
        ).bind(type, id, value, Date.now()).run();
      } catch {
        console.warn("Could not update VOD index");
      }
    },
  };
}

async function fetchByIds(site: VodSite, ids: string[]): Promise<RawSiteBatch | null> {
  const start = Date.now();
  try {
    const url = new URL(site.api);
    url.searchParams.set("ac", "detail");
    url.searchParams.set("ids", ids.join(","));
    const res = await fetch(url, {
      headers: { "User-Agent": "okhttp/4.12.0", Accept: "application/json" },
      signal: AbortSignal.timeout(1800),
    });
    if (!res.ok) return null;
    const data = await res.json() as { list?: any[] };
    const list = Array.isArray(data.list) ? data.list.filter(it => ids.includes(String(it?.vod_id))) : [];
    return list.length ? { site, list, keyword: "", latencyMs: Date.now() - start } : null;
  } catch { return null; }
}
