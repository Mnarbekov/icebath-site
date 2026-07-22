/**
 * Mask Painter - a reusable, hand-painting tool for the packed RGBA bath masks
 * consumed by water.ts. Lives inside the Water FX Lab as a second mode.
 *
 * THE MASK CONTRACT (must stay identical to water.ts):
 *   R = water        (apply ripple / caustics here)
 *   G = ice          (0 = none; the grey value is the per-cube phase seed)
 *   B = shine-allow  (a travelling specular sweep may catch here)
 *   A = protect      (255 = PROTECTED, no effect anywhere; effect *= 1 - A)
 * The exported PNG is straight-alpha (NOT premultiplied), pixel-aligned to the
 * still at native 1536 x 1024, and round-trips: dropping it back as the site
 * mask renders identically.
 *
 * We keep four independent 8-bit coverage buffers (one per channel) in native
 * image space. This side-steps every canvas premultiply pitfall: we compose
 * them into a straight-alpha RGBA buffer only at the moment we upload to the
 * shader (loadMaskFromPixels) or export (png.ts) - never through a 2D canvas.
 */

import type { WaterLayer } from './water';
import { encodeRGBAtoPNG } from './png';

export const MASK_W = 1536;
export const MASK_H = 1024;

export type BathId = 'open' | 'close';
export type ChannelId = 'protect' | 'water' | 'shine' | 'ice';

const CHANNELS: ChannelId[] = ['protect', 'water', 'shine', 'ice'];

// Distinct translucent overlay colours so coverage is legible while tracing.
const OVERLAY: Record<ChannelId, [number, number, number]> = {
  protect: [222, 64, 64], // red
  water: [58, 132, 224], // blue
  shine: [232, 210, 74], // yellow
  ice: [70, 200, 120], // green
};
const OVERLAY_ALPHA = 0.5; // at full coverage
const SURROUND: [number, number, number] = [201, 216, 226]; // #c9d8e2
const STILL_ALPHA = 0.45; // traced still visibility under the overlays

interface ChannelSet {
  protect: Uint8Array;
  water: Uint8Array;
  shine: Uint8Array;
  ice: Uint8Array;
}
interface BathState {
  ch: ChannelSet;
  stillRGBA: Uint8ClampedArray | null; // native still pixels (for tracing + interior)
  seeded: boolean;
  undo: { channel: ChannelId; buf: Uint8Array }[];
}

interface PainterDeps {
  water: WaterLayer;
  stills: Record<BathId, ImageBitmap>;
  getBath: () => BathId;
}

function newChannelSet(): ChannelSet {
  return {
    protect: new Uint8Array(MASK_W * MASK_H),
    water: new Uint8Array(MASK_W * MASK_H),
    shine: new Uint8Array(MASK_W * MASK_H),
    ice: new Uint8Array(MASK_W * MASK_H),
  };
}

export class MaskPainter {
  private deps: PainterDeps;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  // Native-resolution compositing surface (drawn scaled to the display canvas).
  private compose: HTMLCanvasElement;
  private composeCtx: CanvasRenderingContext2D;
  private composeData: ImageData;

  private states = new Map<BathId, BathState>();
  private active = false;

  // Painting state
  private activeChannel: ChannelId = 'protect';
  private brushSize = 90; // diameter in native px
  private hardness = 0.5; // 0 = soft, 1 = hard edge
  private erasing = false; // Erase toggle (right-drag also erases)
  private solo = false; // show only the active channel overlay
  private visible: Record<ChannelId, boolean> = { protect: true, water: true, shine: true, ice: true };

  private painting = false;
  private strokeButtonErase = false;
  private lastX = 0;
  private lastY = 0;
  private iceStrokeVal = 255;
  private cursorX = -1;
  private cursorY = -1;

  constructor(canvas: HTMLCanvasElement, deps: PainterDeps) {
    this.deps = deps;
    this.canvas = canvas;
    canvas.width = MASK_W;
    canvas.height = MASK_H;
    this.ctx = canvas.getContext('2d')!;

    this.compose = document.createElement('canvas');
    this.compose.width = MASK_W;
    this.compose.height = MASK_H;
    this.composeCtx = this.compose.getContext('2d')!;
    this.composeData = this.composeCtx.createImageData(MASK_W, MASK_H);

    this.bindPointer();
  }

  // ---- Public API (driven by lab.ts) --------------------------------------

  setActive(on: boolean): void {
    this.active = on;
    this.canvas.style.display = on ? 'block' : 'none';
    if (on) {
      this.ensureBath(this.deps.getBath());
      this.recomposeAll();
      this.draw();
    }
  }

