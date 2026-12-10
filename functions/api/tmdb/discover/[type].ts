import { rankingsPage } from "../../../_shared/browse";
import { getTmdbKey } from "../../../_shared/tmdb";

export const onRequestGet: PagesFunction = ({ params, request, env }) =>
  rankingsPage(String(params.type), new URL(request.url).searchParams, getTmdbKey(env));
