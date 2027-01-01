// Plan2Code Web Console - pictures and documents attached to a note: chips, trays, re-encoding, upload, retry, the shared picture preview; defines only.
//
// Shared by the question cards and the Ask pane, so neither imports the other.

import { SVG_NS, el, icon } from "./render.js";
import {
  docExt,
  formatBytes,
  DOC_TYPES,
  MAX_ATTACHMENTS,
  pickerAccept,
  attachmentKind,
  fitWithin,
  IMAGE_LONG_EDGE,
  IMAGE_QUALITY,
  THUMB_EDGE,
  MAX_DOC_BYTES,
  sortAttachments,
} from "./answers.js";
import { hooks, page, saveNow, redraw } from "./state.js";
import { CHAT_MAX_ATTACHMENTS } from "./chat.js";
import { step } from "./notepad.js";

// What became of an attachment. The chat's goes under its composer: beside a
// board the banner is behind the canvas, where nobody sees it.
function tell(itemId, text, kind) {
  if (itemId !== CHAT_IMAGES) return hooks.banner(text, kind);
  page.chatError = text;
  redraw();
}

// The chat's images live under local.chat, not beside the notes: the card
// send gathers every entry of local.images, and a chat picture is not a note.
export const CHAT_IMAGES = "__chat";

// An upload's server path is `<session>/uploads/<uuid>.<ext>`; the page serves
// it at uploads/<uuid>.<ext>, relative to itself.
export const uploadUrl = (img) => img.url || "uploads/" + String(img.path || "").split(/[\\/]/).pop();

// A page with its corner folded, drawn inline: the CSP allows no icon font.
function pageIcon() {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "attach-chip-icon");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "24");
  svg.setAttribute("height", "24");
  svg.setAttribute("aria-hidden", "true");
  for (const d of ["M6 2.5h8.5L19 7v14.5H6z", "M14.5 2.5V7H19"]) {
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
    svg.appendChild(path);
  }
  return svg;
}

// A document in a tray: never an <img>, since a document is not a picture.
// Icon, extension badge, name and size; a sent one is wrapped in a link.
export function docChip(entry, status) {
  const ext = docExt(entry.name) || "";
  const fig = el("figure", `attach-thumb attach-chip is-${status}`);
  const size = typeof entry.size === "number" ? formatBytes(entry.size) : "";
  const label = DOC_TYPES[ext] ? DOC_TYPES[ext].label : "";
  fig.setAttribute("aria-label", [entry.name, label, size].filter(Boolean).join(", "));
  fig.appendChild(pageIcon());
  const text = el("div", "attach-chip-text");
  if (ext) text.appendChild(el("span", "attach-chip-badge", ext.toUpperCase()));
  text.appendChild(el("span", "attach-chip-name", entry.name));
  if (size) text.appendChild(el("span", "attach-chip-size", size));
  fig.appendChild(text);
  return fig;
}

// The + Attach file control and its hidden picker, for a note's box or a
// card's own. Files go to the item's note attachments either way.
export function attachRow(itemId, ariaLabel) {
  const row = el("div", "attach-row");
  const btn = el("button", "btn sm ghost", "+ Attach file");
  btn.type = "button";
  btn.setAttribute("aria-label", ariaLabel);
  btn.disabled = noteImages(itemId).length >= MAX_ATTACHMENTS;
  const picker = el("input");
  picker.type = "file";
  picker.accept = pickerAccept();
  picker.multiple = true;
  picker.hidden = true;
  btn.addEventListener("click", () => picker.click());
  picker.addEventListener("change", () => {
    attachFiles(itemId, picker.files);
    picker.value = "";
  });
  row.appendChild(btn);
  row.appendChild(picker);
  return row;
}

