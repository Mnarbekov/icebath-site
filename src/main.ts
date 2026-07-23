import './style.css';
import Lenis from 'lenis';
import { Timeline, type Manifest, type RenderInstruction } from './timeline';
import { WaterLayer } from './water';

// Every refresh/load starts at the TOP on the opening bath - never wherever the
// user left off. Set manual scroll restoration as early as possible (before the
// browser restores the saved position) and force the top on load AND on pageshow
// (covers bfcache back/forward restores). scrollProgress is derived from scroll
// position, so resetting to 0 also resets the cinematic to the opening state.
if ('scrollRestoration' in history) history.scrollRestoration = 'manual';
function forceTop(): void {
  window.scrollTo(0, 0);
}
forceTop();
window.addEventListener('load', forceTop);
window.addEventListener('pageshow', forceTop);

/**
 * Into the Ice - full scroll cinematic orchestrator.
 *
 * Layers (bottom -> top): a 2D <canvas> frame sequence + a WebGL water layer used
 * for the two live bookends (opening empty bath, closing girl-in-bath). Both live
 * inside a centered ~70% panel; the surrounding margin is a solid color that
 * shifts with scroll (Timeline.surroundColor, OKLab). One global scroll progress
 * g in [0,1] across the pinned .scene drives everything, read on rAF - never in
 * the scroll handler.
 */

const isMobile = window.matchMedia('(max-width: 768px)').matches;
const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const variant = isMobile ? 'mobile' : 'desktop';
const dprCap = isMobile ? 1.5 : 2;
const REDUCED_FRAME_STEP = 4; // reduced-motion: snap to every Nth key pose
const LOOP_FPS = 12; // auto-play pulse loops (brain/circulation) - calm cadence
const NERVE_LUMINANCE_THRESHOLD = 224;
const NERVE_ERODE_MIN_NEIGHBORS = 5;

const frameCanvas = document.getElementById('frame-canvas') as HTMLCanvasElement;
// alpha:true so the transparent bath bookends let the scroll-driven surround
// color show through the panel corners (no grey rectangle). Opaque frames still
// fill the panel completely via cover-fit.
const ctx = frameCanvas.getContext('2d', { alpha: true })!;
const glCanvas = document.getElementById('gl-canvas') as HTMLCanvasElement;
const nerveCanvas = document.getElementById('nerve-canvas') as HTMLCanvasElement;
const nerveCtx = nerveCanvas.getContext('2d', { alpha: true })!;
const panelEl = document.getElementById('panel')!;
const stickyEl = document.getElementById('sticky')!;
const sceneEl = document.getElementById('scene')!;
const loadingEl = document.getElementById('loading')!;
const loadingFill = document.getElementById('loading-fill')!;
const loadingText = document.getElementById('loading-text')!;
const calloutEl = document.getElementById('callout')!;
const calloutTextEl = document.getElementById('callout-text')!;

// Subtle scroll-affordance overlays.
const autoscrollBtn = document.getElementById('autoscroll') as HTMLButtonElement;
const autoscrollIcon = autoscrollBtn.querySelector('.as-icon')!;
const autoscrollLabel = autoscrollBtn.querySelector('.as-label')!;
const jumpinEl = document.getElementById('jumpin')!;
const stillnessEl = document.getElementById('stillness')!;
const bylineEl = document.getElementById('byline')!;
const scrollhintEl = document.getElementById('scrollhint')!;

// Sound toggle (reuses the autoscroll ghost-button chrome).
const soundToggleBtn = document.getElementById('soundtoggle') as HTMLButtonElement;
const soundToggleIcon = soundToggleBtn.querySelector('.as-icon')!;

// ---- Audio: the plunge sting ----------------------------------------------
// Two one-shot clips, preloaded once. When the plunge frame crosses 42 (the
// moment she hits the water) on a downward scroll we play the splash; when the
// splash ENDS we play the muffled underwater bed (which self-fades). Never on
// page load. Because the trigger is scroll-driven and a wheel/trackpad scroll
// does NOT grant a user activation, we ARM the clips on the first real gesture
// (see primeAudio) so the later scroll-triggered play() is allowed. play() is
// wrapped in .catch to swallow any autoplay-policy rejection silently.
const WATER_HIT_FRAME = 42; // the moment she breaks the surface
const WATER_RESET_FRAME = 36; // scroll back below this to re-arm the sting
const splashAudio = new Audio('/audio/splash.mp3');
splashAudio.preload = 'auto';
splashAudio.volume = 0.9;
const underwaterAudio = new Audio('/audio/underwater.mp3');
underwaterAudio.preload = 'auto';
underwaterAudio.volume = 0.7;
// Splash, THEN muffled underwater (the underwater clip fades out on its own).
splashAudio.onended = () => {
  if (!soundOn) return;
  underwaterAudio.currentTime = 0;
  underwaterAudio.play().catch(() => {});
};
let soundOn = localStorage.getItem('icebath.sound') !== '0'; // default ON

