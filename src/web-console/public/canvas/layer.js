// Plan2Code Web Console - the canvas board's one moving layer: where the person is looking, and the math between the screen and the board.
//
// Everything on a board sits in one element that is panned and zoomed by a
// single transform, so moving around never touches a card. Positions come from
// the board's own numbers; the page is measured only when its size changes.
//
// Only defines: makeLayer() is what touches the page.

import { DEFAULT_SIZE } from "./board-core.js";
import { el } from "../render.js";

export const ZOOM_MIN = 0.1;
export const ZOOM_MAX = 4;
const FIT_MARGIN = 40;

const clampZoom = (z) => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z));

/** A node's place on the board. Another tool's item may come without one: it is drawn at the origin. */
export function boxOf(node) {
  const n = (v, or) => (Number.isFinite(v) ? v : or);
  return { x: n(node.x, 0), y: n(node.y, 0), width: n(node.width, DEFAULT_SIZE.link.width), height: n(node.height, DEFAULT_SIZE.link.height) };
}

/** The view after a zoom by `factor` that leaves the board point under `point` (in the board area) where it is. */
export function zoomedView(view, point, factor) {
  const z = clampZoom(view.z * factor);
  const by = z / view.z;
  return { x: point.x - (point.x - view.x) * by, y: point.y - (point.y - view.y) * by, z };
}

/** The view that frames `boxes` in an area of `size`, never closer than full size. */
export function fittedView(boxes, size) {
  if (!boxes.length || !size.width || !size.height) return { x: 0, y: 0, z: 1 };
  const left = Math.min(...boxes.map((b) => b.x));
  const top = Math.min(...boxes.map((b) => b.y));
  const width = Math.max(...boxes.map((b) => b.x + b.width)) - left;
  const height = Math.max(...boxes.map((b) => b.y + b.height)) - top;
  const room = (n) => Math.max(1, n - FIT_MARGIN * 2);
  const z = clampZoom(Math.min(1, room(size.width) / Math.max(1, width), room(size.height) / Math.max(1, height)));
  return { x: (size.width - width * z) / 2 - left * z, y: (size.height - height * z) / 2 - top * z, z };
}

/** Builds the layer as the first thing in `viewport`. `nodes()` gives the nodes of the board on screen, for fit(). */
export function makeLayer(viewport, nodes = () => []) {
  const node = el("div", "cv-layer");
  viewport.prepend(node);
  const fns = new Set();
  let at = { x: 0, y: 0, z: 1 };
  let area = { left: 0, top: 0, width: 0, height: 0 };

  function measure() {
    const { left, top, width, height } = viewport.getBoundingClientRect();
    area = { left, top, width, height };
  }
  new ResizeObserver(() => {
    measure();
    if (area.width) tell();
  }).observe(viewport);

  const tell = () => fns.forEach((fn) => fn(at));

  // How much of the area's top to leave out: never more than half, so there is always room to show things in.
  const covered = (top) => Math.min(top, area.height / 2);

  function setView({ x, y, z }) {
    if (![x, y, z].every(Number.isFinite)) return;
    at = { x, y, z: clampZoom(z) };
    node.style.transform = `translate(${at.x}px, ${at.y}px) scale(${at.z})`;
    tell();
  }

  return {
    el: node,
    measure,
    setView,
    view: () => ({ ...at }),
    size: () => ({ width: area.width, height: area.height }),
    toBoard: (clientX, clientY) => ({ x: (clientX - area.left - at.x) / at.z, y: (clientY - area.top - at.y) / at.z }),
    toScreen: (x, y) => ({ x: x * at.z + at.x + area.left, y: y * at.z + at.y + area.top }),
    zoomAt(clientX, clientY, factor) {
      setView(zoomedView(at, { x: clientX - area.left, y: clientY - area.top }, factor));
    },
    /** The zoom buttons: around the middle of what is in view. */
    zoomBy(factor) {
      setView(zoomedView(at, { x: area.width / 2, y: area.height / 2 }, factor));
    },
    /** Frames these items, or all of them, below the top `top` pixels of the area. */
    fit(ids, top = 0) {
      const shown = nodes().filter((n) => !ids || ids.includes(n.id));
      const from = covered(top);
      const { x, y, z } = fittedView(shown.map(boxOf), { width: area.width, height: area.height - from });
      setView({ x, y: y + from, z });
    },
    /** Moves the view only when `box` is not wholly in it below the top `top` pixels, to put its middle in the middle of that. */
    reveal(box, top = 0) {
      const from = covered(top);
      const x = box.x * at.z + at.x;
      const y = box.y * at.z + at.y;
      if (x >= 0 && y >= from && x + box.width * at.z <= area.width && y + box.height * at.z <= area.height) return;
      setView({ x: area.width / 2 - (box.x + box.width / 2) * at.z, y: (area.height + from) / 2 - (box.y + box.height / 2) * at.z, z: at.z });
    },
    /** What is in view below the top `top` pixels, in board coordinates, with `screens` more of it on every side. */
    seen(screens = 0, top = 0) {
      const from = covered(top);
      const width = area.width / at.z;
      const height = (area.height - from) / at.z;
      return { x: -at.x / at.z - width * screens, y: (from - at.y) / at.z - height * screens, width: width * (1 + 2 * screens), height: height * (1 + 2 * screens) };
    },
    onView(fn) {
      fns.add(fn);
      return () => fns.delete(fn);
    },
  };
}
