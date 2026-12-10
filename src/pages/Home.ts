import {
  createDomainMoveCard,
  openDomainMoveModal,
  shouldShowDomainMoveCard,
  type DomainMoveModalController,
} from "../components/DomainMoveCard";
import { createMediaCard } from "../components/MediaCard";
import { openSyncModal, type SyncModalController } from "../components/SyncModal";
import { getLang, getLocalizedCategories, t } from "../i18n";
import { icons } from "../icons";
import { MediaItem, normalizeCategoryId } from "../types";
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
  const ac = new AbortController();
  const { signal } = ac;

  const mediaTypes: { id: "movie" | "tv"; label: string }[] = [
    { id: "movie", label: t("type.movies") },
    { id: "tv", label: t("type.shows") },
  ];

  let mediaType: "movie" | "tv" =
    safeSessionGet("trending_media_type") === "tv" ? "tv" : "movie";
  let movieCategory =
    normalizeCategoryId(safeSessionGet("home_movie_category")) || "all";
  let tvCategory =
    normalizeCategoryId(safeSessionGet("home_tv_category")) || "all";

  let region = safeSessionGet("home_region") ||
    ((mediaType === "movie" ? movieCategory : tvCategory) === "hk" ? "HK" : "");
  if (movieCategory === "hk") movieCategory = "all";
  if (tvCategory === "hk") tvCategory = "all";
  let items: MediaItem[] = [];
  let loading = false;
  let hasError = false;
  let totalPages = 0;
  let page = Math.max(1, Math.min(500, Number(safeSessionGet("home_browse_page")) || 1));
  let pending: AbortController | undefined;
  function remember(key: string, value: string) {
    try { sessionStorage.setItem(key, value); } catch {}
  }

  let gridState = observeResponsiveGrid(
    true,
    (next) => {
      gridState = next;
      updateControlWidths();
      renderGrid();
    },
    signal
  );

  // Build static shell
  const root = document.createElement("div");
  root.className = "browse-page";

  const topBar = document.createElement("div");
  topBar.className = "top-bar";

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
        try {
          sessionStorage.setItem("trending_media_type", mediaType);
        } catch {}
        categoryTrack.setActive(mediaType === "movie" ? movieCategory : tvCategory, true);
        void loadPage(1);
      },
      { signal }
    );
    mediaBtns.set(ty.id, btn);
    mediaToggle.appendChild(btn);
  });

  // Center: Category Switcher
  const centerWrap = document.createElement("div");
  centerWrap.className = "top-bar-center";

  const categoryTrack = createPillTrack({
    items: getLocalizedCategories(),
    activeId: mediaType === "movie" ? movieCategory : tvCategory,
    pillWidth: gridState.isMobileView
      ? CATEGORY_PILL_WIDTH_MOBILE
      : CATEGORY_PILL_WIDTH_DESKTOP,
    trackClass: "pill-track--category",
    leftAriaLabel: t("common.scrollCatsLeft"),
    rightAriaLabel: t("common.scrollCatsRight"),
    onSelect: (id) => {
      const shortcut = id === "hk";
      if (shortcut) id = "all";
      if (mediaType === "movie") movieCategory = id;
      else tvCategory = id;
      remember(`home_${mediaType}_category`, id);
      if (shortcut) {
        region = "HK";
        regionSelect.value = region;
        remember("home_region", region);
      }
      categoryTrack.setActive(id, true);
      void loadPage(1);
    },
    signal,
  });
  centerWrap.appendChild(categoryTrack.root);

  // Right: Pagination Arrows
  const rightWrap = document.createElement("div");
  rightWrap.className = "top-bar-right";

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
  pageLabel.setAttribute("aria-live", "polite");
  rightWrap.append(prevBtn, pageLabel, nextBtn);
  topBar.append(mediaToggle, centerWrap, rightWrap);

  // Stage & Grid
  const stage = document.createElement("div");
  stage.className = "browse-stage";

  const grid = document.createElement("div");
  stage.appendChild(grid);

  const regionBar = document.createElement("label");
  regionBar.className = "home-region";
  regionBar.textContent = getLang() === "zh" ? "国家/地区" : "Country / region";
  const regionSelect = document.createElement("select");
  const regions = [
    ["", "全部", "All"], ["CN", "中国大陆", "Mainland China"], ["HK", "中国香港", "Hong Kong"],
    ["TW", "中国台湾", "Taiwan"], ["US", "美国", "United States"], ["JP", "日本", "Japan"],
    ["KR", "韩国", "South Korea"], ["GB", "英国", "United Kingdom"], ["FR", "法国", "France"],
    ["DE", "德国", "Germany"], ["IN", "印度", "India"], ["TH", "泰国", "Thailand"],
    ["CA", "加拿大", "Canada"], ["AU", "澳大利亚", "Australia"], ["IT", "意大利", "Italy"],
    ["ES", "西班牙", "Spain"],
  ];
  for (const [code, zh, en] of regions) {
    regionSelect.add(new Option(getLang() === "zh" ? zh : en, code));
  }
  regionSelect.value = region;
  regionSelect.addEventListener("change", () => {
    region = regionSelect.value;
    remember("home_region", region);
    void loadPage(1);
  }, { signal });
  regionBar.append(regionSelect);
  stage.classList.add("home-scroll");
  root.append(topBar, regionBar, stage);
  container.replaceChildren(root);

  let gridRenderAbort: AbortController | null = null;
  let activeMoveModal: DomainMoveModalController | null = null;
  let activeSyncModal: SyncModalController | null = null;
  const showMoveCardOnHome = shouldShowDomainMoveCard();

  const handleOpenMoveModal = (triggerEl?: HTMLElement | null) => {
    if (signal.aborted || activeMoveModal || activeSyncModal) return;
    activeMoveModal = openDomainMoveModal({
      onClose: () => {
        activeMoveModal = null;
        triggerEl?.focus({ preventScroll: true });
      },
      onOpenSync: () => {
        activeMoveModal = null;
        activeSyncModal = openSyncModal(() => {
          activeSyncModal = null;
          triggerEl?.focus({ preventScroll: true });
        });
      },
    });
  };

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
    categoryTrack.setPillWidth(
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
    pageLabel.textContent = totalPages ? `${page} / ${totalPages}` : String(page);
    grid.className = cn("media-grid", "home-grid", GRID_COLS_CLASS[gridState.colsPerRow]);
    if (loading) {
      renderSkeletonCards(grid, 20);
      return;
    }

    if (items.length === 0) {
      const emptyWrap = document.createElement("div");
      emptyWrap.className = "empty-state";
      emptyWrap.style.gridColumn = "1 / -1";
      emptyWrap.innerHTML = hasError
        ? `<p class="empty-state-title">${t("home.errorTitle")}</p><p class="empty-state-desc">${t("home.errorDesc")}</p>`
        : `<p class="empty-state-title">${t("home.emptyTitle")}</p><p class="empty-state-desc">${t("home.emptyDesc")}</p>`;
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
    const showMoveHere = showMoveCardOnHome && page === 1;
    const frag = document.createDocumentFragment();
    if (showMoveHere) {
      const moveCard = createDomainMoveCard({
        onOpen: () => handleOpenMoveModal(moveCard),
        signal: gridRenderAbort.signal,
      });
      frag.appendChild(moveCard);
    }
    items.forEach((item, index) => {
      frag.appendChild(
        createMediaCard({
          item,
          colsPerRow: gridState.colsPerRow,
          isPriority: index + (showMoveHere ? 1 : 0) < gridState.colsPerRow,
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
    remember("home_browse_page", String(page));
    loading = true;
    hasError = false;
    stage.scrollTop = 0;
    renderGrid();
    const params = new URLSearchParams({ type: mediaType, region, lang: getLang(),
      genre: mediaType === "movie" ? movieCategory : tvCategory, page: String(page) });
    try {
      const res = await fetch(`/api/tmdb/browse?${params}`, { signal: request.signal });
      if (!res.ok) throw new Error("Browse request failed");
      const data = await res.json();
      if (request.signal.aborted) return;
      if (!Array.isArray(data.results)) throw new Error("Invalid browse response");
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
      }
    }
  }

  updateControlWidths();
  void loadPage(page);
  return {
    destroy() {
      activeMoveModal?.destroy();
      activeMoveModal = null;
      activeSyncModal?.destroy();
      activeSyncModal = null;
      ac.abort();
      pending?.abort();
      gridRenderAbort?.abort();
      container.replaceChildren();
    },
  };
}