export function attachTray(itemId, attached) {
  const tray = el("div", "attach-tray");
  for (const img of attached) {
    let fig;
    if (attachmentKind(img) === "file") fig = docChip(img, img.status);
    else {
      fig = el("figure", "attach-thumb is-" + img.status);
      fig.dataset.key = img.key;
      const src = thumbs.get(img.key) || img.url;
      if (src) {
        const pic = el("img");
        pic.src = src;
        pic.alt = img.name;
        // The picture fills a button that opens the picview; inert until the
        // upload lands (the spinner or Retry overlay covers it meanwhile).
        const open = el("button", "attach-open");
        open.type = "button";
        open.appendChild(pic);
        if (img.status === "ready" && (img.url || img.path)) {
          open.addEventListener("click", () => {
            const slides = attached
              .filter((x) => attachmentKind(x) !== "file" && x.status === "ready" && (x.url || x.path))
              .map((x) => ({ key: x.key, url: uploadUrl(x), alt: x.name || "image" }));
            openPicview(slides, slides.findIndex((s) => s.key === img.key), () => refocusThumb(img.key));
          });
        } else open.setAttribute("aria-disabled", "true");
        fig.appendChild(open);
      }
    }
    const rm = el("button", "attach-remove");
    rm.appendChild(icon("close"));
    rm.type = "button";
    rm.setAttribute("aria-label", `Remove ${img.name}`);
    rm.addEventListener("click", () => removeImage(itemId, img.key));
    fig.appendChild(rm);
    if (img.status === "uploading") {
      const over = el("div", "attach-overlay");
      over.appendChild(el("span", "spinner tiny"));
      fig.appendChild(over);
    } else if (img.status === "failed") {
      const over = el("div", "attach-overlay failed");
      over.appendChild(el("span", null, "Upload failed"));
      const retry = el("button", "btn xs soft", "Retry");
      retry.type = "button";
      retry.addEventListener("click", () => retryImage(itemId, img.key));
      const drop = el("button", "btn xs soft", "Remove");
      drop.type = "button";
      drop.addEventListener("click", () => removeImage(itemId, img.key));
      over.appendChild(retry);
      over.appendChild(drop);
      fig.appendChild(over);
    }
    tray.appendChild(fig);
  }
  return tray;
}

const MAX_UPLOAD_BYTES = 4 * 1024 * 1024;

// Three ways in, because browsers disagree: EXIF-aware bitmap decode, plain
// bitmap decode, then an <img> fed a data: URL. Not an object URL: the CSP
// allows `data:` images and refuses `blob:` ones.
async function decodeImage(file) {
  try {
    return await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {}
  try {
    return await createImageBitmap(file);
  } catch {}
  try {
    const url = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });
    return await new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = reject;
      img.src = url;
    });
  } catch {
    throw new Error("That file could not be read as an image.");
  }
}

function drawScaled(source, edge) {
  const w0 = source.naturalWidth || source.width;
  const h0 = source.naturalHeight || source.height;
  const { w, h } = fitWithin(w0, h0, edge);
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  // JPEG has no alpha: a transparent PNG would otherwise turn black.
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(source, 0, 0, w, h);
  return canvas;
}

const toJpeg = (canvas, quality) =>
  new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("That image could not be converted."))), "image/jpeg", quality)
  );

// The upload (a JPEG no longer than IMAGE_LONG_EDGE) and its thumbnail, as a
// small data: URL for a tray (`thumb`) and as a JPEG for a server that keeps
// one (`thumbBlob`, the Notebook's), from one decode. `width` and `height` are the upload's.
export async function reencode(file) {
  const source = await decodeImage(file);
  try {
    const full = drawScaled(source, IMAGE_LONG_EDGE);
    const blob = await toJpeg(full, IMAGE_QUALITY);
    if (blob.size > MAX_UPLOAD_BYTES) throw Object.assign(new Error("That image is too large even after shrinking it."), { code: "tooBig" });
    const small = drawScaled(source, THUMB_EDGE);
    const thumb = small.toDataURL("image/jpeg", 0.7);
    const thumbBlob = await toJpeg(small, 0.7);
    return { blob, thumb, thumbBlob, width: full.width, height: full.height };
  } finally {
    if (typeof source.close === "function") source.close();
  }
}

// Thumbnails and retry blobs, keyed by an attachment's local `key`. Kept out
// of `local`: both are large, and neither survives a reload anyway.
export const thumbs = new Map();

const retryBlobs = new Map();

// A note's pictures, or the chat composer's (CHAT_IMAGES), which live apart.
export const noteImages = (itemId) =>
  itemId === CHAT_IMAGES ? page.local.chat.images : (page.local.images && page.local.images[itemId]) || [];

