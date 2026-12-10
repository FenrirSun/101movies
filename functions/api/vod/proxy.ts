import { buildForbiddenResponse } from "../../_shared/apiGuard";
import { handleVodProxyRequest } from "../../_shared/vodProxy";
import { getVodProxySigningSecret, verifyVodProxySignature } from "../../_shared/vodProxySign";

export const onRequestGet: PagesFunction = async (context) => {
  const url = new URL(context.request.url);
  const signingSecret = getVodProxySigningSecret(context.env);
  if (!signingSecret || !await verifyVodProxySignature(url, signingSecret, true)) {
    return buildForbiddenResponse(url, "invalid-signature");
  }
  return handleVodProxyRequest({
    targetUrl: url.searchParams.get("url") || "",
    reqOrigin: url.origin,
    timeoutMs: 12000,
    mode: "manifest",
    manifestOnlyEnforced: true,
    signingSecret,
  });
};
