/**
 * Mask Painter (simplified, one-brush) - hand-fix the packed RGBA bath mask that
 * water.ts consumes, by painting a SINGLE red "protect / dry" layer.
 *
 * WORKFLOW: the whole oval interior starts WATER-ACTIVE (effect runs everywhere
 * inside the bath). Only the surround + rim (outside the oval) is protected by
 * default. Misha simply paints red over the parts where the girl is ABOVE the
 * water (face, head, dry limbs breaking the surface). That is the entire tool.
 *
 * We keep ONE 8-bit "paint" buffer in native 1536 x 1024 space plus an interior
 * flag derived from the still's own alpha (the transparent PNG's oval). The four
 * shader channels are DERIVED automatically at upload/export time:
 *   A (protect) = outside-oval  OR  painted-red
 *   R (water)   = inside-oval AND not painted   (= 255 - paint, inside only)
 *   B (shine)   = same as R (mirrored)
 *   G (ice)     = 0 (empty; the still's baked cubes read fine without a bob)
 *
 * The packed mask is straight-alpha (NOT premultiplied) so R/B survive where
 * A = 0 - the water we animate. Export goes through png.ts, never a 2D canvas.
 */

import type { WaterLayer } from './water';
import { encodeRGBAtoPNG } from './png';

export const MASK_W = 1536;
export const MASK_H = 1024;

export type BathId = 'open' | 'close';

const PROTECT_COLOR: [number, number, number] = [222, 64, 64]; // red overlay
const SURROUND: [number, number, number] = [201, 216, 226]; // #c9d8e2
const STILL_ALPHA = 0.45; // traced still visibility
const SURROUND_TINT = 0.22; // faint red over the always-protected surround
const PAINT_TINT = 0.55; // stronger red for hand-painted protect

interface BathState {
  paint: Uint8Array; // hand-painted protect coverage, inside the oval
  interior: Uint8Array; // 255 = inside the oval (from still alpha)
  stillRGBA: Uint8ClampedArray | null;
  ready: boolean;
  undo: Uint8Array[];
}

interface PainterDeps {
  water: WaterLayer;
  stills: Record<BathId, ImageBitmap>;
  getBath: () => BathId;
}

export class MaskPainter {
  private deps: PainterDeps;
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private compose: HTMLCanvasElement;
  private composeCtx: CanvasRenderingContext2D;
  private composeData: ImageData;

  private states = new Map<BathId, BathState>();
  private active = false;

  private brushSize = 90; // diameter in native px
  private hardness = 0.5;
  private erasing = false;

  private painting = false;
  private strokeButtonErase = false;
  private lastX = 0;
  private lastY = 0;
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

  // ---- Public API ---------------------------------------------------------

  setActive(on: boolean): void {
    this.active = on;
    this.canvas.style.display = on ? 'block' : 'none';
    if (on) {
      this.ensureBath(this.deps.getBath());
      this.recomposeAll();
      this.draw();
      this.uploadPreview();
    }
  }

