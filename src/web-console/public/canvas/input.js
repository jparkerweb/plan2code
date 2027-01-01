// Plan2Code Web Console - the mouse, wheel, trackpad and keyboard on a canvas board.
//
// A plain drag on empty board pans, Shift and drag selects, a drag on an item
// moves it. With the Region or the Arrow tool armed, a drag draws one. The wheel
// pans; Ctrl or Cmd plus wheel, and a pinch, zoom toward the pointer. Nothing is saved while a drag is under way: it sends once, when
// it ends. No move handler measures the page. On a board that cannot be changed
// a drag on an item pans too, and a double-click takes hold of its words.
//
// Only defines: wireInput() is what adds the listeners.

import { arrowOf, previewArrow } from "./arrows.js";
import { DEFAULT_SIZE } from "./board-core.js";
import { aim, deleteItems, editable, editing, hideControls, inEditor, kindOf, nudge, openItem, revealItem, shownBoard, stretch, unnudge } from "./cards.js";
import { boxOf } from "./layer.js";
import { moveOps, movingWith, send, tellLine } from "./ops.js";
import { landingRegion, slotOps } from "./regions.js";
import { pressed, pressedBeside } from "./page-cards.js";
import { boxSelect, clear, isSelected, itemAt, select, selected, toggle } from "./selection.js";
import { el } from "../render.js";

const THRESHOLD = 4; // pixels before a press is a drag
const STEP = 20; // an arrow key, on the core's grid
const MIN_SIDE = 40; // the core's smallest card
const LINE = 16; // a wheel that counts in lines
const WHEEL_MAX = 25; // so one notch of a mouse wheel zooms about as much as the buttons do
const PAN_HOLD_MS = 200; // a pan goes on over a card that scrolls

// What a press means something else to than a drag.
const CONTROLS = "a, button, input, .cv-tick, .cv-picks, .cv-zoom, .cv-board-note, .cv-sets, .cv-kept";

// composedPath(): a card's editor is in a shadow root, so the target is its host.
export const typing = (path) => path.some((n) => n.isContentEditable || n.matches?.("input, textarea, select, .md-host"));

