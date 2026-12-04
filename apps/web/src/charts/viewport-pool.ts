export type ViewportPoolHandlers = {
  onEnterBuffer: () => void;
  onExitFarBuffer: () => void;
};

type PoolEntry = {
  readonly element: Element;
  readonly handlers: ViewportPoolHandlers;
  inNearBuffer: boolean;
  inFarBuffer: boolean;
};

const NEAR_BUFFER_PX = 300;
const entries = new Map<Element, PoolEntry>();
let nearObserver: IntersectionObserver | undefined;
let farObserver: IntersectionObserver | undefined;
let mobileQuery: MediaQueryList | undefined;

export function isMobileRecycleViewport(): boolean {
  if (typeof window === "undefined" || !("matchMedia" in window)) {
    return false;
  }
  return window.matchMedia("(max-width: 767px), (pointer: coarse)").matches;
}

function isInitiallyNearViewport(element: Element): boolean {
  if (typeof window === "undefined") return false;
  const rect = element.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  if (
    rect.bottom < -NEAR_BUFFER_PX ||
    rect.top > window.innerHeight + NEAR_BUFFER_PX ||
    rect.right < -NEAR_BUFFER_PX ||
    rect.left > window.innerWidth + NEAR_BUFFER_PX
  ) {
    return false;
  }
  let parent = element.parentElement;
  while (parent !== null && parent !== document.documentElement) {
    const style = getComputedStyle(parent);
    if (
      style.overflowY === "auto" ||
      style.overflowY === "scroll" ||
      style.overflowY === "hidden"
    ) {
      const parentRect = parent.getBoundingClientRect();
      if (
        rect.bottom < parentRect.top - NEAR_BUFFER_PX ||
        rect.top > parentRect.bottom + NEAR_BUFFER_PX
      ) {
        return false;
      }
    }
    parent = parent.parentElement;
  }
  return true;
}

function handleMobileChange(): void {
  if (!isMobileRecycleViewport()) return;
  for (const entry of entries.values()) {
    if (!entry.inFarBuffer && !entry.inNearBuffer) {
      entry.handlers.onExitFarBuffer();
    }
  }
}

function ensureObservers(): void {
  if (typeof IntersectionObserver === "undefined") return;
  if (nearObserver === undefined) {
    nearObserver = new IntersectionObserver(
      (records) => {
        for (const record of records) {
          const entry = entries.get(record.target);
          if (!entry) continue;
          entry.inNearBuffer = record.isIntersecting;
          if (record.isIntersecting) {
            entry.handlers.onEnterBuffer();
          }
        }
      },
      { root: null, rootMargin: "300px 0px", threshold: 0 },
    );
  }
  if (farObserver === undefined) {
    farObserver = new IntersectionObserver(
      (records) => {
        for (const record of records) {
          const entry = entries.get(record.target);
          if (!entry) continue;
          entry.inFarBuffer = record.isIntersecting;
          if (
            !record.isIntersecting &&
            !entry.inNearBuffer &&
            isMobileRecycleViewport()
          ) {
            entry.handlers.onExitFarBuffer();
          }
        }
      },
      { root: null, rootMargin: "1200px 0px", threshold: 0 },
    );
  }
  if (
    mobileQuery === undefined &&
    typeof window !== "undefined" &&
    "matchMedia" in window
  ) {
    mobileQuery = window.matchMedia("(max-width: 767px), (pointer: coarse)");
    mobileQuery.addEventListener("change", handleMobileChange);
  }
}

/**
 * Registers a chart host with shared near/far `IntersectionObserver`s so canvases
 * instantiate only near the viewport and dispose off-screen bitmaps on mobile.
 */
export function observeChartViewport(
  element: Element,
  handlers: ViewportPoolHandlers,
): () => void {
  if (typeof IntersectionObserver === "undefined") {
    handlers.onEnterBuffer();
    return () => {};
  }
  ensureObservers();
  const initiallyNear = isInitiallyNearViewport(element);
  const entry: PoolEntry = {
    element,
    handlers,
    inNearBuffer: initiallyNear,
    inFarBuffer: true,
  };
  entries.set(element, entry);
  if (initiallyNear) {
    handlers.onEnterBuffer();
  }
  nearObserver?.observe(element);
  farObserver?.observe(element);

  return () => {
    entries.delete(element);
    nearObserver?.unobserve(element);
    farObserver?.unobserve(element);
    if (entries.size === 0) {
      nearObserver?.disconnect();
      nearObserver = undefined;
      farObserver?.disconnect();
      farObserver = undefined;
      mobileQuery?.removeEventListener("change", handleMobileChange);
      mobileQuery = undefined;
    }
  };
}
