/**
 * EPHERA — Black out and crop, before a photo is sent (Stage 40).
 *
 * Boxes are solid black and are drawn into the pixels of a new image: unlike a blur, there
 * is nothing under them left to bring back. The new image is drawn on a canvas, which keeps
 * none of the original's hidden details. All of it happens on this device.
 *
 * Rectangles are kept in the photo's own pixels, upright as it is seen, whatever size it is
 * shown at; the picture on screen is only a view of them.
 */

// Photos a browser can open and this can write back: PNG stays PNG, for its transparency.
export const EDITABLE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/avif', 'image/heic', 'image/heif']);
export const SMALLER_SIDE = 2048;
const JPEG_QUALITY = 0.9;
const VIEW_SIDE = 1600;

export function editable(file) {
  return !!file && EDITABLE_TYPES.has(String(file.type || '').toLowerCase());
}

function clampRect(a, b, width, height) {
  const x0 = Math.max(0, Math.min(a.x, b.x));
  const y0 = Math.max(0, Math.min(a.y, b.y));
  const x1 = Math.min(width, Math.max(a.x, b.x));
  const y1 = Math.min(height, Math.max(a.y, b.y));
  return { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
}

/**
 * Whether this browser hands back what a page draws (Stage 46). Tor Browser, and Firefox when
 * told to resist fingerprinting, give a blank picture instead unless the person allows it,
 * and a photo made from one would go out blank. The slight noise Firefox's own protection
 * adds does not count against it.
 */
export function canvasReadsBack() {
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 2;
    canvas.height = 1;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#ff0000';
    ctx.fillRect(0, 0, 1, 1);
    ctx.fillStyle = '#0000ff';
    ctx.fillRect(1, 0, 1, 1);
    const [r0, g0, b0, , r1, g1, b1] = ctx.getImageData(0, 0, 2, 1).data;
    return r0 > 200 && g0 < 60 && b0 < 60 && r1 < 60 && g1 < 60 && b1 > 200;
  } catch {
    return false;
  }
}

/**
 * The photo as it will be sent: `boxes` blacked out, cut to `crop`, at most `maxSide`
 * pixels on its longer side. Resolves to a File, or null if the browser could not write it.
 */
export async function renderPhoto(bitmap, { boxes = [], crop = null, maxSide = 0, name = 'photo.jpg', type = 'image/jpeg' } = {}) {
  const area = crop || { x: 0, y: 0, w: bitmap.width, h: bitmap.height };
  const scale = maxSide > 0 ? Math.min(1, maxSide / Math.max(area.w, area.h)) : 1;
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(area.w * scale));
  canvas.height = Math.max(1, Math.round(area.h * scale));
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, area.x, area.y, area.w, area.h, 0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#000';
  for (const box of boxes) {
    // Whole pixels, rounded outwards: no half-covered edge.
    const x0 = Math.floor((box.x - area.x) * scale);
    const y0 = Math.floor((box.y - area.y) * scale);
    const x1 = Math.ceil((box.x + box.w - area.x) * scale);
    const y1 = Math.ceil((box.y + box.h - area.y) * scale);
    ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
  }
  const outType = type === 'image/png' ? 'image/png' : 'image/jpeg';
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, outType, JPEG_QUALITY));
  canvas.width = 0;
  if (!blob) return null;
  const stem = String(name).replace(/\.[^.]*$/, '') || 'photo';
  return new File([blob], `${stem}.${outType === 'image/png' ? 'png' : 'jpg'}`, { type: outType });
}

/**
 * The dialog in index.html (#editor-view). `edit(files)` shows them one at a time and
 * resolves to a Map from each changed file to its new one, empty if nothing changed or the
 * dialog was cancelled.
 */
