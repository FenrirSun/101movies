import { isLocalDevHost } from "../../_shared/apiGuard";
import {
  getSyncErrorStatus,
  handleGetSyncState,
  readSyncCredential,
  handleUpdateSyncState,
  readSyncJsonBody,
  type SyncEnv,
} from "../../_shared/syncService";

export const onRequestGet: PagesFunction<SyncEnv> = async (context) => {
  try {
    const url = new URL(context.request.url);
    const groupId = readSyncCredential(context.request.headers.get("Authorization"));
    if (!groupId) return Response.json({ ok: false }, { status: 401, headers: { "Cache-Control": "no-store" } });
    const since = url.searchParams.get("since");
    const syncEnv: SyncEnv = {
      ...context.env,
      allowMemoryFallback: isLocalDevHost(url),
    };
    const result = await handleGetSyncState(syncEnv, groupId, since);
    return Response.json(result.body, {
      status: result.status,
      headers: { "Cache-Control": "no-store" },
    });
  } catch (err: any) {
    console.error("Failed to fetch sync state:", err);
    const status = getSyncErrorStatus(err);
    return Response.json(
      {
        ok: false,
        error: "Failed to load sync state",
        ...(status === 503 || status === 429 ? { syncUnavailable: true } : {}),
      },
      { status, headers: { "Cache-Control": "no-store" } }
    );
  }
};

export const onRequestPost: PagesFunction<SyncEnv> = async (context) => {
  try {
    const url = new URL(context.request.url);
    const groupId = readSyncCredential(context.request.headers.get("Authorization"));
    if (!groupId) return Response.json({ ok: false }, { status: 401, headers: { "Cache-Control": "no-store" } });
    const parsedBody = await readSyncJsonBody(context.request);
    if (parsedBody.ok === false) {
      return Response.json(
        { ok: false, error: parsedBody.error },
        { status: parsedBody.status, headers: { "Cache-Control": "no-store" } }
      );
    }
    const body = parsedBody.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return Response.json({ ok: false, error: "Invalid payload" }, { status: 400 });
    }
    const syncEnv: SyncEnv = {
      ...context.env,
      allowMemoryFallback: isLocalDevHost(url),
    };
    const result = await handleUpdateSyncState(syncEnv, { ...body, groupId });
    return Response.json(result.body, {
      status: result.status,
      headers: { "Cache-Control": "no-store" },
    });
  } catch (err: any) {
    console.error("Failed to update sync state:", err);
    const status = getSyncErrorStatus(err);
    return Response.json(
      {
        ok: false,
        error: "Failed to update sync state",
        ...(status === 503 || status === 429 ? { syncUnavailable: true } : {}),
      },
      { status, headers: { "Cache-Control": "no-store" } }
    );
  }
};