/** `onArm(tool)` hears which tool is armed: "region", "arrow" or null. `onClick()` hears a press on the board that was no drag. */
export function wireInput({ dialog, viewport, layer, over, onArm, onClick }) {
  const frame = el("div", "cv-frame");
  frame.hidden = true;
  over.append(frame);

  let drag = null; // { pointer, board, kind, ids, id, from, start, last, on, by, size, box, to }
  let armed = null;
  let presses = 0; // 2 for the second press of a double-click
  let pannedAt = -Infinity;

  // The tool whose next drag draws. False when it was that one already.
  function arm(tool) {
    if (tool === armed) return false;
    armed = tool;
    viewport.classList.toggle("is-armed", Boolean(tool));
    onArm(tool);
    return true;
  }

  /* ------------------------------------------------------------ pointer */

  // What a press on `target` starts, or null when it is not the board's.
  function begin(e) {
    if (e.target.closest(".cv-handle")) return { kind: "resize", id: selected()[0] };
    if (e.target.closest(".cv-connect")) return { kind: "connect", id: selected()[0] };
    if (e.target.closest(CONTROLS) || inEditor(e)) return null;
    const id = e.target.closest("[data-id]")?.dataset.id;
    const arrow = kindOf(id) === "arrow"; // it goes where its items go
    if (armed === "region") return { kind: "region" };
    if (armed === "arrow") return id && !arrow ? { kind: "connect", id } : { kind: "pan" };
    const card = e.target.closest(".cv-card");
    // A press on a card's own scroll bar, which lies past what it shows.
    if (card && e.target.clientWidth && e.offsetX >= e.target.clientWidth && e.target.matches(".cv-card-body, .cv-doc-text, .md-pre")) return null;
    if (id && !arrow && editable()) return { kind: "move", id };
    if ((!id || arrow) && e.shiftKey) return { kind: "box", id };
    return { kind: "pan", id };
  }

  function down(e) {
    if (drag && e.pointerId !== drag.pointer) return; // a second finger or pen
    if (drag) end(false); // its release was never heard
    if (e.button !== 0 || !e.isPrimary || !shownBoard()) return;
    const what = begin(e);
    if (!what) return;
    drag = { ...what, pointer: e.pointerId, board: shownBoard().id, shift: e.shiftKey, start: { x: e.clientX, y: e.clientY }, last: { x: e.clientX, y: e.clientY }, from: layer.toBoard(e.clientX, e.clientY), on: false };
    if (!e.shiftKey) pressedBeside(what.id);
    pressed(true, what.id);
    addEventListener("pointermove", move);
    addEventListener("pointerup", up);
    addEventListener("pointercancel", lost);
  }

  function move(e) {
    if (e.pointerId !== drag?.pointer) return;
    if (!(e.buttons & 1)) return end(false); // macOS: Ctrl and click opens a menu, and its release is never heard
    if (shownBoard()?.id !== drag.board) return end(false); // its board was closed under it
    if (!drag.on) {
      if (Math.hypot(e.clientX - drag.start.x, e.clientY - drag.start.y) < THRESHOLD) return;
      if (presses > 1 && drag.id && !editable()) return end(false); // it takes more words, and moves nothing
      drag.on = true;
      viewport.setPointerCapture(e.pointerId);
      viewport.classList.add("is-dragging");
      if (drag.kind === "move") {
        if (!isSelected(drag.id)) select([drag.id]);
        drag.ids = selected();
      }
      hideControls(true);
    }
    DRAGS[drag.kind](e);
    drag.last = { x: e.clientX, y: e.clientY };
  }

  // How far the pointer is from the point of the board it took hold of, also after a wheel moved the board under it.
  function by(e) {
    const at = layer.toBoard(e.clientX, e.clientY);
    return { x: at.x - drag.from.x, y: at.y - drag.from.y };
  }

  const boxAt = (a, b) => ({ x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), width: Math.abs(a.x - b.x), height: Math.abs(a.y - b.y) });

  const DRAGS = {
    pan(e) {
      const { x, y, z } = layer.view();
      layer.setView({ x: x + e.clientX - drag.last.x, y: y + e.clientY - drag.last.y, z });
    },
    move(e) {
      drag.by = by(e);
      const moving = movingWith(shownBoard(), drag.ids);
      nudge(moving, drag.by.x, drag.by.y);
      aim(landingRegion(shownBoard(), drag.id, drag.by, moving));
    },
    resize(e) {
      const node = shownBoard().nodes.find((n) => n.id === drag.id);
      if (!node) return;
      const { width, height } = boxOf(node);
      const d = by(e);
      if (kindOf(drag.id) === "image") {
        const scale = Math.max((width + d.x) / width, MIN_SIDE / width, MIN_SIDE / height); // its proportions stay
        drag.size = { width: Math.round(width * scale), height: Math.round(height * scale) };
      } else drag.size = { width: Math.max(MIN_SIDE, Math.round(width + d.x)), height: Math.max(MIN_SIDE, Math.round(height + d.y)) };
      stretch(drag.id, drag.size);
    },
    box(e) {
      drag.box = boxAt(drag.from, layer.toBoard(e.clientX, e.clientY));
      const { x, y, z } = layer.view();
      frame.hidden = false;
      frame.style.transform = `translate(${drag.box.x * z + x}px, ${drag.box.y * z + y}px)`;
      frame.style.width = `${drag.box.width * z}px`;
      frame.style.height = `${drag.box.height * z}px`;
    },
    region: (e) => DRAGS.box(e),
    connect(e) {
      const at = layer.toBoard(e.clientX, e.clientY);
      const id = itemAt(at, shownBoard());
      drag.to = id === drag.id ? null : id;
      aim(drag.to);
      previewArrow(drag.id, drag.to ?? at);
    },
  };

  // The wheel moved the board under a drag: what is in hand stays under the pointer.
  layer.onView(() => {
    if (drag?.on && drag.kind !== "pan" && shownBoard()?.id === drag.board) DRAGS[drag.kind]({ clientX: drag.last.x, clientY: drag.last.y });
  });

  const DROPS = {
    pan() {},
    move({ ids, by: d }) {
      const held = ids.filter((id) => kindOf(id) !== "arrow"); // an arrow goes where its items go
      const ops = (held.length === 1 && slotOps(shownBoard(), held[0], d)) || moveOps(shownBoard(), held, d.x, d.y);
      const still = Math.round(d.x) === 0 && Math.round(d.y) === 0;
      if (!still) send(shownBoard().id, ops);
    },
    resize({ id, size }) {
      const node = shownBoard().nodes.find((n) => n.id === id);
      const was = node && boxOf(node);
      if (was && size && (was.width !== size.width || was.height !== size.height)) send(shownBoard().id, [{ op: "resize", id, ...size }]);
    },
    box({ box }) {
      select(boxSelect(box, shownBoard()), { add: true });
    },
    region: ({ box }) => addRegion(box),
    connect({ id, to }) {
      if (!to) return; // an arrow joins two items only
      if (shownBoard().edges.some((a) => a.fromNode === id && a.toNode === to)) return tellLine("An arrow already runs from that item to the other one.");
      const done = send(shownBoard().id, [{ op: "connect", from: id, to }]);
      made(done);
      if (done.ok && !arrowOf(done.ids[0])?.box) tellLine("The arrow is saved. It shows once there is room between the two items.");
    },
  };

  function addRegion({ x, y, width, height }) {
    const size = { width: Math.max(MIN_SIDE, Math.round(width)), height: Math.max(MIN_SIDE, Math.round(height)) };
    made(send(shownBoard().id, [{ op: "add", kind: "region", ...size, place: { x: Math.round(x), y: Math.round(y) } }]));
  }

  // What a tool drew is selected, and the tool is put away.
  function made(done) {
    if (!done.ok) return;
    arm(null);
    select(done.ids);
  }

  // A press that never became a drag.
  function click({ kind, id, shift, from }) {
    onClick();
    if (kind === "resize" || kind === "connect") return;
    if (kind === "region") {
      if (editable()) addRegion({ ...from, ...DEFAULT_SIZE.region });
      return;
    }
    if (!id) {
      if (!shift) clear();
    } else if (shift) toggle(id);
    else select([id]);
  }

  function end(keep) {
    const was = drag;
    drag = null;
    removeEventListener("pointermove", move);
    removeEventListener("pointerup", up);
    removeEventListener("pointercancel", lost);
    if (was.on) {
      viewport.classList.remove("is-dragging");
      if (viewport.hasPointerCapture(was.pointer)) viewport.releasePointerCapture(was.pointer);
      frame.hidden = true;
      aim(null);
      previewArrow(null);
      if (keep && shownBoard()?.id === was.board && (was.kind === "pan" || was.kind === "box" || editable())) DROPS[was.kind](was);
      hideControls(false);
      unnudge(); // to where the board now has them, moved or not
    } else if (keep && shownBoard()?.id === was.board) click(was);
    pressed(false);
  }

  const up = (e) => e.pointerId === drag?.pointer && end(true);
  const lost = (e) => e.pointerId === drag?.pointer && end(false);

  viewport.addEventListener("pointerdown", down);
  viewport.addEventListener("mousedown", (e) => (presses = e.detail), true);
  // The words of a card can be selected while it cannot be changed, but not by the drag that pans.
  viewport.addEventListener("selectstart", (e) => {
    if (presses < 2 && !inEditor(e) && e.composedPath().some((n) => n.matches?.(".cv-card"))) e.preventDefault();
  });
  viewport.addEventListener("dblclick", (e) => {
    if (e.target.closest(CONTROLS) || inEditor(e) || e.shiftKey || armed) return;
    const item = e.target.closest("[data-id]");
    if (item) openItem(item.dataset.id);
  });

  /* ------------------------------------------------------ wheel and pinch */

  // Scrolls what is under the pointer inside a card, as far as it goes. False when there is nothing left to scroll that way.
  function scrolled(e, dx, dy) {
    for (const node of e.composedPath()) {
      if (node === viewport) return false;
      if (!(node instanceof Element) || !node.matches(".cv-card-body, .cv-doc-text, .cv-kept-text, .cv-set-list, .cm-scroller, .md-pre, .md-table-wrap")) continue;
      const { scrollLeft, scrollTop } = node;
      node.scrollBy({ left: dx, top: dy, behavior: "instant" });
      if (node.scrollLeft !== scrollLeft || node.scrollTop !== scrollTop) return true;
    }
    return false;
  }

  viewport.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault(); // or the desktop app's window would zoom
      const unit = e.deltaMode === 1 ? LINE : e.deltaMode === 2 ? layer.size().height : 1;
      const dx = e.deltaX * unit;
      const dy = e.deltaY * unit;
      if (e.ctrlKey || e.metaKey) {
        layer.zoomAt(e.clientX, e.clientY, Math.exp(-Math.max(-WHEEL_MAX, Math.min(WHEEL_MAX, dy)) / 100));
        return;
      }
      if (e.timeStamp - pannedAt > PAN_HOLD_MS && scrolled(e, dx, dy)) return;
      pannedAt = e.timeStamp;
      const { x, y, z } = layer.view();
      layer.setView({ x: x - dx, y: y - dy, z });
    },
    { passive: false }
  );

  // WebKit tells of a trackpad pinch this way, and of no wheel.
  let scale = 1;
  viewport.addEventListener("gesturestart", (e) => {
    e.preventDefault();
    scale = e.scale || 1;
  });
  viewport.addEventListener("gesturechange", (e) => {
    e.preventDefault();
    if (!(e.scale > 0)) return;
    layer.zoomAt(e.clientX, e.clientY, e.scale / scale);
    scale = e.scale;
  });
  viewport.addEventListener("gestureend", (e) => e.preventDefault());

  /* ------------------------------------------------------------ keyboard */

  const ARROWS = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };

  // True when the key was the board's.
  function key(e, target) {
    const mod = e.ctrlKey || e.metaKey;
    if (e.altKey) return false;
    if (mod) {
      if (e.key.toLowerCase() !== "a" || e.shiftKey) return false;
      select([...shownBoard().nodes, ...shownBoard().edges].map((n) => n.id));
      return true;
    }
    const ids = selected();
    if (e.key === "Enter" && ids.length === 1 && !target.closest("button, a, .cv-tick")) {
      revealItem(ids[0]);
      return true;
    }
    if (!ids.length || !editable()) return false;
    if (e.key === "Delete" || e.key === "Backspace") {
      deleteItems(ids);
      return true;
    }
    const arrow = ARROWS[e.key];
    if (!arrow || target.closest('[role="tab"]')) return false;
    const step = e.shiftKey ? 1 : STEP;
    send(shownBoard().id, moveOps(shownBoard(), ids, arrow[0] * step, arrow[1] * step));
    return true;
  }

  // On the document: after a click on nothing in particular, no element of the dialog has the keyboard.
  document.addEventListener("keydown", (e) => {
    const path = e.composedPath();
    if (!dialog.open || path.some((n) => n.localName === "dialog" && n !== dialog)) return;
    if (e.defaultPrevented || e.isComposing || drag?.on || editing() || !shownBoard() || typing(path)) return;
    if (path.some((n) => n.matches?.(".cv-list, .cv-menu, .cv-ask"))) return; // the Boards panel, the menus and Ask have their own
    if (key(e, e.target)) e.preventDefault();
  });

  return {
    arm,
    armed: () => armed,
    /** Gives up a drag that would change the board, which has just been locked. One that only looks goes on. */
    letGo() {
      if (drag && drag.kind !== "pan" && drag.kind !== "box") end(false);
    },
    /** Gives up a drag under way. True when there was one. */
    cancel() {
      if (!drag?.on) return false;
      end(false);
      return true;
    },
  };
}