// Autoplay unlock: browsers block programmatic audio until the document has had a
// real user gesture (a wheel/trackpad scroll does NOT count). The plunge sting is
// scroll-triggered, so without this the first descent is silent until the user
// clicks/taps something. On the first genuine gesture we arm both clips (muted
// play -> pause) so the later scroll-driven play() is permitted. We only latch as
// primed when playback actually unlocks (a wheel event may still be rejected).
let audioPrimed = false;
const PRIME_EVENTS = ['pointerdown', 'touchstart', 'keydown', 'click', 'wheel'];
function armClip(a: HTMLAudioElement): Promise<void> {
  a.muted = true;
  return a.play().then(() => {
    a.pause();
    a.currentTime = 0;
    a.muted = false;
  });
}
function primeAudio(): void {
  if (audioPrimed) return;
  armClip(splashAudio)
    .then(() => armClip(underwaterAudio).catch(() => {}))
    .then(() => {
      audioPrimed = true;
      for (const e of PRIME_EVENTS) window.removeEventListener(e, primeAudio);
    })
    .catch(() => {
      splashAudio.muted = false; // gesture didn't unlock (e.g. wheel); keep listening
    });
}
for (const e of PRIME_EVENTS) window.addEventListener(e, primeAudio, { passive: true });
let waterSoundFired = false; // one-shot latch per descent
let prevFrame: number | null = null; // logical target frame from the last tick

const frames: (ImageBitmap | undefined)[] = [];
const baths: Record<string, ImageBitmap> = {};
let sideBath: ImageBitmap | null = null; // F2: side-view bath cutout (opening move)
let turningBath: ImageBitmap | null = null; // aerial-oblique bath cutout (F1 -> F2 rotation)
let skyBackdrop: ImageBitmap | null = null; // opaque sky behind the parked bath (F2 -> F3)
let manifest: Manifest;
let timeline: Timeline;
let water: WaterLayer | null = null;
let nerveLayer: NerveLayer | null = null;
let framesReady = false;
let scrollProgress = 0;
let lenis: Lenis | null = null;
const startTime = performance.now();

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function framePath(index: number): string {
  return (
    '/' +
    manifest.framePath
      .replace('{variant}', variant)
      .replace(/\{index:0(\d+)d\}/, (_m, w: string) => String(index).padStart(Number(w), '0'))
  );
}

async function fetchBitmap(url: string): Promise<ImageBitmap> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url} -> ${r.status}`);
  return createImageBitmap(await r.blob());
}

/** Decode a mask PNG with NO alpha premultiply and NO color conversion, so the
 *  packed RGB channels survive where A = 0 (the water/ice we animate). */
async function fetchMaskBitmap(url: string): Promise<ImageBitmap> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url} -> ${r.status}`);
  return createImageBitmap(await r.blob(), {
    premultiplyAlpha: 'none',
    colorSpaceConversion: 'none',
  });
}

interface SignalDot {
  x: number;
  y: number;
  dir: 1 | -1;
  speed: number;
  core: number;
  glow: number;
  phase: number;
}

class NerveLayer {
  private maskCanvas = document.createElement('canvas');
  private maskCtx = this.maskCanvas.getContext('2d', { willReadFrequently: true })!;
  private signalCanvas = document.createElement('canvas');
  private signalCtx = this.signalCanvas.getContext('2d')!;
  private pixels!: Uint8ClampedArray;
  private points: { x: number; y: number }[] = [];
  private dots: SignalDot[] = [];
  private w = 1;
  private h = 1;
  private lastMs = performance.now();