  setBath(_bath: BathId): void {
    if (!this.active) return;
    this.ensureBath(this.deps.getBath());
    this.recomposeAll();
    this.draw();
  }

  setChannel(ch: ChannelId): void {
    this.activeChannel = ch;
  }
  setBrushSize(px: number): void {
    this.brushSize = px;
    this.draw();
  }
  setHardness(h: number): void {
    this.hardness = h;
  }
  setErase(on: boolean): void {
    this.erasing = on;
  }
  setSolo(on: boolean): void {
    this.solo = on;
    this.recomposeAll();
    this.draw();
  }
  setChannelVisible(ch: ChannelId, on: boolean): void {
    this.visible[ch] = on;
    this.recomposeAll();
    this.draw();
  }

  clearChannel(): void {
    const s = this.state();
    this.pushUndo();
    s.ch[this.activeChannel].fill(0);
    this.recomposeAll();
    this.draw();
    this.uploadPreview();
  }

  invertChannel(): void {
    const s = this.state();
    this.pushUndo();
    const buf = s.ch[this.activeChannel];
    for (let i = 0; i < buf.length; i++) buf[i] = 255 - buf[i];
    this.recomposeAll();
    this.draw();
    this.uploadPreview();
  }

  undo(): void {
    const s = this.state();
    const last = s.undo.pop();
    if (!last) return;
    s.ch[last.channel].set(last.buf);
    this.recomposeAll();
    this.draw();
    this.uploadPreview();
  }

  /** Seed the sensible defaults from the still's own alpha (oval interior). */
  seedDefaults(): void {
    const s = this.state();
    this.pushUndoAll();
    const still = s.stillRGBA;
    const { protect, water, shine, ice } = s.ch;
    ice.fill(0);
    for (let i = 0; i < MASK_W * MASK_H; i++) {
      const inside = still ? still[i * 4 + 3] > 128 : false;
      water[i] = inside ? 255 : 0;
      shine[i] = inside ? 255 : 0;
      protect[i] = inside ? 0 : 255; // protect the surround (rim tuned by hand)
    }
    s.seeded = true;
    this.recomposeAll();
    this.draw();
    this.uploadPreview();
  }

  /** Import the existing on-disk mask (Iris's version) into the four channels. */
  loadExisting(): boolean {
    const bath = this.deps.getBath();
    const read = this.deps.water.readMaskPixels(bath);
    if (!read) return false;
    const s = this.state();
    this.pushUndoAll();
    const { protect, water, shine, ice } = s.ch;
    const px = read.pixels;
    for (let i = 0; i < MASK_W * MASK_H; i++) {
      water[i] = px[i * 4];
      ice[i] = px[i * 4 + 1];
      shine[i] = px[i * 4 + 2];
      protect[i] = px[i * 4 + 3];
    }
    s.seeded = true;
    this.recomposeAll();
    this.draw();
    this.uploadPreview();
    return true;
  }

  /** Pack the four channels into a straight-alpha RGBA buffer (top-down). */
  private packMask(): Uint8Array {
    const s = this.state();
    const { protect, water, shine, ice } = s.ch;
    const out = new Uint8Array(MASK_W * MASK_H * 4);
    for (let i = 0; i < MASK_W * MASK_H; i++) {
      out[i * 4] = water[i];
      out[i * 4 + 1] = ice[i];
      out[i * 4 + 2] = shine[i];
      out[i * 4 + 3] = protect[i];
    }
    return out;
  }

  downloadMask(): string {
    const bath = this.deps.getBath();
    const blob = encodeRGBAtoPNG(MASK_W, MASK_H, this.packMask());
    const name = `bath-${bath}-mask.png`;
    triggerDownload(blob, name);
    return name;
  }

  downloadDebug(): string[] {
    const bath = this.deps.getBath();
    const s = this.state();
    const names: string[] = [];
    const map: Record<ChannelId, string> = {
      water: 'water',
      ice: 'ice',
      shine: 'shine',
      protect: 'protect',
    };
    for (const ch of CHANNELS) {
      const buf = s.ch[ch];
      const rgba = new Uint8Array(MASK_W * MASK_H * 4);
      for (let i = 0; i < buf.length; i++) {
        rgba[i * 4] = buf[i];
        rgba[i * 4 + 1] = buf[i];
        rgba[i * 4 + 2] = buf[i];
        rgba[i * 4 + 3] = 255;
      }
      const name = `bath-${bath}-${map[ch]}.png`;
      triggerDownload(encodeRGBAtoPNG(MASK_W, MASK_H, rgba), name);
      names.push(name);
    }
    return names;
  }