  setBath(_bath: BathId): void {
    if (!this.active) return;
    this.ensureBath(this.deps.getBath());
    this.recomposeAll();
    this.draw();
    this.uploadPreview();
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

  undo(): void {
    const s = this.state();
    const last = s.undo.pop();
    if (!last) return;
    s.paint.set(last);
    this.recomposeAll();
    this.draw();
    this.uploadPreview();
  }

  /** Reset the painted layer -> default full-water bath (surround protected). */
  reset(): void {
    const s = this.state();
    this.pushUndo();
    s.paint.fill(0);
    this.recomposeAll();
    this.draw();
    this.uploadPreview();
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
    const packed = this.packMask();
    const names: string[] = [];
    const chans: { idx: number; suffix: string }[] = [
      { idx: 0, suffix: 'water' },
      { idx: 2, suffix: 'shine' },
      { idx: 3, suffix: 'protect' },
    ];
    for (const c of chans) {
      const rgba = new Uint8Array(MASK_W * MASK_H * 4);
      for (let i = 0; i < MASK_W * MASK_H; i++) {
        const v = packed[i * 4 + c.idx];
        rgba[i * 4] = v;
        rgba[i * 4 + 1] = v;
        rgba[i * 4 + 2] = v;
        rgba[i * 4 + 3] = 255;
      }
      const name = `bath-${bath}-${c.suffix}.png`;
      triggerDownload(encodeRGBAtoPNG(MASK_W, MASK_H, rgba), name);
      names.push(name);
    }
    return names;
  }

  // ---- Channel derivation -------------------------------------------------

  /** Derive the packed straight-alpha RGBA mask from the single paint layer. */
  private packMask(): Uint8Array {
    const s = this.state();
    const out = new Uint8Array(MASK_W * MASK_H * 4);
    for (let i = 0; i < MASK_W * MASK_H; i++) {
      const inside = s.interior[i] > 0;
      const pnt = s.paint[i];
      const water = inside ? 255 - pnt : 0; // interior minus painted
      const protect = inside ? pnt : 255; // surround always protected
      out[i * 4] = water; // R water
      out[i * 4 + 1] = 0; // G ice (empty)
      out[i * 4 + 2] = water; // B shine mirrors water
      out[i * 4 + 3] = protect; // A protect
    }
    return out;
  }

  // ---- State bootstrap ----------------------------------------------------

  private state(): BathState {
    return this.states.get(this.deps.getBath())!;
  }

  private ensureBath(bath: BathId): void {
    let s = this.states.get(bath);
    if (!s) {
      const stillRGBA = this.readStill(bath);
      const interior = new Uint8Array(MASK_W * MASK_H);
      for (let i = 0; i < interior.length; i++) {
        interior[i] = stillRGBA && stillRGBA[i * 4 + 3] > 128 ? 255 : 0;
      }
      s = { paint: new Uint8Array(MASK_W * MASK_H), interior, stillRGBA, ready: true, undo: [] };
      this.states.set(bath, s);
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
    s.undo.push(s.paint.slice());
    if (s.undo.length > 16) s.undo.shift();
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
      this.uploadPreview();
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

  /** Rasterize one soft brush dab into the paint layer. */
  private stamp(cx: number, cy: number): void {
    const s = this.state();
    const buf = s.paint;
    const radius = this.brushSize / 2;
    const erase = this.erasing || this.strokeButtonErase;

    const x0 = Math.max(0, Math.floor(cx - radius));
    const x1 = Math.min(MASK_W - 1, Math.ceil(cx + radius));
    const y0 = Math.max(0, Math.floor(cy - radius));
    const y1 = Math.min(MASK_H - 1, Math.ceil(cy + radius));
    const hard = Math.min(0.98, this.hardness);

    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const d = Math.hypot(x - cx, y - cy) / radius;
        if (d > 1) continue;
        const cov = 1 - smoothstep(hard, 1, d);
        if (cov <= 0) continue;
        const i = y * MASK_W + x;
        if (erase) {
          buf[i] = Math.round(buf[i] * (1 - cov));
        } else {
          buf[i] = Math.max(buf[i], Math.round(cov * 255));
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

  private recomposeRegion(rx: number, ry: number, rw: number, rh: number): void {
    const s = this.state();
    const still = s.stillRGBA;
    const data = this.composeData.data;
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
        // Faint red over the always-protected surround (outside the oval).
        if (s.interior[i] === 0) {
          r = PROTECT_COLOR[0] * SURROUND_TINT + r * (1 - SURROUND_TINT);
          g = PROTECT_COLOR[1] * SURROUND_TINT + g * (1 - SURROUND_TINT);
          b = PROTECT_COLOR[2] * SURROUND_TINT + b * (1 - SURROUND_TINT);
        }
        // Hand-painted protect (stronger red).
        const cov = (s.paint[i] / 255) * PAINT_TINT;
        if (cov > 0) {
          r = PROTECT_COLOR[0] * cov + r * (1 - cov);
          g = PROTECT_COLOR[1] * cov + g * (1 - cov);
          b = PROTECT_COLOR[2] * cov + b * (1 - cov);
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
