import { browsePage } from "../../_shared/browse";
import { getTmdbKey } from "../../_shared/tmdb";

export const onRequestGet: PagesFunction = ({ request, env }) =>
  browsePage(new URL(request.url).searchParams, getTmdbKey(env));