  // ---- State bootstrap ----------------------------------------------------

  private state(): BathState {
    return this.states.get(this.deps.getBath())!;
  }

  private ensureBath(bath: BathId): void {
    let s = this.states.get(bath);
    if (!s) {
      s = { ch: newChannelSet(), stillRGBA: null, seeded: false, undo: [] };
      s.stillRGBA = this.readStill(bath);
      this.states.set(bath, s);
    }
    // First time we open a bath, start from Iris's existing mask so Misha edits
    // rather than starts blank (falls back to computed defaults if unreadable).
    if (!s.seeded) {
      const read = this.deps.water.readMaskPixels(bath);
      if (read) {
        const { protect, water, shine, ice } = s.ch;
        const px = read.pixels;
        for (let i = 0; i < MASK_W * MASK_H; i++) {
          water[i] = px[i * 4];
          ice[i] = px[i * 4 + 1];
          shine[i] = px[i * 4 + 2];
          protect[i] = px[i * 4 + 3];
        }
      } else {
        this.seedDefaultsInto(s);
      }
      s.seeded = true;
    }
  }

  private seedDefaultsInto(s: BathState): void {
    const still = s.stillRGBA;
    const { protect, water, shine, ice } = s.ch;
    ice.fill(0);
    for (let i = 0; i < MASK_W * MASK_H; i++) {
      const inside = still ? still[i * 4 + 3] > 128 : false;
      water[i] = inside ? 255 : 0;
      shine[i] = inside ? 255 : 0;
      protect[i] = inside ? 0 : 255;
    }
  }

  private readStill(bath: BathId): Uint8ClampedArray | null {
    try {
      const c = document.createElement('canvas');
      c.width = MASK_W;
      c.height = MASK_H;
      const cx = c.getContext('2d')!;
      cx.drawImage(this.deps.stills[bath], 0, 0, MASK_W, MASK_H);
      return cx.getImageData(0, 0, MASK_W, MASK_H).data;
    } catch {
      return null;
    }
  }

  // ---- Undo ---------------------------------------------------------------

  private pushUndo(): void {
    const s = this.state();
    s.undo.push({ channel: this.activeChannel, buf: s.ch[this.activeChannel].slice() });
    if (s.undo.length > 12) s.undo.shift();
  }
  private pushUndoAll(): void {
    // For bulk ops we snapshot each channel so a single undo restores all four.
    const s = this.state();
    for (const ch of CHANNELS) {
      s.undo.push({ channel: ch, buf: s.ch[ch].slice() });
    }
    while (s.undo.length > 12) s.undo.shift();
  }

  // ---- Pointer + brush ----------------------------------------------------

  private bindPointer(): void {
    const c = this.canvas;
    c.addEventListener('contextmenu', (e) => e.preventDefault());
    c.addEventListener('pointerdown', (e) => {
      if (!this.active) return;
      c.setPointerCapture(e.pointerId);
      this.painting = true;
      this.strokeButtonErase = e.button === 2;
      this.iceStrokeVal = 96 + Math.floor(Math.random() * 160); // 96..255 per stroke
      this.pushUndo();
      const p = this.toNative(e);
      this.lastX = p.x;
      this.lastY = p.y;
      this.stamp(p.x, p.y);
    });
    c.addEventListener('pointermove', (e) => {
      if (!this.active) return;
      const p = this.toNative(e);
      this.cursorX = p.x;
      this.cursorY = p.y;
      if (this.painting) this.strokeTo(p.x, p.y);
      else this.draw();
    });
    const end = (e: PointerEvent) => {
      if (!this.painting) return;
      this.painting = false;
      try {
        c.releasePointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }
      this.uploadPreview(); // gate the shader preview on release
    };
    c.addEventListener('pointerup', end);
    c.addEventListener('pointercancel', end);
    c.addEventListener('pointerleave', () => {
      this.cursorX = -1;
      this.cursorY = -1;
      if (!this.painting) this.draw();
    });
  }

  private toNative(e: PointerEvent): { x: number; y: number } {
    const r = this.canvas.getBoundingClientRect();
    return {
      x: ((e.clientX - r.left) / r.width) * MASK_W,
      y: ((e.clientY - r.top) / r.height) * MASK_H,
    };
  }

  /** Draw dabs along the segment so fast drags leave no gaps. */
  private strokeTo(x: number, y: number): void {
    const dx = x - this.lastX;
    const dy = y - this.lastY;
    const dist = Math.hypot(dx, dy);
    const spacing = Math.max(1.5, (this.brushSize / 2) * 0.3);
    const steps = Math.max(1, Math.floor(dist / spacing));
    for (let i = 1; i <= steps; i++) {
      this.stamp(this.lastX + (dx * i) / steps, this.lastY + (dy * i) / steps);
    }
    this.lastX = x;
    this.lastY = y;
  }