// A picture set aside by Clear (its Undo window is open) is still found by an
// upload that lands meanwhile, so Undo restores it finished, not stuck uploading.
let setAside = () => null;
export function findSetAside(fn) {
  setAside = fn;
}

const findImage = (itemId, key) => noteImages(itemId).find((img) => img.key === key) || setAside(itemId, key) || null;

function setNoteImages(itemId, list) {
  if (itemId === CHAT_IMAGES) page.local.chat.images = list;
  else if (list.length) page.local.images[itemId] = list;
  else delete page.local.images[itemId];
}

// Where an attachment is deleted from. Documents have no `url`, so their
// route is built from the path, as uploadUrl does.
export const deleteUrl = (entry) => entry.url || "uploads/" + String(entry.path || "").split(/[\\/]/).pop();

// The files in a paste worth attaching: images and allowed documents. A paste
// with none of them is left to paste as text.
export function incomingFiles(list) {
  return Array.from(list || []).filter((f) => (f.type && f.type.startsWith("image/")) || docExt(f.name));
}

const notAllowedText = (name) => `"${name}" can't be attached: only images, text, code and PDF files.`;

const tooLargeText = (name) => `"${name}" is over ${formatBytes(MAX_DOC_BYTES)}.`;

async function uploadBlob(itemId, key, blob) {
  const img = findImage(itemId, key);
  if (!img) return;
  const isFile = attachmentKind(img) === "file";
  img.status = "uploading";
  saveNow();
  redraw();
  let body = null;
  let status = 0;
  try {
    const res = await fetch("upload", {
      method: "POST",
      headers: {
        "content-type": isFile ? "application/octet-stream" : "image/jpeg",
        "x-p2c-name": encodeURIComponent(img.name),
      },
      body: blob,
    });
    status = res.status;
    if (res.ok) body = await res.json();
  } catch {}
  const now = findImage(itemId, key);
  if (!now) {
    // Removed while it was on its way: the file it just made belongs to nobody.
    if (body && body.ok && body.id) fetch(deleteUrl(body), { method: "DELETE" }).catch(() => {});
    return;
  }
  if (body && body.ok) {
    Object.assign(now, { id: body.id, path: body.path, name: body.name, size: body.size, kind: body.kind, status: "ready" });
    if (body.url) now.url = body.url;
    retryBlobs.delete(key);
  } else if (isFile && (status === 415 || status === 413)) {
    // The server read the file and said no: Retry would only fail again.
    setNoteImages(itemId, noteImages(itemId).filter((x) => x.key !== key));
    retryBlobs.delete(key);
    tell(itemId, status === 413 ? tooLargeText(now.name) : notAllowedText(now.name), "warn");
  } else {
    now.status = "failed";
    retryBlobs.set(key, blob);
  }
  saveNow();
  redraw();
}

export async function attachFiles(itemId, files) {
  const given = Array.from(files || []);
  const { images, docs, refused } = sortAttachments(given);
  const chat = itemId === CHAT_IMAGES;
  const room = Math.max(0, (chat ? CHAT_MAX_ATTACHMENTS : MAX_ATTACHMENTS) - noteImages(itemId).length);
  const wanted = given.filter((f) => images.includes(f) || docs.includes(f));
  const taken = wanted.slice(0, room);
  // One banner at a time, so every refusal goes into it, each by name.
  const said = refused.map((r) => (r.reason === "too-large" ? tooLargeText(r.name) : notAllowedText(r.name)));
  if (taken.length < wanted.length)
    said.push(
      chat ? `Up to ${CHAT_MAX_ATTACHMENTS} attachments per question.` : `Up to ${MAX_ATTACHMENTS} attachments per note.`
    );
  if (chat) page.chatError = "";
  if (said.length) tell(itemId, said.join(" "), refused.length ? "warn" : "info");
  await Promise.all(
    taken.map(async (file) => {
      const key = crypto.randomUUID();
      if (docs.includes(file)) {
        setNoteImages(itemId, [
          ...noteImages(itemId),
          { key, kind: "file", name: file.name, size: file.size, status: "uploading" },
        ]);
        saveNow();
        redraw();
        await uploadBlob(itemId, key, file);
        return;
      }
      setNoteImages(itemId, [
        ...noteImages(itemId),
        { key, kind: "image", name: file.name || "pasted-image.png", status: "uploading" },
      ]);
      saveNow();
      redraw();
      let encoded;
      try {
        encoded = await reencode(file);
      } catch (err) {
        setNoteImages(itemId, noteImages(itemId).filter((img) => img.key !== key));
        saveNow();
        redraw();
        tell(itemId, err.message, "warn");
        return;
      }
      thumbs.set(key, encoded.thumb);
      await uploadBlob(itemId, key, encoded.blob);
    })
  );
}

