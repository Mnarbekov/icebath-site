import './style.css';
import Lenis from 'lenis';

/**
 * B-041 vertical slice - pinned-canvas scroll frame-swap.
 *
 * The signature "Apple product page" interaction: a full-screen <canvas> is
 * pinned (via a sticky child inside a tall section) while the user scrolls; the
 * scroll progress across that section maps linearly to a frame index, and we
 * drawImage the matching pre-decoded frame. Scroll down advances frames, scroll
 * up reverses.
 *
 * To grow this into the full site: point the manifest at a longer WebP sequence.
 * Nothing else in the draw loop changes - more frames = a longer array.
 */

interface Manifest {
  frameCount: number;
  path: string; // e.g. "/frames/frame_%04d.png"
  beats?: Array<{
    id: string;
    startFrame: number;
    endFrame: number;
    callout?: { text: string; triggerFrame: number };
  }>;
}

const canvas = document.getElementById('frame-canvas') as HTMLCanvasElement;
const ctx = canvas.getContext('2d', { alpha: false })!;
const loadingEl = document.getElementById('loading')!;
const progressEl = document.getElementById('progress')!;
const calloutEl = document.getElementById('callout')!;
const calloutTextEl = document.getElementById('callout-text')!;
const sceneEl = document.getElementById('scene')!;

const frames: ImageBitmap[] = [];
let manifest: Manifest;
let ready = false;
let currentFrame = -1;
let scrollProgress = 0; // 0..1 across the scene section

/** Zero-pad and substitute %04d in the manifest path template. */
function framePath(template: string, index: number): string {
  return template.replace(/%0(\d+)d/, (_m, width: string) =>
    String(index).padStart(Number(width), '0'),
  );
}

/** Fetch + decode every frame to an ImageBitmap (off-main-thread decode). */
async function preloadFrames(): Promise<void> {
  const tasks: Promise<void>[] = [];
  for (let i = 0; i < manifest.frameCount; i++) {
    const url = framePath(manifest.path, i);
    tasks.push(
      fetch(url)
        .then((r) => {
          if (!r.ok) throw new Error(`${url} -> ${r.status}`);
          return r.blob();
        })
        .then((blob) => createImageBitmap(blob))
        .then((bmp) => {
          frames[i] = bmp;
        }),
    );
  }
  await Promise.all(tasks);
}

/** Size the canvas backing store to the viewport * devicePixelRatio. */
function resizeCanvas(): void {
  const dpr = Math.min(window.devicePixelRatio || 1, 2); // cap DPR to limit overdraw
  const w = window.innerWidth;
  const h = window.innerHeight;
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  canvas.style.width = w + 'px';
  canvas.style.height = h + 'px';
  if (currentFrame >= 0) drawFrame(currentFrame, true);
}

/** object-fit: cover math - scale the frame to fill the canvas, center-crop. */
function drawFrame(index: number, force = false): void {
  if (!force && index === currentFrame) return;
  const bmp = frames[index];
  if (!bmp) return;
  currentFrame = index;

  const cw = canvas.width;
  const ch = canvas.height;
  const scale = Math.max(cw / bmp.width, ch / bmp.height);
  const dw = bmp.width * scale;
  const dh = bmp.height * scale;
  const dx = (cw - dw) / 2;
  const dy = (ch - dh) / 2;

  ctx.clearRect(0, 0, cw, ch);
  ctx.drawImage(bmp, dx, dy, dw, dh);

  progressEl.textContent = `frame ${index} / ${manifest.frameCount - 1}`;
  updateCallout(index);
}

/** Show/hide the beat callout when we cross its trigger frame. */
function updateCallout(index: number): void {
  const beat = manifest.beats?.find(
    (b) => index >= b.startFrame && index <= b.endFrame && b.callout,
  );
  if (beat?.callout && Math.abs(index - beat.callout.triggerFrame) <= 1) {
    calloutTextEl.textContent = beat.callout.text;
    calloutEl.hidden = false;
  } else {
    calloutEl.hidden = true;
  }
}

/** Recompute how far we are through the pinned scene (0..1). */
function updateScrollProgress(): void {
  const rect = sceneEl.getBoundingClientRect();
  // Distance scrolled into the section vs. its scrollable length (height - 1vp).
  const scrollable = sceneEl.offsetHeight - window.innerHeight;
  const scrolled = -rect.top;
  scrollProgress = scrollable > 0 ? clamp(scrolled / scrollable, 0, 1) : 0;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/** rAF loop: read latest progress -> frame index -> draw. Never draw in the
 *  scroll handler directly (keeps it smooth). */
function tick(): void {
  if (ready) {
    const maxIndex = manifest.frameCount - 1;
    const index = Math.round(scrollProgress * maxIndex);
    drawFrame(index);
  }
  requestAnimationFrame(tick);
}

async function init(): Promise<void> {
  manifest = (await fetch('/frames/manifest.json').then((r) => r.json())) as Manifest;

  resizeCanvas();
  window.addEventListener('resize', resizeCanvas);

  // Lenis smooth scroll makes the frame scrub feel buttery rather than steppy.
  const lenis = new Lenis({ lerp: 0.1 });
  lenis.on('scroll', updateScrollProgress);
  function raf(time: number) {
    lenis.raf(time);
    requestAnimationFrame(raf);
  }
  requestAnimationFrame(raf);
  // Fallback for any non-Lenis scroll (e.g. keyboard) and initial position.
  window.addEventListener('scroll', updateScrollProgress, { passive: true });

  requestAnimationFrame(tick);

  await preloadFrames();

  ready = true;
  updateScrollProgress();
  drawFrame(Math.round(scrollProgress * (manifest.frameCount - 1)), true);
  loadingEl.classList.add('hidden');
}

init().catch((err) => {
  console.error('[icebath-slice] init failed:', err);
  loadingEl.textContent = 'Failed to load sequence.';
});
