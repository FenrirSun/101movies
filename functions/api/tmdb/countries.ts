import { countryPage } from "../../_shared/countries";
import { getTmdbKey } from "../../_shared/tmdb";

export const onRequestGet: PagesFunction = ({ request, env }) =>
  countryPage(new URL(request.url).searchParams, getTmdbKey(env));
