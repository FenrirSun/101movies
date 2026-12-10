type Direction = "up" | "down" | "left" | "right";
const arrows: Record<string, Direction> = {
  ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right",
  37: "left", 38: "up", 39: "right", 40: "down",
};

export function remoteDirection(e: KeyboardEvent): Direction | undefined {
  return arrows[e.key] || arrows[e.keyCode];
}

export function isBackKey(e: KeyboardEvent) {
  return ["Escape", "BrowserBack", "GoBack", "XF86Back"].indexOf(e.key) >= 0
    || e.keyCode === 27 || e.keyCode === 10009 || e.keyCode === 461;
}

export function isRemoteSelect(e: KeyboardEvent) {
  return e.key === "Select" || e.key === "OK" || e.keyCode === 23
    || (e.keyCode === 13 && (!e.key || e.key === "Unidentified"));
}

// A filter can need both horizontal track scrolling and vertical page scrolling.
export function focusBrowse(target?: HTMLElement | null) {
  if (!target) return;
  target.focus({ preventScroll: true });
  const rect = target.getBoundingClientRect();
  const track = target.closest<HTMLElement>(".pill-track");
  if (track) {
    const box = track.getBoundingClientRect();
    if (rect.left < box.left) track.scrollLeft += rect.left - box.left;
    else if (rect.right > box.right) track.scrollLeft += rect.right - box.right;
  }
  const scroller = target.closest<HTMLElement>(".home-scroll");
  if (scroller) {
    const box = scroller.getBoundingClientRect();
    if (target.closest(".site-nav-wrap")) {
      scroller.scrollTop = 0;
      return;
    }
    if (rect.top < box.top + 6) scroller.scrollTop += rect.top - box.top - 6;
    else if (rect.bottom > box.bottom - 6) scroller.scrollTop += rect.bottom - box.bottom + 6;
  }
}

export function handleBrowseKey(e: KeyboardEvent, active: HTMLElement | null): boolean {
  const page = document.querySelector<HTMLElement>(".browse-page");
  if (!page || document.querySelector(".modal-backdrop")) return false;
  const dir = remoteDirection(e);
  const nav = document.querySelector<HTMLElement>(".site-nav-link.is-active");
  const first = (selector: string) => page.querySelector<HTMLElement>(selector);
  const inNav = active?.closest(".site-nav-wrap");
  if (isBackKey(e) && active && page.contains(active)) {
    focusBrowse(nav);
    return true;
  }
  if (e.key === "PageUp" || e.key === "PageDown" || e.keyCode === 33 || e.keyCode === 34) {
    page.dispatchEvent(new CustomEvent("grid-edge-page", {
      detail: { dir: e.key === "PageUp" || e.keyCode === 33 ? "left" : "right" },
    }));
    return true;
  }
  if (!dir) return false;
  if (!active || active === document.body) {
    focusBrowse(nav);
    return true;
  }
  const horizontal = dir === "left" || dir === "right";
  const step = dir === "left" || dir === "up" ? -1 : 1;
  function moveAcross(scope: Element, selector: string) {
    const row = Array.from(scope.querySelectorAll<HTMLElement>(selector))
      .filter(el => el.offsetWidth > 0 && !el.matches(":disabled"));
    focusBrowse(row[row.indexOf(active!) + step]);
  }
  const pill = first(".top-bar .pill-btn.is-active");
  const type = first(".capsule-btn.is-active");
  const compact = window.innerWidth < 640;
  if (inNav) {
    if (horizontal) moveAcross(inNav, "a, button");
    else if (dir === "down") {
      // Reach the two sides without traversing decades of ranking years.
      const side = active.matches(".lang-toggle-btn") ? first(".page-nav-btn:not(:disabled)")
        : active === inNav.querySelector("a") && first(".ranking-stage") ? type : null;
      focusBrowse(first(".search-input") || side || (!compact && pill) || type);
    }
    return true;
  }
  if (dir === "up" && active.closest(".top-bar") && (!compact || !active.closest(".top-bar-center"))) {
    focusBrowse(nav);
    return true;
  }
  // Search and saved collections use the existing spatial navigation below the header.
  if (!page.closest(".home-scroll")) return false;
  const region = first(".filter-region .pill-btn.is-active");
  const year = first(".filter-year .pill-btn.is-active");
  const card = first(".media-grid a.media-card, .empty-state button");
  if (active.closest(".top-bar")) {
    if (horizontal) {
      const group = compact && active.closest(".top-bar-center") ? ".pill-btn"
        : compact ? ".capsule-btn, .page-nav-btn" : ".capsule-btn, .pill-btn, .page-nav-btn";
      moveAcross(active.closest(".top-bar")!, group);
    } else if (dir === "up") focusBrowse(type);
    else if (compact && !active.closest(".top-bar-center")) focusBrowse(pill);
    else focusBrowse(region || card);
    return true;
  }
  // The same sequence works for side-by-side and stacked filters.
  const filter = active.closest(".filter-group");
  if (filter) {
    if (horizontal) moveAcross(filter, ".pill-btn");
    else if (filter.classList.contains("filter-region")) focusBrowse(dir === "up" ? pill : year);
    else focusBrowse(dir === "up" ? region : card);
    return true;
  }
  if (!active.closest(".browse-stage")) return false;
  const grid = first(".media-grid")!;
  const cards = Array.from(grid.querySelectorAll<HTMLElement>("a.media-card"));
  const index = cards.indexOf(active);
  const cols = Number(grid.dataset.columns);
  const rowStart = Math.floor(index / cols) * cols;
  if (index < 0 || (dir === "up" && rowStart === 0)) {
    if (dir === "up") focusBrowse(year || pill);
  } else if (horizontal) {
    if (cards[index + step] && Math.floor((index + step) / cols) * cols === rowStart) {
      focusBrowse(cards[index + step]);
    } else if (!e.repeat) {
      page.dispatchEvent(new CustomEvent("grid-edge-page", { detail: { dir } }));
    }
  } else if (rowStart + step * cols < cards.length) {
    focusBrowse(cards[Math.min(index + step * cols, cards.length - 1)]);
  }
  return true;
}