export class PhotoEditor {
  constructor(root, { onState = () => {} } = {}) {
    const $ = (id) => root.querySelector(`#${id}`);
    this.root = root;
    this.onState = onState;
    this.canvas = $('editor-canvas');
    this.ctx = this.canvas.getContext('2d');
    this.countEl = $('editor-count');
    this.hintEl = $('editor-hint');
    this.undoBtn = $('editor-undo');
    this.prevBtn = $('editor-prev');
    this.nextBtn = $('editor-next');
    this.doneBtn = $('editor-done');
    this.cancelBtn = $('editor-cancel');
    this.smallerInput = $('editor-smaller');
    this.tools = Array.from(root.querySelectorAll('input[name="editor-tool"]'));
    this.items = [];
    this.index = 0;
    this.bitmap = null;
    this.drag = null;
    this.finish = null;
    this.turn = 0;
    this.opener = null;

    this.undoBtn.onclick = () => {
      this.item.actions.pop();
      this.draw();
    };
    this.prevBtn.onclick = () => this.go(this.index - 1);
    this.nextBtn.onclick = () => this.go(this.index + 1);
    this.doneBtn.onclick = () => this.done();
    this.cancelBtn.onclick = () => this.end(new Map());
    for (const input of this.tools) input.onchange = () => this.draw();
    root.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        // This Esc closes the editor; it is not a quick exit.
        event.preventDefault();
        this.end(new Map());
      } else if ((event.key === 'z' || event.key === 'Z') && (event.ctrlKey || event.metaKey) && this.item && this.item.actions.length) {
        event.preventDefault();
        this.undoBtn.click();
      }
    });
    root.addEventListener('cancel', (event) => {
      event.preventDefault();
      this.end(new Map());
    });

    const canvas = this.canvas;
    canvas.addEventListener('pointerdown', (event) => {
      if (!this.bitmap || event.button !== 0) return;
      event.preventDefault();
      canvas.setPointerCapture(event.pointerId);
      const at = this.pointAt(event);
      this.drag = { from: at, to: at };
    });
    canvas.addEventListener('pointermove', (event) => {
      if (!this.drag) return;
      this.drag.to = this.pointAt(event);
      this.draw();
    });
    const release = (event, keep) => {
      if (!this.drag) return;
      const rect = clampRect(this.drag.from, this.drag.to, this.bitmap.width, this.bitmap.height);
      this.drag = null;
      // Big enough to have meant it: a few pixels on screen, whatever the photo's size.
      const least = (6 * this.bitmap.width) / Math.max(1, canvas.getBoundingClientRect().width);
      const drawn = keep && rect.w >= least && rect.h >= least;
      if (drawn) this.item.actions.push({ tool: this.tool, rect });
      this.draw();
      if (drawn) this.onState('drawn');
    };
    canvas.addEventListener('pointerup', (event) => release(event, true));
    canvas.addEventListener('pointercancel', (event) => release(event, false));
  }

  get item() {
    return this.items[this.index];
  }

  get tool() {
    const checked = this.tools.find((input) => input.checked);
    return checked ? checked.value : 'box';
  }

  get isOpen() {
    return this.root.open;
  }

  edit(files, opener) {
    if (this.isOpen) this.end(new Map());
    this.items = files.map((file) => ({ file, actions: [] }));
    this.index = 0;
    this.opener = opener || null;
    this.smallerInput.checked = false;
    for (const input of this.tools) input.checked = input.value === 'box';
    this.root.showModal();
    const result = new Promise((resolve) => { this.finish = resolve; });
    this.go(0);
    return result;
  }

  async go(index) {
    if (index < 0 || index >= this.items.length) return;
    const turn = ++this.turn;
    this.index = index;
    this.drag = null;
    if (this.bitmap) this.bitmap.close();
    this.bitmap = null;
    this.draw();
    const { file } = this.item;
    const many = this.items.length > 1;
    this.countEl.textContent = many ? `${file.name} · ${index + 1} of ${this.items.length}` : file.name;
    this.prevBtn.hidden = !many;
    this.nextBtn.hidden = !many;
    this.prevBtn.disabled = index === 0;
    this.nextBtn.disabled = index === this.items.length - 1;
    let bitmap = null;
    try {
      bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
    } catch {}
    if (turn !== this.turn) {
      if (bitmap) bitmap.close();
      return;
    }
    this.bitmap = bitmap;
    this.item.failed = !bitmap;
    this.draw();
    this.onState(bitmap ? 'shown' : 'unreadable');
  }

  pointAt(event) {
    const box = this.canvas.getBoundingClientRect();
    return {
      x: ((event.clientX - box.left) / Math.max(1, box.width)) * this.bitmap.width,
      y: ((event.clientY - box.top) / Math.max(1, box.height)) * this.bitmap.height,
    };
  }

  // The crop is the last one drawn; every box stays, whatever the crop.
  static settle(actions) {
    let crop = null;
    const boxes = [];
    for (const { tool, rect } of actions) {
      if (tool === 'crop') crop = rect;
      else boxes.push(rect);
    }
    return { crop, boxes };
  }

  draw() {
    const { canvas, ctx, bitmap } = this;
    const item = this.item;
    this.undoBtn.disabled = !item || !item.actions.length;
    if (!bitmap) {
      canvas.width = 1;
      canvas.height = 1;
      canvas.hidden = true;
      this.hintEl.textContent = item && item.failed
        ? 'This browser cannot open this photo for editing. It is sent as it is.'
        : 'Opening…';
      return;
    }
    canvas.hidden = false;
    const scale = Math.min(1, VIEW_SIDE / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    ctx.drawImage(bitmap, 0, 0, width, height);
    const actions = this.drag
      ? [...item.actions, { tool: this.tool, rect: clampRect(this.drag.from, this.drag.to, bitmap.width, bitmap.height) }]
      : item.actions;
    const { crop, boxes } = PhotoEditor.settle(actions);
    ctx.fillStyle = '#000';
    for (const b of boxes) ctx.fillRect(b.x * scale, b.y * scale, b.w * scale, b.h * scale);
    if (crop) {
      // What is cut away, dimmed; what is kept, framed.
      ctx.save();
      ctx.fillStyle = 'rgba(0, 0, 0, 0.6)';
      ctx.beginPath();
      ctx.rect(0, 0, width, height);
      ctx.rect(crop.x * scale, crop.y * scale, crop.w * scale, crop.h * scale);
      ctx.fill('evenodd');
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = Math.max(1, width / 600);
      ctx.setLineDash([ctx.lineWidth * 6, ctx.lineWidth * 4]);
      ctx.strokeRect(crop.x * scale, crop.y * scale, crop.w * scale, crop.h * scale);
      ctx.restore();
    }
    this.hintEl.textContent = this.tool === 'crop'
      ? 'Drag to choose what to keep. Drag again to change it; Undo takes it back.'
      : 'Drag over what to hide: a face, a name, a number. Solid black, so unlike a blur nothing under it can be brought back.';
  }

  async done() {
    const smaller = this.smallerInput.checked;
    const changed = new Map();
    this.doneBtn.disabled = true;
    for (const item of this.items) {
      if (item.failed || (!item.actions.length && !smaller)) continue;
      let bitmap = null;
      try {
        bitmap = await createImageBitmap(item.file, { imageOrientation: 'from-image' });
        const { crop, boxes } = PhotoEditor.settle(item.actions);
        const file = await renderPhoto(bitmap, {
          boxes,
          crop,
          maxSide: smaller ? SMALLER_SIDE : 0,
          name: item.file.name,
          type: item.file.type,
        });
        if (file) changed.set(item.file, file);
      } catch {} finally {
        if (bitmap) bitmap.close();
      }
    }
    this.doneBtn.disabled = false;
    this.end(changed);
  }

  end(changed) {
    if (!this.isOpen) return;
    this.turn += 1;
    this.root.close();
    if (this.bitmap) this.bitmap.close();
    this.bitmap = null;
    this.items = [];
    this.canvas.width = 1;
    this.canvas.height = 1;
    const finish = this.finish;
    this.finish = null;
    if (finish) finish(changed);
    this.onState('closed');
    if (this.opener && this.opener.isConnected) this.opener.focus();
  }
}
