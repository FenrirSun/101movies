import { api, shouldSaveData } from "../api";
import { isZh, listGenreNames, t } from "../i18n";
import { icons } from "../icons";
import type { MediaItem } from "../types";
import { cn, escapeHtml, resolveMediaItemType } from "../utils";
import { showCardCountry } from "./CardCountry";
import { preloadHlsLibrary } from "./HlsPlayer";

export interface MediaCardOptions {
  item: MediaItem;
  rank: number;
  rankingRow?: boolean;
  className?: string;
  onRemove?: (e: MouseEvent) => void;
  removeLabel?: string;
  colsPerRow?: number;
  isPriority?: boolean;
  showMediaType?: boolean;
  preferZhTitle?: boolean;
  signal: AbortSignal;
}

function buildPosterSizes(cols: number): string {
  const c = Math.max(2, Math.round(cols));
  return `(min-width: 768px) calc((100vw - ${64 + (c - 1) * 28}px) / ${c}), (min-width: 640px) calc((100vw - ${48 + (c - 1) * 20}px) / ${c}), calc((100vw - ${32 + (c - 1) * 12}px) / ${c})`;
}

export function createMediaCard(options: MediaCardOptions): HTMLAnchorElement {
  const {
    item,
    rank,
    rankingRow = false,
    className,
    onRemove,
    removeLabel = t("history.removeLabel"),
    colsPerRow = 6,
    isPriority = false,
    showMediaType = false,
    preferZhTitle = false,
    signal,
  } = options;
  const type = resolveMediaItemType(item);
  const title =
    isZh() || preferZhTitle
      ? item.zh_title || item.title || item.name || t("common.untitled")
      : item.is_chinese_origin && item.zh_title
      ? item.zh_title
      : item.title || item.name || t("common.untitled");
  const releaseYear = (item.release_date || item.first_air_date)?.substring(0, 4);
  const typeLabel =
    type === "tv" ? t("type.showSingular") : t("type.movieSingular");
  const yearOrType = showMediaType && releaseYear
    ? `${releaseYear} · ${typeLabel}`
    : releaseYear || typeLabel;

  const card = document.createElement("a");
  card.href = `/player/${type}/${item.id}`;
  card.tabIndex = 0;
  card.className = cn("media-card", rankingRow && "ranking-row", className);
  card.dataset.mediaType = type;
  card.dataset.mediaId = String(item.id);

  const posterBox = document.createElement("div");
  posterBox.className = "media-card-poster";

  const renderFallback = () => {
    const fb = document.createElement("div");
    fb.className = "media-card-fallback";
    fb.innerHTML = `
      ${type === "tv" ? icons.tv("media-card-fallback-icon") : icons.film("media-card-fallback-icon")}
      <span class="media-card-fallback-title">${escapeHtml(title)}</span>
    `;
    posterBox.insertBefore(fb, posterBox.firstChild);
  };

  if (item.poster_path) {
    posterBox.classList.add("is-loading");
    const img = document.createElement("img");
    img.alt = rankingRow ? "" : title;
    img.decoding = "async";
    img.referrerPolicy = "no-referrer";
    img.className = "media-card-img";
    if (!isPriority) img.loading = "lazy";
    if (isPriority) {
      img.setAttribute("fetchpriority", "high");
    }
    if (rankingRow) {
      img.sizes = "(min-width: 1280px) 96px, (min-width: 640px) 80px, 68px";
      const base = "https://image.tmdb.org/t/p/";
      img.srcset = base + "w92" + item.poster_path + " 92w, " + base + "w185" + item.poster_path + " 185w, " + base + "w342" + item.poster_path + " 342w";
      img.src = base + "w185" + item.poster_path;
    } else {
      img.sizes = buildPosterSizes(colsPerRow);
      img.srcset = `https://image.tmdb.org/t/p/w342${item.poster_path} 342w, https://image.tmdb.org/t/p/w500${item.poster_path} 500w`;
      img.src = `https://image.tmdb.org/t/p/w500${item.poster_path}`;
    }
    let retriedW342 = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const clearRetryTimer = () => {
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    };
    img.addEventListener(
      "load",
      () => {
        clearRetryTimer();
        posterBox.classList.remove("is-loading");
      },
      { signal, once: true }
    );
    img.addEventListener(
      "error",
      () => {
        if (!retriedW342) {
          retriedW342 = true;
          clearRetryTimer();
          retryTimer = setTimeout(() => {
            retryTimer = null;
            if (signal.aborted || !img.isConnected) return;
            img.removeAttribute("srcset");
            img.src = `https://image.tmdb.org/t/p/w342${item.poster_path}`;
          }, 400);
          return;
        }
        clearRetryTimer();
        posterBox.classList.remove("is-loading");
        img.remove();
        renderFallback();
      },
      { signal }
    );
    signal.addEventListener("abort", clearRetryTimer, { once: true });
    if (img.complete && img.naturalWidth > 0) {
      posterBox.classList.remove("is-loading");
    }
    posterBox.appendChild(img);
  } else {
    renderFallback();
  }

  const rankBadge = document.createElement("div");
  rankBadge.className = rankingRow ? "ranking-number tabular-nums" : "media-card-badge media-card-rank tabular-nums";
  rankBadge.textContent = String(rank);
  if (rankingRow) {
    if (rank <= 3) rankBadge.classList.add("is-leading");
    card.appendChild(rankBadge);
  } else {
    const grad = document.createElement("div");
    grad.className = "media-card-gradient";
    posterBox.append(grad, rankBadge);
  }

  if (onRemove) {
    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.tabIndex = -1;
    removeBtn.className = "media-card-remove";
    removeBtn.setAttribute("aria-label", `${removeLabel}: ${title}`);
    removeBtn.title = removeLabel;
    removeBtn.innerHTML = icons.x("media-card-remove-icon", 14, 2.25);
    removeBtn.addEventListener(
      "click",
      (e: MouseEvent) => {
        e.preventDefault();
        e.stopPropagation();
        onRemove(e);
      },
      { signal }
    );
    posterBox.appendChild(removeBtn);
  }

  const ratingBadge = document.createElement("div");
  ratingBadge.className = "media-card-badge media-card-rating tabular-nums";
  const rating = Number.isFinite(item.vote_average) && item.vote_average > 0 ? item.vote_average.toFixed(1) : "—";
  ratingBadge.innerHTML = icons.star("media-card-star") + "<span>" + rating + "</span>";
  if (!rankingRow) posterBox.appendChild(ratingBadge);

  const meta = document.createElement("div");
  meta.className = "media-card-meta";
  meta.innerHTML = `
    <h3 class="media-card-title">${escapeHtml(title)}</h3>
    <p class="media-card-year"><span>${escapeHtml(yearOrType)}</span><span class="media-card-country"></span></p>
  `;

  showCardCountry(meta.querySelector<HTMLElement>(".media-card-country")!, item, type, signal);
  card.append(posterBox, meta);
  if (rankingRow) {
    const date = item.release_date || item.first_air_date;
    const original = (item.original_title || item.original_name || "").trim();
    const info = meta.querySelector<HTMLElement>(".media-card-year")!;
    info.firstElementChild!.textContent = date || yearOrType;
    const genres = listGenreNames(item.genre_ids).slice(0, 3);
    if (genres.length) {
      const genre = document.createElement("span");
      genre.className = "ranking-genres";
      genre.textContent = genres.join(" / ");
      info.appendChild(genre);
    }
    if (original && original.toLowerCase() !== title.toLowerCase()) {
      const subtitle = document.createElement("span");
      subtitle.className = "ranking-original";
      subtitle.textContent = original;
      meta.querySelector("h3")!.appendChild(subtitle);
    }
    if (item.overview?.trim()) {
      const synopsis = document.createElement("p");
      synopsis.className = "ranking-overview";
      synopsis.textContent = item.overview.trim();
      meta.appendChild(synopsis);
    }
    const score = document.createElement("div");
    score.className = "ranking-score";
    score.appendChild(ratingBadge);
    if (item.vote_count && item.vote_count > 0) {
      const votes = document.createElement("span");
      votes.className = "ranking-votes";
      votes.textContent = item.vote_count.toLocaleString(isZh() ? "zh-CN" : "en-US") + (isZh() ? " 人评分" : " votes");
      score.appendChild(votes);
    }
    card.appendChild(score);
  }

  // 280ms debounced hover/focus preloads lightweight details; pointerdown kicks off heavy VOD resolution
  let intentTimer: ReturnType<typeof setTimeout> | null = null;

  const schedulePrefetch = () => {
    if (signal?.aborted || shouldSaveData()) return;
    if (intentTimer !== null) clearTimeout(intentTimer);
    intentTimer = setTimeout(() => {
      intentTimer = null;
      if (signal?.aborted || !card.isConnected) return;
      api.prefetchMediaDetails(type, String(item.id));
    }, 280);
  };

  const cancelPrefetch = () => {
    if (intentTimer !== null) {
      clearTimeout(intentTimer);
      intentTimer = null;
    }
  };

  card.addEventListener("mouseenter", schedulePrefetch, { signal });
  card.addEventListener("focus", schedulePrefetch, { signal });
  card.addEventListener(
    "pointerdown",
    (e: PointerEvent) => {
      if (e.pointerType === "touch" || e.button !== 0 || shouldSaveData()) return;
      if ((e.target as HTMLElement | null)?.closest?.(".media-card-remove")) {
        return;
      }
      cancelPrefetch();
      api.prefetchMediaIntent(type, String(item.id));
      void preloadHlsLibrary();
    },
    { signal }
  );
  card.addEventListener("mouseleave", cancelPrefetch, { signal });
  card.addEventListener("blur", cancelPrefetch, { signal });
  signal.addEventListener("abort", cancelPrefetch, { once: true });

  return card;
}
