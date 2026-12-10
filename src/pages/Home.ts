import { focusBrowse } from "../browseRemote";
import { api } from "../api";
import { createMediaCard } from "../components/MediaCard";
import { getLang, getLocalizedCategories, t } from "../i18n";
import { icons } from "../icons";
import { HOME_PAGE_SIZE, TMDB_PAGE_SIZE, MediaItem, TmdbResponse, normalizeCategoryId } from "../types";
import {
  GRID_COLS_CLASS,
  applyIndicatorPosition,
  attachGridEdgePagination,
  attachHorizontalSwipe,
  cn,
  createPillTrack,
  observeResponsiveGrid,
  renderSkeletonCards,
  safeSessionGet,
} from "../utils";

export interface ViewCleanup {
  destroy: () => void;
}

const CATEGORY_PILL_WIDTH_DESKTOP = 84;
const CATEGORY_PILL_WIDTH_MOBILE = 72;

export function mount(container: HTMLElement): ViewCleanup {
  return mountBrowse(container, "home");
}

export function mountBrowse(container: HTMLElement, mode: "home" | "rankings"): ViewCleanup {
  const rankings = mode === "rankings";
  const pageSize = rankings ? TMDB_PAGE_SIZE : HOME_PAGE_SIZE;
  const currentYear = new Date().getFullYear();
  const savedYear = Number(safeSessionGet("rankings_year"));
  let rankingYear = Number.isInteger(savedYear) && savedYear >= 1970 && savedYear <= currentYear ? savedYear : currentYear;
  const typeKey = rankings ? "rankings_media_type" : "trending_media_type";
  const ac = new AbortController();
  const { signal } = ac;

  const mediaTypes: { id: "movie" | "tv"; label: string }[] = [
    { id: "movie", label: t("type.movies") },
    { id: "tv", label: t("type.shows") },
  ];

  let mediaType: "movie" | "tv" =
    safeSessionGet(typeKey) === "tv" ? "tv" : "movie";
  let movieCategory =
    normalizeCategoryId(safeSessionGet("home_movie_category")) || "all";
  let tvCategory =
    normalizeCategoryId(safeSessionGet("home_tv_category")) || "all";

  const regionShortcut = getLang() === "zh" ? "CN" : "HK|TW";
  let region = safeSessionGet("home_region") ||
    ((mediaType === "movie" ? movieCategory : tvCategory) === "hk" ? regionShortcut : "");
  if (movieCategory === "hk") movieCategory = "all";
  if (tvCategory === "hk") tvCategory = "all";
  let items: MediaItem[] = [];
  let loading = false;
  let hasError = false;
  let totalPages = 0;
  const pageKey = () => rankings ? "rankings_page_" + mediaType + "_" + rankingYear : "home_browse_page";
  let page = Math.max(1, Math.min(500, Number(safeSessionGet(pageKey())) || 1));
  let pending: AbortController | undefined;
  function remember(key: string, value: string) {
    try { sessionStorage.setItem(key, value); } catch {}
  }

  let gridState = observeResponsiveGrid(
    true,
    (next) => {
      gridState = next;
      updateControlWidths();
      if (!rankings) renderGrid();
    },
    signal
  );

  // Build static shell
  const root = document.createElement("div");
  root.className = "browse-page";

  const topBar = document.createElement("div");
  topBar.className = rankings ? "top-bar top-bar--rankings" : "top-bar";

  // Left: Movies / Shows toggle
  const mediaToggle = document.createElement("div");
  mediaToggle.className = "capsule-group top-bar-left";
  mediaToggle.setAttribute("role", "tablist");
  mediaToggle.setAttribute("aria-label", t("type.aria"));

  const mediaIndicator = document.createElement("div");
  mediaIndicator.className = "capsule-indicator";
  mediaIndicator.setAttribute("aria-hidden", "true");
  mediaToggle.appendChild(mediaIndicator);

  const mediaBtns = new Map<"movie" | "tv", HTMLButtonElement>();
  mediaTypes.forEach((ty) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "capsule-btn";
    btn.setAttribute("role", "tab");
    btn.tabIndex = 0;
    btn.innerHTML = `<span class="capsule-btn-label">${ty.label}</span>`;
    btn.addEventListener(
      "click",
      () => {
        if (mediaType === ty.id) return;
        mediaType = ty.id;
        remember(typeKey, mediaType);
        updateMediaToggle();
        if (!rankings) filterTrack.setActive(mediaType === "movie" ? movieCategory : tvCategory, true);
        void loadPage(1);
      },
      { signal }
    );
    mediaBtns.set(ty.id, btn);
    mediaToggle.appendChild(btn);
  });

  // The same scrollable track holds either categories or individual ranking years.
  const centerWrap = document.createElement("div");
  centerWrap.className = "top-bar-center";

  const filterTrack = createPillTrack({
    items: rankings
      ? Array.from({ length: currentYear - 1970 + 1 }, (_, i) => {
          const value = String(currentYear - i);
          return { id: value, label: value };
        })
      : getLocalizedCategories(),
    activeId: rankings ? String(rankingYear) : mediaType === "movie" ? movieCategory : tvCategory,
    tabularNums: rankings,
    fitWholePills: rankings,
    pillWidth: gridState.isMobileView
      ? CATEGORY_PILL_WIDTH_MOBILE
      : CATEGORY_PILL_WIDTH_DESKTOP,
    trackClass: "pill-track--category",
    leftAriaLabel: t(rankings ? "common.scrollYearsNew" : "common.scrollCatsLeft"),
    rightAriaLabel: t(rankings ? "common.scrollYearsOld" : "common.scrollCatsRight"),
    onSelect: (id) => {
      if (rankings) {
        if (rankingYear === Number(id) && !hasError) return;
        rankingYear = Number(id);
        remember("rankings_year", id);
        filterTrack.setActive(id, true);
        void loadPage(1);
        return;
      }
      const shortcut = id === "hk";
      if (shortcut) id = "all";
      if (mediaType === "movie") movieCategory = id;
      else tvCategory = id;
      remember(`home_${mediaType}_category`, id);
      if (shortcut) {
        region = regionShortcut;
        regionTrack.setActive(region, true);
        remember("home_region", region);
      }
      filterTrack.setActive(id, true);
      void loadPage(1);
    },
    signal,
  });
  centerWrap.appendChild(filterTrack.root);

  // Right: Pagination Arrows
  const rightWrap = document.createElement("div");
  rightWrap.className = "top-bar-right browse-pagination";

  const prevBtn = document.createElement("button");
  prevBtn.type = "button";
  prevBtn.className = "page-nav-btn";
  prevBtn.setAttribute("aria-label", t("common.prevPage"));
  prevBtn.innerHTML = icons.chevronLeft("page-nav-icon");

  const nextBtn = document.createElement("button");
  nextBtn.type = "button";
  nextBtn.className = "page-nav-btn";
  nextBtn.setAttribute("aria-label", t("common.nextPage"));
  nextBtn.innerHTML = icons.chevronRight("page-nav-icon");

  const pageLabel = document.createElement("span");
  pageLabel.className = "browse-page-number tabular-nums";
  pageLabel.setAttribute("aria-live", "polite");
  rightWrap.append(prevBtn, pageLabel, nextBtn);
  topBar.append(mediaToggle, centerWrap, rightWrap);

  // Stage & Grid
  const stage = document.createElement("div");
  stage.className = "browse-stage";

  const grid = document.createElement("div");
  stage.appendChild(grid);

  // The navigation lives above main-stage, so scroll their common parent.
  const scroller = container.closest<HTMLElement>(".app-shell")!;
  scroller.classList.add("home-scroll");
  if (rankings) stage.classList.add("ranking-stage");
  root.append(topBar);
  let regionTrack: ReturnType<typeof createPillTrack>;
  let yearRange = safeSessionGet("home_year") || "";
  if (!rankings) {
    const zh = getLang() === "zh";
    const regions = [
      ["", "全部", "All"], ["CN", "大陆", "Mainland China"], ["HK|TW", "港台", "HK / TW"],
      ["US", "美国", "United States"], ["JP", "日本", "Japan"],
      ["KR", "韩国", "South Korea"], ["GB", "英国", "United Kingdom"], ["FR", "法国", "France"],
      ["DE", "德国", "Germany"], ["IN", "印度", "India"], ["TH", "泰国", "Thailand"],
      ["CA", "加拿大", "Canada"], ["AU", "澳大利亚", "Australia"], ["IT", "意大利", "Italy"],
      ["ES", "西班牙", "Spain"],
    ];
    const years = [{ id: "", label: zh ? "全部" : "All" }];
    for (let year = currentYear; year >= 2016; year--) {
      years.push({ id: String(year), label: String(year) });
    }
    for (let end = 2015; end >= 1900; end -= 5) {
      const range = (end - 4) + "-" + end;
      years.push({ id: range, label: range });
      if (Number(yearRange) >= end - 4 && Number(yearRange) <= end) {
        yearRange = range;
        page = 1;
        remember("home_year", range);
      }
    }
    if (!years.some(item => item.id === yearRange)) yearRange = "";
    if (region === "HK" || region === "TW" || region === "CN|HK|TW") {
      region = region === "CN|HK|TW" ? "CN" : "HK|TW";
      page = 1;
      remember("home_region", region);
    }
    if (!regions.some(([id]) => id === region)) region = "";
    const filters = document.createElement("div");
    filters.className = "home-filters";
    function addFilter(kind: "region" | "year", label: string, items: { id: string; label: string }[]) {
      const isYear = kind === "year";
      const group = document.createElement("div");
      group.className = "filter-group filter-" + kind;
      group.setAttribute("role", "group");
      group.setAttribute("aria-label", label);
      const name = document.createElement("span");
      name.textContent = label;
      const track = createPillTrack({
        items,
        activeId: isYear ? yearRange : region,
        pillWidth: isYear ? 88 : zh ? 80 : 122,
        fitWholePills: true,
        minPillWidth: isYear ? 74 : zh ? 72 : 106,
        trackClass: "filter-track",
        tabularNums: isYear,
        leftAriaLabel: isYear ? t("common.scrollYearsNew") : zh ? "向左滚动地区" : "Scroll regions left",
        rightAriaLabel: isYear ? t("common.scrollYearsOld") : zh ? "向右滚动地区" : "Scroll regions right",
        signal,
        onSelect(id) {
          if (id === (isYear ? yearRange : region) && !hasError) return;
          if (isYear) yearRange = id;
          else region = id;
          remember("home_" + kind, id);
          track.setActive(id, true);
          void loadPage(1);
        },
      });
      group.append(name, track.root);
      filters.appendChild(group);
      return track;
    }
    regionTrack = addFilter("region", zh ? "地区" : "Region",
      regions.map(([id, cn, en]) => ({ id, label: zh ? cn : en })));
    addFilter("year", zh ? "年份" : "Year", years);
    root.append(filters);
  }
  root.append(stage);
  container.replaceChildren(root);

  let gridRenderAbort: AbortController | null = null;

  const updateMediaToggle = (animate = true) => {
    const tabW = gridState.isMobileView ? 72 : 88;
    const idx = mediaType === "tv" ? 1 : 0;
    applyIndicatorPosition(
      mediaIndicator,
      `translate3d(${idx * (tabW + 4)}px, 0, 0)`,
      animate,
      tabW
    );
    mediaTypes.forEach((ty) => {
      const btn = mediaBtns.get(ty.id);
      if (!btn) return;
      const active = ty.id === mediaType;
      btn.style.width = `${tabW}px`;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-selected", String(active));
    });
  };

  const updateControlWidths = () => {
    updateMediaToggle(false);
    filterTrack.setPillWidth(
      gridState.isMobileView
        ? CATEGORY_PILL_WIDTH_MOBILE
        : CATEGORY_PILL_WIDTH_DESKTOP,
      false
    );
  };

  const goPrev = () => { if (!loading && page > 1) void loadPage(page - 1); };
  const goNext = () => { if (!loading && page < totalPages) void loadPage(page + 1); };

  prevBtn.addEventListener("click", goPrev, { signal });
  nextBtn.addEventListener("click", goNext, { signal });
  attachHorizontalSwipe(stage, goNext, goPrev, signal);
  attachGridEdgePagination(
    root,
    stage,
    () => page,
    () => loading,
    goNext,
    goPrev,
    signal
  );

  function renderGrid() {
    if (signal.aborted) return;
    if (gridRenderAbort) {
      gridRenderAbort.abort();
      gridRenderAbort = null;
    }

    prevBtn.disabled = loading || page <= 1;
    nextBtn.disabled = loading || page >= totalPages;
    pageLabel.textContent = totalPages ? [page, totalPages].join(" / ") : String(page);
    const columns = !rankings && gridState.colsPerRow >= 4 ? 6 : gridState.colsPerRow;
    grid.className = rankings ? "media-grid ranking-list" : cn("media-grid", "home-grid", GRID_COLS_CLASS[columns]);
    grid.dataset.columns = String(rankings ? 1 : columns);
    grid.setAttribute("aria-busy", String(loading));
    if (loading) {
      renderSkeletonCards(grid, pageSize);
      return;
    }

    if (items.length === 0) {
      const emptyWrap = document.createElement("div");
      emptyWrap.className = "empty-state";
      emptyWrap.style.gridColumn = "1 / -1";
      const title = hasError
        ? t(rankings ? "rankings.errorTitle" : "home.errorTitle", { year: rankingYear })
        : t(rankings ? "rankings.emptyTitle" : "home.emptyTitle", { year: rankingYear });
      const desc = hasError
        ? t(rankings ? "rankings.errorDesc" : "home.errorDesc")
        : t(rankings ? "rankings.emptyDesc" : "home.emptyDesc");
      emptyWrap.innerHTML = '<p class="empty-state-title">' + title + '</p><p class="empty-state-desc">' + desc + '</p>';
      if (hasError) {
        const retry = document.createElement("button");
        retry.textContent = getLang() === "zh" ? "重试" : "Retry";
        retry.onclick = () => void loadPage(page);
        emptyWrap.append(retry);
      }
      grid.replaceChildren(emptyWrap);
      return;
    }

    gridRenderAbort = new AbortController();
    const frag = document.createDocumentFragment();
    items.forEach((item, index) => {
      frag.appendChild(
        createMediaCard({
          item,
          rank: (page - 1) * pageSize + index + 1,
          rankingRow: rankings,
          colsPerRow: columns,
          isPriority: index < (rankings ? 3 : columns),
          signal: gridRenderAbort!.signal,
        })
      );
    });
    grid.replaceChildren(frag);
  }

  async function loadPage(next: number) {
    pending?.abort();
    const request = new AbortController();
    pending = request;
    page = next;
    if (next === 1) totalPages = 0;
    remember(pageKey(), String(page));
    loading = true;
    hasError = false;
    const moveFocus = grid.contains(document.activeElement) || rightWrap.contains(document.activeElement);
    const { browseFocus, browseTop, ...state } = window.history.state || {};
    if (browseFocus) window.history.replaceState(state, "");
    scroller.scrollTop = 0;
    renderGrid();
    try {
      let data: TmdbResponse<MediaItem>;
      if (rankings) {
        data = await api.getRankings(mediaType, rankingYear, next, request.signal);
      } else {
        const params = new URLSearchParams({ type: mediaType, region, lang: getLang(),
          genre: mediaType === "movie" ? movieCategory : tvCategory, page: String(next) });
        if (yearRange) params.set("year", yearRange);
        const res = await fetch("/api/tmdb/browse?" + params, { signal: request.signal });
        if (!res.ok) throw new Error("Browse request failed");
        data = await res.json();
      }
      if (request.signal.aborted) return;
      if (!Array.isArray(data.results) || !Number.isInteger(data.total_pages)) throw new Error("Invalid browse response");
      if (next > 1 && next > data.total_pages) {
        void loadPage(Math.max(1, data.total_pages));
        return;
      }
      items = data.results;
      totalPages = data.total_pages;
    } catch {
      if (request.signal.aborted) return;
      items = [];
      totalPages = 0;
      hasError = true;
    } finally {
      if (!request.signal.aborted) {
        loading = false;
        renderGrid();
        if ((moveFocus || browseFocus) && document.activeElement === document.body) {
          const cards = Array.from(grid.querySelectorAll<HTMLElement>("a.media-card, .empty-state button"));
          const previous = cards.find(el => el.getAttribute("href") === browseFocus);
          if (previous) scroller.scrollTop = browseTop || 0;
          focusBrowse(previous || cards[0] || mediaBtns.get(mediaType));
        }
      }
    }
  }

  updateControlWidths();
  void loadPage(page);
  return {
    destroy() {
      scroller.scrollTop = 0;
      scroller.classList.remove("home-scroll");
      ac.abort();
      pending?.abort();
      gridRenderAbort?.abort();
      container.replaceChildren();
    },
  };
}