export async function removeImage(itemId, key) {
  const img = findImage(itemId, key);
  setNoteImages(itemId, noteImages(itemId).filter((x) => x.key !== key));
  thumbs.delete(key);
  retryBlobs.delete(key);
  saveNow();
  redraw();
  // Errors are ignored: the 30-day sweep is the backstop.
  if (img && img.id) fetch(deleteUrl(img), { method: "DELETE" }).catch(() => {});
}

// Forgets pictures that were set aside by Clear once its Undo window closed:
// their thumbnails, retry blobs and the files on the server. `lists` is the
// page.local.images shape ({ itemId: [image] }). Errors are ignored: the
// 30-day sweep is the backstop.
export function purgeImages(lists) {
  for (const list of Object.values(lists || {})) {
    for (const img of list) {
      thumbs.delete(img.key);
      retryBlobs.delete(img.key);
      if (img && img.id) fetch(deleteUrl(img), { method: "DELETE" }).catch(() => {});
    }
  }
}

async function retryImage(itemId, key) {
  const blob = retryBlobs.get(key);
  if (blob) return uploadBlob(itemId, key, blob);
  await removeImage(itemId, key);
  tell(itemId, "Attach it again.", "info");
}

// Every note with something in it — text, attachments, or both — as
// { id, text, images, held }. `held` is a note with an image still uploading
// or failed: it stays drafted, and only it waits.
function draftedNotes() {
  const ids = new Set();
  for (const [key, text] of Object.entries(page.local.drafts)) {
    if (key.startsWith("thread-") && text && text.trim()) ids.add(key.slice(7));
  }
  for (const [id, list] of Object.entries(page.local.images || {})) if (list.length) ids.add(id);
  return [...ids].map((id) => {
    const imgs = noteImages(id);
    return {
      id,
      text: (page.local.drafts["thread-" + id] || "").trim(),
      images: imgs.filter((img) => img.status === "ready"),
      held: imgs.some((img) => img.status === "uploading" || img.status === "failed"),
    };
  });
}

export function pendingNotes() {
  return draftedNotes()
    .filter((n) => !n.held && (n.text || n.images.length))
    .map(({ id, text, images }) => ({ id, text, images }));
}

export function heldNotes() {
  return draftedNotes().filter((n) => n.held);
}

// A sent note's attachments: an image's thumbnail opens the picview like every
// other tray's (the refocus token is its URL, sent entries carrying no key), a
// document stays a link that opens in its own tab.
export function sentAttachments(note) {
  const entries = [
    ...(note.images || []).map((e) => ({ ...e, kind: "image" })),
    ...(note.files || []).map((e) => ({ ...e, kind: "file" })),
  ];
  if (!entries.length) return null;
  const slides = entries.filter((e) => e.kind === "image").map((e) => ({ url: uploadUrl(e), alt: e.name || "image" }));
  const tray = el("div", "attach-tray");
  for (const e of entries) {
    if (e.kind === "image") {
      const url = uploadUrl(e);
      const fig = el("figure", "attach-thumb is-ready");
      fig.dataset.key = url;
      const pic = el("img");
      pic.src = url;
      pic.alt = e.name || "image";
      const open = el("button", "attach-open");
      open.type = "button";
      open.appendChild(pic);
      open.addEventListener("click", () => openPicview(slides, slides.findIndex((s) => s.url === url), () => refocusThumb(url)));
      fig.appendChild(open);
      tray.appendChild(fig);
    } else {
      const a = el("a", "attach-link");
      a.href = uploadUrl(e);
      a.target = "_blank";
      a.rel = "noopener";
      a.title = e.name || "attachment";
      a.appendChild(docChip({ name: e.name || "file" }, "ready"));
      tray.appendChild(a);
    }
  }
  return tray;
}