  /** Rasterize one soft brush dab into the active channel buffer. */
  private stamp(cx: number, cy: number): void {
    const s = this.state();
    const buf = s.ch[this.activeChannel];
    const radius = this.brushSize / 2;
    const erase = this.erasing || this.strokeButtonErase;
    const isIce = this.activeChannel === 'ice';
    const val = isIce ? this.iceStrokeVal : 255;

    const x0 = Math.max(0, Math.floor(cx - radius));
    const x1 = Math.min(MASK_W - 1, Math.ceil(cx + radius));
    const y0 = Math.max(0, Math.floor(cy - radius));
    const y1 = Math.min(MASK_H - 1, Math.ceil(cy + radius));
    const hard = Math.min(0.98, this.hardness);

    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const d = Math.hypot(x - cx, y - cy) / radius;
        if (d > 1) continue;
        // 1 inside the hard plateau, feathering to 0 at the rim.
        const cov = 1 - smoothstep(hard, 1, d);
        if (cov <= 0) continue;
        const i = y * MASK_W + x;
        if (erase) {
          buf[i] = Math.round(buf[i] * (1 - cov));
        } else {
          buf[i] = Math.max(buf[i], Math.round(cov * val));
        }
      }
    }
    this.recomposeRegion(x0, y0, x1 - x0 + 1, y1 - y0 + 1);
    this.draw();
  }

  // ---- Compose + draw -----------------------------------------------------

  private recomposeAll(): void {
    this.recomposeRegion(0, 0, MASK_W, MASK_H);
  }

  /** Recompute the traced-still + coloured-overlay preview inside a region. */
  private recomposeRegion(rx: number, ry: number, rw: number, rh: number): void {
    const s = this.state();
    const still = s.stillRGBA;
    const data = this.composeData.data;
    const chans: { buf: Uint8Array; col: [number, number, number] }[] = [];
    for (const ch of CHANNELS) {
      if (this.solo ? ch === this.activeChannel : this.visible[ch]) {
        chans.push({ buf: s.ch[ch], col: OVERLAY[ch] });
      }
    }
    for (let y = ry; y < ry + rh; y++) {
      for (let x = rx; x < rx + rw; x++) {
        const i = y * MASK_W + x;
        let r = SURROUND[0];
        let g = SURROUND[1];
        let b = SURROUND[2];
        if (still) {
          const sa = (still[i * 4 + 3] / 255) * STILL_ALPHA;
          if (sa > 0) {
            r = still[i * 4] * sa + r * (1 - sa);
            g = still[i * 4 + 1] * sa + g * (1 - sa);
            b = still[i * 4 + 2] * sa + b * (1 - sa);
          }
        }
        for (let k = 0; k < chans.length; k++) {
          const cov = (chans[k].buf[i] / 255) * OVERLAY_ALPHA;
          if (cov <= 0) continue;
          const col = chans[k].col;
          r = col[0] * cov + r * (1 - cov);
          g = col[1] * cov + g * (1 - cov);
          b = col[2] * cov + b * (1 - cov);
        }
        const o = i * 4;
        data[o] = r;
        data[o + 1] = g;
        data[o + 2] = b;
        data[o + 3] = 255;
      }
    }
    this.composeCtx.putImageData(this.composeData, 0, 0, rx, ry, rw, rh);
  }

  private draw(): void {
    const ctx = this.ctx;
    ctx.clearRect(0, 0, MASK_W, MASK_H);
    ctx.drawImage(this.compose, 0, 0);
    // Brush-size cursor ring (native px).
    if (this.cursorX >= 0 && this.active) {
      ctx.save();
      ctx.lineWidth = 2;
      ctx.strokeStyle = this.erasing ? 'rgba(255,120,120,0.95)' : 'rgba(20,30,40,0.85)';
      ctx.beginPath();
      ctx.arc(this.cursorX, this.cursorY, this.brushSize / 2, 0, Math.PI * 2);
      ctx.stroke();
      ctx.strokeStyle = 'rgba(255,255,255,0.6)';
      ctx.beginPath();
      ctx.arc(this.cursorX, this.cursorY, this.brushSize / 2 + 1.5, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }
  }

  private uploadPreview(): void {
    this.deps.water.loadMaskFromPixels(this.deps.getBath(), MASK_W, MASK_H, this.packMask());
  }
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0 || 1e-6)));
  return t * t * (3 - 2 * t);
}

function triggerDownload(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
