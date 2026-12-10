const ZOOM_STEP = 0.1;
const ZOOM_MIN = 0.2;
const ZOOM_MAX = 3;
const EPSILON = 1e-4;

// Rounded down so the fitted content never overflows by a fraction of a pixel and brings up a scrollbar.
function fitZoom(available: number, size: number): number {
  return Math.floor((available / size) * 1000) / 1000;
}

function scrollbarThickness(parent: HTMLElement): number {
  const probe = document.createElement("div");
  probe.style.cssText = "position:absolute;visibility:hidden;overflow:scroll;width:100px;height:100px";
  parent.appendChild(probe);
  const thickness = probe.offsetWidth - probe.clientWidth;
  probe.remove();
  return thickness;
}

/**
 * Zoom levels at which the content exactly fills the container along one axis: the whole
 * content visible (contain), and the other axis filled with the overflow scrolling (cover).
 */
export function measureFitZooms(container: HTMLElement | null, content: HTMLElement | null): number[] {
  if (!container || !content) return [];
  const rect = content.getBoundingClientRect();
  const renderedZoom = parseFloat(getComputedStyle(content).zoom) || 1;
  const width = rect.width / renderedZoom;
  const height = rect.height / renderedZoom;
  if (width <= 0 || height <= 0) return [];

  const fitWidth = fitZoom(container.offsetWidth, width);
  const fitHeight = fitZoom(container.offsetHeight, height);
  const scrollbar = scrollbarThickness(container);
  const cover = fitHeight > fitWidth
    ? fitZoom(container.offsetHeight - scrollbar, height)
    : fitZoom(container.offsetWidth - scrollbar, width);
  return [Math.min(fitWidth, fitHeight), cover];
}

/** Next zoom on the ZOOM_STEP grid in `direction`, stopping first at any fit level crossed on the way. */
export function nextZoom(zoom: number, direction: 1 | -1, fits: number[]): number {
  const gridIndex = direction > 0
    ? Math.floor(zoom / ZOOM_STEP + EPSILON) + 1
    : Math.ceil(zoom / ZOOM_STEP - EPSILON) - 1;
  const gridZoom = Number((gridIndex * ZOOM_STEP).toFixed(2));
  const crossed = fits.filter((fit) =>
    direction > 0
      ? fit > zoom + EPSILON && fit < gridZoom - EPSILON
      : fit < zoom - EPSILON && fit > gridZoom + EPSILON
  );
  const target = crossed.length === 0
    ? gridZoom
    : direction > 0 ? Math.min(...crossed) : Math.max(...crossed);
  return Math.min(Math.max(target, ZOOM_MIN), ZOOM_MAX);
}