/* ------------------------------------------------------------ picview */

// The page's one full-screen picture preview (the #picview dialog in
// index.html), opened from any thumbnail: the Notebook's strip, the note
// trays and sent pictures all land here. `slides` is the set it steps
// through as [{ url, alt }], `index` where it starts, and `restore` (a
// function, optional) gets the focus back when it closes.
let viewing = { list: [], index: -1, restore: null };
let picviewWired = false;

// Focus the open button of the thumbnail with this key again; whether found.
// The tray may have redrawn while the preview was up, so the lookup runs at
// close time, not from a held element. Exported for the trays uploads.js does
// not draw itself (sent Ask messages).
export function refocusThumb(key) {
  const btn = key && document.querySelector(`[data-key="${CSS.escape(key)}"] .attach-open`);
  if (!btn) return false;
  btn.focus();
  return true;
}

function picviewAt(index) {
  const { list } = viewing;
  const entry = list[index];
  viewing.index = index;
  const pic = document.getElementById("picview-img");
  pic.src = entry.url;
  pic.alt = entry.alt || "";
  document.getElementById("picview-count").textContent = `${index + 1} of ${list.length}`;
  document.getElementById("picview-prev").hidden = document.getElementById("picview-next").hidden = list.length < 2;
}

const picviewStep = (delta) => {
  const index = step(viewing.index, delta, viewing.list.length);
  if (index >= 0) picviewAt(index);
};

// Whether the pointer is off the picture and the buttons. The dialog fills the
// window, so lightDismiss() has no outside to see; the <img> box can be larger
// than what it draws (its top padding, object-fit), so measure the picture.
function offPicture(e) {
  if (e.target.closest("button")) return false;
  const pic = document.getElementById("picview-img");
  // One that failed to load holds nothing to protect.
  if (!pic.naturalWidth || !pic.naturalHeight) return true;
  const r = pic.getBoundingClientRect();
  const pad = parseFloat(getComputedStyle(pic).paddingTop) || 0;
  const height = r.height - pad;
  const scale = Math.min(r.width / pic.naturalWidth, height / pic.naturalHeight);
  return (
    Math.abs(e.clientX - (r.left + r.width / 2)) > (pic.naturalWidth * scale) / 2 + 1 ||
    Math.abs(e.clientY - (r.top + pad + height / 2)) > (pic.naturalHeight * scale) / 2 + 1
  );
}

// Bound on first use: the arrows and Esc (kept from whatever sits under the
// dialog, as the Notebook is), the close button, a click off the picture, and
// the focus restore.
function wirePicview() {
  if (picviewWired) return;
  picviewWired = true;
  const dlg = document.getElementById("picview");
  // The press as well as the release, so a drag off the picture keeps it up.
  let pressedOff = false;
  dlg.addEventListener("pointerdown", (e) => (pressedOff = offPicture(e)));
  dlg.addEventListener("click", (e) => {
    if (pressedOff && offPicture(e)) dlg.close();
    pressedOff = false;
  });
  document.getElementById("picview-prev").addEventListener("click", () => picviewStep(-1));
  document.getElementById("picview-next").addEventListener("click", () => picviewStep(1));
  document.getElementById("picview-close").addEventListener("click", () => dlg.close());
  dlg.addEventListener("keydown", (e) => {
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      picviewStep(e.key === "ArrowLeft" ? -1 : 1);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      dlg.close();
    }
  });
  dlg.addEventListener("close", () => {
    document.getElementById("picview-img").removeAttribute("src");
    const restore = viewing.restore;
    viewing = { list: [], index: -1, restore: null };
    if (restore) restore();
  });
}

export function openPicview(slides, index, restore) {
  const list = (Array.isArray(slides) ? slides : []).filter((s) => s && s.url);
  if (index < 0 || index >= list.length) return;
  wirePicview();
  viewing = { list, index, restore: typeof restore === "function" ? restore : null };
  picviewAt(index);
  const dlg = document.getElementById("picview");
  if (!dlg.open) dlg.showModal();
  document.getElementById("picview-close").focus();
}