  constructor(mask: ImageBitmap) {
    this.w = mask.width;
    this.h = mask.height;
    this.maskCanvas.width = this.w;
    this.maskCanvas.height = this.h;
    this.maskCtx.drawImage(mask, 0, 0);
    const imageData = this.maskCtx.getImageData(0, 0, this.w, this.h);
    const source = new Uint8ClampedArray(imageData.data);
    const keep = new Uint8Array(this.w * this.h);
    for (let y = 1; y < this.h - 1; y++) {
      for (let x = 1; x < this.w - 1; x++) {
        const idx = y * this.w + x;
        const p = idx * 4;
        const lum = Math.max(source[p], source[p + 1], source[p + 2]);
        if (lum < NERVE_LUMINANCE_THRESHOLD) continue;
        let support = 0;
        for (let yy = -1; yy <= 1; yy++) {
          for (let xx = -1; xx <= 1; xx++) {
            const np = ((y + yy) * this.w + (x + xx)) * 4;
            if (Math.max(source[np], source[np + 1], source[np + 2]) >= NERVE_LUMINANCE_THRESHOLD) support++;
          }
        }
        if (support >= NERVE_ERODE_MIN_NEIGHBORS) keep[idx] = 1;
      }
    }
    for (let i = 0; i < imageData.data.length; i += 4) {
      const idx = i / 4;
      const lum = keep[idx] ? Math.max(source[i], source[i + 1], source[i + 2]) : 0;
      imageData.data[i] = lum;
      imageData.data[i + 1] = lum;
      imageData.data[i + 2] = lum;
      imageData.data[i + 3] = lum;
    }
    this.pixels = new Uint8ClampedArray(imageData.data);
    for (let i = 0; i < imageData.data.length; i += 4) {
      const lum = imageData.data[i];
      imageData.data[i] = 255;
      imageData.data[i + 1] = 255;
      imageData.data[i + 2] = 255;
      imageData.data[i + 3] = lum;
    }
    this.maskCtx.putImageData(imageData, 0, 0);

    for (let y = 0; y < this.h; y += 3) {
      for (let x = 0; x < this.w; x += 3) {
        if (this.brightness(x, y) > 0) this.points.push({ x, y });
      }
    }
    for (let i = 0; i < 22; i++) this.dots.push(this.spawn(i / 22));
  }

  resize(): void {
    this.lastMs = performance.now();
  }

  private brightness(x: number, y: number): number {
    const ix = Math.max(0, Math.min(this.w - 1, Math.round(x)));
    const iy = Math.max(0, Math.min(this.h - 1, Math.round(y)));
    const p = (iy * this.w + ix) * 4;
    return Math.max(this.pixels[p], this.pixels[p + 1], this.pixels[p + 2]);
  }

  private randomPoint(): { x: number; y: number } {
    return this.points[Math.floor(Math.random() * this.points.length)] ?? { x: this.w * 0.55, y: this.h * 0.52 };
  }

  private spawn(phase = Math.random()): SignalDot {
    const p = this.randomPoint();
    return {
      x: p.x,
      y: p.y,
      dir: Math.random() > 0.5 ? 1 : -1,
      speed: 140 + Math.random() * 80,
      core: 2 + Math.random() * 2,
      glow: 10 + Math.random() * 8,
      phase,
    };
  }

  private tangent(x: number, y: number, dir: 1 | -1): { x: number; y: number } {
    const d = 4;
    const gx = this.brightness(x + d, y) - this.brightness(x - d, y);
    const gy = this.brightness(x, y + d) - this.brightness(x, y - d);
    let tx = -gy * dir;
    let ty = gx * dir;
    const m = Math.hypot(tx, ty);
    if (m < 0.001) {
      const a = (Math.sin(x * 12.9898 + y * 78.233) * 43758.5453) % (Math.PI * 2);
      tx = Math.cos(a);
      ty = Math.sin(a);
    } else {
      tx /= m;
      ty /= m;
    }
    return { x: tx, y: ty };
  }

  private fit(canvas: HTMLCanvasElement): { dx: number; dy: number; scale: number } {
    const scale = Math.max(canvas.width / this.w, canvas.height / this.h);
    return {
      dx: (canvas.width - this.w * scale) / 2,
      dy: (canvas.height - this.h * scale) / 2,
      scale,
    };
  }

  render(canvas: HTMLCanvasElement, ctx2d: CanvasRenderingContext2D, opacity: number, timeMs: number): void {
    const now = performance.now();
    const dt = Math.min(0.05, Math.max(0.001, (now - this.lastMs) / 1000));
    this.lastMs = now;
    ctx2d.clearRect(0, 0, canvas.width, canvas.height);
    if (opacity <= 0.001) return;
    if (this.signalCanvas.width !== canvas.width || this.signalCanvas.height !== canvas.height) {
      this.signalCanvas.width = canvas.width;
      this.signalCanvas.height = canvas.height;
    }
    this.signalCtx.clearRect(0, 0, this.signalCanvas.width, this.signalCanvas.height);

    const fit = this.fit(canvas);
    ctx2d.save();
    ctx2d.globalCompositeOperation = 'lighter';
    ctx2d.globalAlpha = opacity;

    const beat = (timeMs / 1000) % 0.9;
    const pulse = beat < 0.12
      ? beat / 0.12
      : Math.exp(-((beat - 0.12) / 0.42));
    const hx = fit.dx + 0.559 * this.w * fit.scale;
    const hy = fit.dy + 0.515 * this.h * fit.scale;
    const hr = 0.047 * this.w * fit.scale * (0.8 + pulse * 0.34);
    const heart = ctx2d.createRadialGradient(hx, hy, hr * 0.06, hx, hy, hr * 1.8);
    heart.addColorStop(0, `rgba(255, 108, 215, ${0.9 * opacity})`);
    heart.addColorStop(0.2, `rgba(255, 108, 215, ${0.42 * pulse * opacity})`);
    heart.addColorStop(0.55, `rgba(41, 217, 255, ${0.24 * pulse * opacity})`);
    heart.addColorStop(1, 'rgba(41, 217, 255, 0)');
    ctx2d.fillStyle = heart;
    ctx2d.beginPath();
    ctx2d.arc(hx, hy, hr * 1.8, 0, Math.PI * 2);
    ctx2d.fill();

    for (let i = 0; i < this.dots.length; i++) {
      let dot = this.dots[i];
      const v = this.tangent(dot.x, dot.y, dot.dir);
      dot.x += v.x * dot.speed * dt;
      dot.y += v.y * dot.speed * dt;
      if (this.brightness(dot.x, dot.y) <= 0) {
        dot.x -= v.x * dot.speed * dt * 0.75;
        dot.y -= v.y * dot.speed * dt * 0.75;
        dot.dir = dot.dir === 1 ? -1 : 1;
        if (this.brightness(dot.x, dot.y) <= 0 || Math.random() < 0.025) {
          dot = this.spawn(dot.phase);
          this.dots[i] = dot;
        }
      }
      const maskLum = this.brightness(dot.x, dot.y) / 255;
      if (maskLum <= 0.01) continue;
      const twinkle = (0.72 + 0.28 * Math.sin(timeMs * 0.006 + dot.phase * Math.PI * 2)) * maskLum;
      const x = fit.dx + dot.x * fit.scale;
      const y = fit.dy + dot.y * fit.scale;
      const core = dot.core * fit.scale;
      const glow = dot.glow * fit.scale;
      const g = this.signalCtx.createRadialGradient(x, y, core * 0.2, x, y, glow);
      g.addColorStop(0, `rgba(236, 255, 255, ${0.95 * twinkle})`);
      g.addColorStop(0.22, `rgba(41, 217, 255, ${0.78 * twinkle})`);
      g.addColorStop(1, 'rgba(41, 217, 255, 0)');
      this.signalCtx.fillStyle = g;
      this.signalCtx.beginPath();
      this.signalCtx.arc(x, y, glow, 0, Math.PI * 2);
      this.signalCtx.fill();
    }
    this.signalCtx.save();
    this.signalCtx.globalCompositeOperation = 'destination-in';
    this.signalCtx.drawImage(this.maskCanvas, fit.dx, fit.dy, this.w * fit.scale, this.h * fit.scale);
    this.signalCtx.restore();
    ctx2d.drawImage(this.signalCanvas, 0, 0);
    ctx2d.restore();
  }
}

async function preloadFrames(): Promise<void> {
  let done = 0;
  const total = manifest.frameCount;
  const CONCURRENCY = 8;
  let next = 0;

  async function worker(): Promise<void> {
    while (next < total) {
      const i = next++;
      try {
        frames[i] = await fetchBitmap(framePath(i));
      } catch (e) {
        console.warn('[icebath] frame load failed', i, e);
      }
      done++;
      const pct = Math.round((done / total) * 100);
      (loadingFill as HTMLElement).style.width = pct + '%';
      loadingText.textContent = 'loading ' + pct + '%';
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
}

/** DPR-capped resize; canvases are sized to the PANEL rect (not the viewport)
 *  so both the frame canvas and the WebGL canvas share one rect. */
function resize(): void {
  const dpr = Math.min(window.devicePixelRatio || 1, dprCap);
  const rect = panelEl.getBoundingClientRect();
  const w = Math.max(1, Math.round(rect.width * dpr));
  const h = Math.max(1, Math.round(rect.height * dpr));
  frameCanvas.width = w;
  frameCanvas.height = h;
  nerveCanvas.width = w;
  nerveCanvas.height = h;
  if (water) water.resize(w, h);
  if (nerveLayer) nerveLayer.resize();
  positionJumpin();
}

/** object-fit: cover math for a bitmap onto the 2D canvas. `offsetYFrac`
 *  translates the draw vertically by that fraction of the canvas height
 *  (0 = centered, positive = down) - used to slide the F2 side bath off-screen. */
function drawCover(bmp: ImageBitmap, alpha = 1, offsetYFrac = 0): void {
  const cw = frameCanvas.width;
  const ch = frameCanvas.height;
  const scale = Math.max(cw / bmp.width, ch / bmp.height);
  const dw = bmp.width * scale;
  const dh = bmp.height * scale;
  ctx.globalAlpha = alpha;
  ctx.drawImage(bmp, (cw - dw) / 2, (ch - dh) / 2 + offsetYFrac * ch, dw, dh);
  ctx.globalAlpha = 1;
}

function reduceIndex(n: number): number {
  if (!reduceMotion) return n;
  return Math.round(n / REDUCED_FRAME_STEP) * REDUCED_FRAME_STEP;
}

function updateScrollProgress(): void {
  const scrollable = sceneEl.offsetHeight - window.innerHeight;
  const scrolled = -sceneEl.getBoundingClientRect().top;
  scrollProgress = scrollable > 0 ? clamp(scrolled / scrollable, 0, 1) : 0;
}

// ---------------------------------------------------------------------------
// Subtle scroll affordances (auto-scroll button, "Jump In", scroll hint).
// ---------------------------------------------------------------------------

let autoActive = false;
let autoRAF = 0;
let autoLast = 0;
let atEnd = false;
// "Stillness" closing title: dropped in once the close bookend is in view.
let stillnessArmed = false;
let stillnessSettled = false;
const STILL_TRIGGER = 0.955; // close bookend fully in view (phase 11 spans ~0.914..1)
const STILL_FADE_START = 0.925; // below this, hidden
const AUTO_DURATION_S = 26;

function maxScroll(): number {
  return Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
}

function startAutoscroll(): void {
  if (autoActive || atEnd) return;
  autoActive = true;
  autoscrollBtn.classList.add('active');
  // Drive raw window scroll directly; pause Lenis so its smoothing does not
  // fight our constant-velocity advance. Manual input re-starts it.
  if (lenis) lenis.stop();
  autoLast = performance.now();
  const step = (now: number): void => {
    if (!autoActive) return;
    const dt = Math.min(0.05, (now - autoLast) / 1000);
    autoLast = now;
    const max = maxScroll();
    const vel = max / AUTO_DURATION_S;
    let y = window.scrollY + vel * dt;
    if (y >= max) {
      window.scrollTo(0, max);
      stopAutoscroll();
      return;
    }
    window.scrollTo(0, y);
    autoRAF = requestAnimationFrame(step);
  };
  autoRAF = requestAnimationFrame(step);
}

function stopAutoscroll(): void {
  if (!autoActive) return;
  autoActive = false;
  cancelAnimationFrame(autoRAF);
  autoscrollBtn.classList.remove('active');
  if (lenis) lenis.start();
}

// A user scroll gesture during autoscroll returns control immediately. Our own
// window.scrollTo never emits these, so there are no false cancels.
function cancelOnUserInput(): void {
  if (autoActive) stopAutoscroll();
}

function reScrollToTop(): void {
  if (lenis) {
    lenis.scrollTo(0, { duration: 1.4 });
  } else {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
}

/** Place "Jump In" just above the bath OVAL (not the panel), close to the rim.
 * The bath still is cover-fit into the 3:2 panel with no crop, and the oval rim
 * begins ~13.3% down from the panel top (measured from bath-open.png alpha), so
 * we anchor to that instead of the panel edge - otherwise the big hero word sits
 * far above the water. */
const OVAL_TOP_FRAC = 0.133;
/** Place a hero title just above the bath OVAL rim (shared by Jump In + Stillness). */
function positionAboveOval(el: HTMLElement): void {
  const r = panelEl.getBoundingClientRect();
  const ovalTop = r.top + r.height * OVAL_TOP_FRAC;
  const gap = 12; // ~12px visible gap above the rim
  el.style.top = `${Math.max(4, ovalTop - el.offsetHeight - gap)}px`;
}
function positionJumpin(): void {
  positionAboveOval(jumpinEl);
  positionAboveOval(stillnessEl);
}

function playTitleEntrance(el: HTMLElement): void {
  positionAboveOval(el);
  el.style.animation = 'none';
  el.style.opacity = '';
  el.style.transform = '';
  el.classList.remove('jumpin-enter');
  void el.offsetWidth;
  el.style.animation = '';
  el.classList.add('jumpin-enter');
}

/** Per-frame overlay update from the latest scroll progress. */
function updateOverlays(progress: number): void {
  // "Jump In": scrolls up with the content and fades within the first 10%.
  const jOpacity = clamp(1 - progress / 0.1, 0, 1);
  jumpinEl.style.opacity = jOpacity.toFixed(3);
  jumpinEl.style.transform = `translate(-50%, ${(-progress * window.innerHeight * 0.7).toFixed(1)}px)`;

  // "Stillness": arrives once the close bookend is fully in view (near the end),
  // dropping in from the top exactly like Jump In, then holding in place. Its
  // opacity tracks proximity to the end so scrolling back up hides it (but the
  // drop-in only plays once).
  const stillOpacity = clamp((progress - STILL_FADE_START) / (STILL_TRIGGER - STILL_FADE_START), 0, 1);
  if (progress >= STILL_TRIGGER && !stillnessArmed) {
    stillnessArmed = true;
    stillnessSettled = false;
    playTitleEntrance(stillnessEl); // same reveal + drop-in as Jump In
  }
  if (stillnessSettled) {
    stillnessEl.style.opacity = stillOpacity.toFixed(3);
    // Byline rides the same settled-state + opacity as Stillness, so it appears
    // just after Stillness lands and hides again when scrolling back up.
    bylineEl.style.visibility = 'visible';
    bylineEl.style.opacity = stillOpacity.toFixed(3);
  } else {
    bylineEl.style.opacity = '0';
  }

  // Scroll hint: a one-time nudge that fades out as soon as scrolling begins.
  scrollhintEl.style.opacity = clamp(1 - progress / 0.05, 0, 1).toFixed(3);

  // Auto-scroll button swaps to "Re-scroll" once the bottom is reached (by any
  // means), and back once we leave the bottom.
  const end = progress >= 0.995;
  if (end !== atEnd) {
    atEnd = end;
    if (end) {
      if (autoActive) stopAutoscroll();
      autoscrollLabel.textContent = 'Re-scroll';
      autoscrollIcon.innerHTML = '&#8593;'; // up arrow
    } else {
      autoscrollLabel.textContent = 'Auto-scroll';
      autoscrollIcon.innerHTML = '&#8595;'; // down arrow
    }
  }
}

function captionY(ins: RenderInstruction): number {
  const t = ins.calloutProgress ?? 0;
  const REST = 6;
  if (t < 0.15) {
    const k = t / 0.15;
    const e = 1 - Math.pow(1 - k, 2);
    return 70 + (REST - 70) * e;
  }
  if (t < 0.9) {
    return REST;
  }
  const k = (t - 0.9) / 0.1;
  return REST - 8 * k;
}

function updateSoundIcon(): void {
  soundToggleIcon.innerHTML = soundOn ? '&#128266;' : '&#128263;'; // speaker on / muted
  soundToggleBtn.setAttribute('aria-pressed', String(soundOn));
}

function wireAffordances(): void {
  autoscrollBtn.addEventListener('click', () => {
    if (atEnd) reScrollToTop();
    else if (autoActive) stopAutoscroll();
    else startAutoscroll();
  });
  // Sound toggle: flips soundOn, persists it, updates the icon. Muting pauses
  // anything currently playing; un-muting does NOT auto-replay - it only
  // re-enables future frame-46 triggers. The click itself is a user gesture.
  soundToggleBtn.addEventListener('click', () => {
    soundOn = !soundOn;
    localStorage.setItem('icebath.sound', soundOn ? '1' : '0');
    updateSoundIcon();
    if (!soundOn) {
      splashAudio.pause();
      underwaterAudio.pause();
    }
  });
  window.addEventListener('wheel', cancelOnUserInput, { passive: true });
  window.addEventListener('touchstart', cancelOnUserInput, { passive: true });
  window.addEventListener('keydown', (e) => {
    // Only navigation keys count as a scroll gesture.
    if (
      [
        'ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End', ' ', 'Spacebar',
      ].includes(e.key)
    ) {
      cancelOnUserInput();
    }
  });
}


/** rAF: read latest progress -> timeline -> compose layers + surround color. */
function tick(): void {
  requestAnimationFrame(tick);
  if (!timeline) return;

  // Gate: until frames are decoded, hold on the live opening.
  let g = scrollProgress;
  if (!framesReady) g = Math.min(g, timeline.openingEnd);

  const ins = timeline.at(g);

  // ---- Water-impact audio sting ----
  // Use the LOGICAL target frame (not the reduced-motion-snapped index) and the
  // previous tick's frame to detect the downward crossing of frame 46. Fire the
  // splash once per descent; re-arm when the user scrolls back up past ~40.
  const targetFrame = ins.frameIndex;
  if (targetFrame !== null) {
    if (soundOn && !waterSoundFired && prevFrame !== null &&
        prevFrame < WATER_HIT_FRAME && targetFrame >= WATER_HIT_FRAME) {
      waterSoundFired = true;
      splashAudio.currentTime = 0;
      splashAudio.play().catch(() => {});
    }
    if (targetFrame < WATER_RESET_FRAME) waterSoundFired = false;
    prevFrame = targetFrame;
  }

  // ---- Surround color (arch doc section 9) ----
  stickyEl.style.backgroundColor = timeline.surroundColor(g);

  // ---- Panel drop-shadow: present for the full-bleed photographic frames,
  //      faded to zero for the transparent-bath WebGL bookends so the oval
  //      floats on the surround with no rectangle hint. Driven off the same
  //      crossfade value so it fades smoothly with the beat transitions. ----
  const shadow = ins.panelShadow ?? (1 - ins.webglOpacity);
  panelEl.style.boxShadow = `0 8px 40px rgba(0, 0, 0, ${(0.28 * shadow).toFixed(3)})`;

  // ---- 2D frame layer ----
  ctx.clearRect(0, 0, frameCanvas.width, frameCanvas.height);
  // Sky backdrop (opening move): the BACK layer, drawn first so the parked bath
  // and the crossfading fall frame composite over it.
  if (skyBackdrop && (ins.skyOpacity ?? 0) > 0.001) {
    drawCover(skyBackdrop, ins.skyOpacity);
  }
  if (ins.loopFrom !== undefined && ins.loopTo !== undefined) {
    // Auto-play pulse loop (brain / circulation): the frame range cycles on a
    // timer, independent of scroll, like a looping GIF. Scroll still drives the
    // rising callout below. Reduced-motion freezes on the first loop frame.
    const count = ins.loopTo - ins.loopFrom + 1;
    const k = reduceMotion
      ? 0
      : Math.floor((performance.now() - startTime) / (1000 / LOOP_FPS)) % count;
    const lf = frames[ins.loopFrom + k];
    if (lf) drawCover(lf, 1);
  } else if (ins.frameIndex !== null) {
    const a = frames[ins.exactFrame ? ins.frameIndex : reduceIndex(ins.frameIndex)];
    if (a) drawCover(a, ins.frameIndexAlpha ?? 1);
    if (ins.frameB !== undefined && ins.frameBAlpha) {
      const b = frames[reduceIndex(ins.frameB)];
      if (b) drawCover(b, ins.frameBAlpha);
    }
  }

  // ---- Turning (oblique) bath cutout: the mid-rotation between the top-down
  //      live bath (F1) and the side-on bath (F2). It shares the same vertical
  //      drift as F2 so the turn and descent read as one continuous motion. ----
  if (turningBath && (ins.turnOpacity ?? 0) > 0.001) {
    drawCover(turningBath, ins.turnOpacity, ins.turnOffsetY ?? 0);
  }

  // ---- F2 side-bath cutout (opening move): drawn ON TOP of the 2D frame so
  //      it can slide down and reveal F3 (the falling scene) behind it. ----
  if (sideBath && (ins.sideBathOpacity ?? 0) > 0.001) {
    drawCover(sideBath, ins.sideBathOpacity, ins.sideBathOffsetY ?? 0);
  }

  // ---- WebGL water layer (opening / close bookends) ----
  if (ins.webgl && ins.webglOpacity > 0.001) {
    if (water) {
      water.setTexture(ins.webgl);
      // The ambient bath shimmer stays alive even under prefers-reduced-motion:
      // it is gentle in-place water/light motion (not scroll-linked parallax),
      // and a living bath is the whole point of the opening/close bookends.
      // Reduced-motion still governs the scroll cinematic (Lenis off + frame
      // stepping) elsewhere.
      water.render(performance.now() - startTime, 1);
      glCanvas.style.opacity = String(ins.webglOpacity);
    } else {
      const bath = baths[ins.webgl];
      if (bath) drawCover(bath, ins.webglOpacity);
      glCanvas.style.opacity = '0';
    }
  } else {
    glCanvas.style.opacity = '0';
  }

  // ---- Circulation nerve overlay RETIRED: the baked nerve pulse frames
  //      (129-156) now ARE the nerve animation, auto-played by the loop beat
  //      above, so the old live WebGL overlay must never render. Keep the canvas
  //      cleared and hidden. (NerveLayer class + init wiring left in place.)
  nerveCtx.clearRect(0, 0, nerveCanvas.width, nerveCanvas.height);
  nerveCanvas.style.opacity = '0';

  // ---- Callouts (mid-story, kept) ----
  if (ins.callout && ins.calloutOpacity > 0.01) {
    calloutTextEl.textContent = ins.callout;
    const sideCallout = ins.calloutKey === 'eyes' || ins.calloutKey === 'brain' || ins.calloutKey === 'circ';
    calloutEl.classList.toggle('side-callout', sideCallout);
    if (sideCallout) {
      calloutEl.style.setProperty('--side-caption-y', `${captionY(ins).toFixed(1)}px`);
    } else {
      calloutEl.style.removeProperty('--side-caption-y');
    }
    calloutEl.style.opacity = String(ins.calloutOpacity);
    calloutEl.hidden = false;
  } else {
    calloutEl.hidden = true;
    calloutEl.classList.remove('side-callout');
    calloutEl.style.removeProperty('--side-caption-y');
  }

  // ---- Subtle scroll affordances ----
  updateOverlays(g);
}

async function init(): Promise<void> {
  manifest = (await fetch('/frames/manifest.json').then((r) => r.json())) as Manifest;
  timeline = new Timeline(manifest);

  try {
    water = new WaterLayer(glCanvas);
  } catch (e) {
    console.warn('[icebath] WebGL unavailable, using still-bath fallback', e);
    water = null;
  }

  resize();
  window.addEventListener('resize', resize);

  const [openBath, closeBath, openMask, closeMask, f2, sky, turning, nerveMask] = await Promise.all([
    fetchBitmap('/webgl/bath-open.png'),
    fetchBitmap('/webgl/bath-close.png'),
    fetchMaskBitmap('/webgl/bath-open-mask.png'),
    fetchMaskBitmap('/webgl/bath-close-mask.png'),
    fetchBitmap('/webgl/frame2-sidebath.png'),
    fetchBitmap('/webgl/sky-backdrop.png'),
    fetchBitmap('/webgl/bath-turning.png'),
    fetchMaskBitmap('/webgl/nerve-mask.png'),
  ]);
  baths.open = openBath;
  baths.close = closeBath;
  sideBath = f2;
  skyBackdrop = sky;
  turningBath = turning;
  nerveLayer = new NerveLayer(nerveMask);
  nerveLayer.resize();
  if (water) {
    water.loadTexture('open', openBath);
    water.loadTexture('close', closeBath);
    water.loadMask('open', openMask);
    water.loadMask('close', closeMask);
  }

  if (!reduceMotion) {
    lenis = new Lenis({ lerp: 0.08 });
    lenis.on('scroll', updateScrollProgress);
    const raf = (t: number) => {
      lenis!.raf(t);
      requestAnimationFrame(raf);
    };
    requestAnimationFrame(raf);
  }
  window.addEventListener('scroll', updateScrollProgress, { passive: true });
  // Force the opening state after Lenis is wired (Lenis reads the current scroll
  // on start; pin it to the top so the scene shows frame 1 / the opening bath).
  forceTop();
  if (lenis) lenis.scrollTo(0, { immediate: true });
  updateScrollProgress();

  positionJumpin();
  document.body.classList.add('ui-ready'); // reveal button/hint/loader in place

  // Reveal THEN animate Jump In: add the enter class only once the position is
  // computed (and the thin webfont has resolved so its height is correct), so it
  // never paints at the wrong spot first. Fallback timer in case fonts.ready hangs.
  const playJumpinEntrance = () => {
    playTitleEntrance(jumpinEl);
  };
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(playJumpinEntrance);
    setTimeout(() => {
      if (!jumpinEl.classList.contains('jumpin-enter')) playJumpinEntrance();
    }, 1500);
  } else {
    playJumpinEntrance();
  }
  // Once the entrance drop finishes, hand transform/opacity control back to the
  // scroll handler (the filled animation would otherwise keep overriding it).
  jumpinEl.addEventListener('animationend', () => { jumpinEl.style.animation = 'none'; }, { once: true });
  // Stillness: after its (end-triggered) drop settles, clear the animation so
  // updateOverlays can hold/fade it by scroll proximity to the end.
  stillnessEl.addEventListener('animationend', () => {
    stillnessEl.style.animation = 'none';
    stillnessSettled = true;
  }, { once: true });
  wireAffordances();
  updateSoundIcon(); // reflect the persisted mute state on load

  requestAnimationFrame(tick); // start rendering (opening water is live now)

  await preloadFrames();
  framesReady = true;
  loadingEl.classList.add('hidden');
}

init().catch((err) => {
  console.error('[icebath] init failed:', err);
  loadingText.textContent = 'failed to load';
});
