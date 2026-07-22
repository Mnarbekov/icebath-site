/**
 * Water FX Lab - standalone tuning playground for the live-water bath effects.
 *
 * This page is intentionally SEPARATE from the scroll cinematic (main.ts). It
 * renders the opening / close bath stills through the exact same WaterLayer
 * shader used by the real site and exposes every effect uniform as a live
 * slider, so Misha can dial in values and copy them straight back to bake in.
 *
 * It never touches the main site. It always animates (ignores reduced motion)
 * because the whole point is to watch the motion.
 */

import { WaterLayer } from './water';
import { type EffectParams, defaultParamsFor } from './waterParams';
import { MaskPainter, type BathId, type ChannelId } from './maskPainter';

const canvas = document.getElementById('gl-canvas') as HTMLCanvasElement;
const paintCanvas = document.getElementById('paint-canvas') as HTMLCanvasElement;
const groupsEl = document.getElementById('groups')!;
const outEl = document.getElementById('out') as HTMLTextAreaElement;
const bathSel = document.getElementById('bath') as HTMLSelectElement;
const playBtn = document.getElementById('play') as HTMLButtonElement;
const resetBtn = document.getElementById('reset') as HTMLButtonElement;
const copyBtn = document.getElementById('copy') as HTMLButtonElement;
const errEl = document.getElementById('err')!;

// Mode + paint UI
const modeEffectsBtn = document.getElementById('mode-effects') as HTMLButtonElement;
const modePaintBtn = document.getElementById('mode-paint') as HTMLButtonElement;
const effectsPanel = document.getElementById('effects-panel')!;
const paintPanel = document.getElementById('paint-panel')!;

// ---- Slider layout ---------------------------------------------------------
// Ranges are deliberately wide (off -> strong) so nothing is off-limits.
type NumKey = Exclude<keyof EffectParams, 'warpOn' | 'causticOn' | 'shineOn' | 'iceOn'>;
type BoolKey = 'warpOn' | 'causticOn' | 'shineOn' | 'iceOn';

interface SliderDef { key: NumKey; label: string; min: number; max: number; step: number; }
interface GroupDef { title: string; toggle: BoolKey | null; sliders: SliderDef[]; }

const GROUPS: GroupDef[] = [
  {
    title: 'Master',
    toggle: null,
    sliders: [{ key: 'master', label: 'Intensity', min: 0, max: 2, step: 0.01 }],
  },
  {
    title: 'Warp (organic swirl)',
    toggle: 'warpOn',
    sliders: [
      { key: 'warpAmp', label: 'Amplitude', min: 0, max: 0.06, step: 0.0005 },
      { key: 'warpSpeed', label: 'Speed', min: 0, max: 4, step: 0.05 },
      { key: 'warpScale', label: 'Scale / frequency', min: 0.5, max: 8, step: 0.1 },
    ],
  },
  {
    title: 'Caustics (curling light)',
    toggle: 'causticOn',
    sliders: [
      { key: 'causticOpacity', label: 'Opacity', min: 0, max: 1.2, step: 0.005 },
      { key: 'causticContrast', label: 'Contrast', min: 0.5, max: 5, step: 0.05 },
      { key: 'causticSpeed', label: 'Drift speed', min: 0, max: 3, step: 0.05 },
      { key: 'causticScale', label: 'Scale', min: 0.3, max: 3, step: 0.05 },
    ],
  },
  {
    title: 'Shine sweep',
    toggle: 'shineOn',
    sliders: [
      { key: 'shineBrightness', label: 'Brightness', min: 0, max: 0.9, step: 0.005 },
      { key: 'shineWidth', label: 'Width', min: 0.03, max: 0.9, step: 0.005 },
      { key: 'shineSpeed', label: 'Speed', min: 0, max: 4, step: 0.05 },
    ],
  },
  {
    title: 'Ice bob',
    toggle: 'iceOn',
    sliders: [
      { key: 'iceAmp', label: 'Amplitude', min: 0, max: 4, step: 0.05 },
      { key: 'iceSpeed', label: 'Speed', min: 0, max: 4, step: 0.05 },
    ],
  },
];

function decimals(step: number): number {
  const s = String(step);
  return s.includes('.') ? s.split('.')[1].length : 0;
}
function fmt(v: number, step: number): string {
  return v.toFixed(decimals(step));
}

// ---- State -----------------------------------------------------------------
let water: WaterLayer;
let painter: MaskPainter;
let paintMode = false;
let bath = 'open';
const state: Record<string, EffectParams> = {
  open: defaultParamsFor('open'),
  close: defaultParamsFor('close'),
};
let animate = true;
const startTime = performance.now();

// Keep references so switching baths can refresh the widgets.
const numInputs = new Map<NumKey, HTMLInputElement>();
const numVals = new Map<NumKey, HTMLElement>();
const boolInputs = new Map<BoolKey, HTMLInputElement>();

function apply(): void {
  water.setParams(bath, state[bath]);
  refreshJson();
}

function refreshJson(): void {
  outEl.value = JSON.stringify({ bath, params: state[bath] }, null, 2);
}

function buildControls(): void {
  for (const g of GROUPS) {
    const groupEl = document.createElement('div');
    groupEl.className = 'group';

    const head = document.createElement('div');
    head.className = 'group-head';
    head.innerHTML = `<span class="title">${g.title}</span>`;
    if (g.toggle) {
      const sw = document.createElement('label');
      sw.className = 'switch';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = state[bath][g.toggle];
      const key = g.toggle;
      cb.addEventListener('change', () => {
        state[bath][key] = cb.checked;
        apply();
      });
      boolInputs.set(key, cb);
      sw.append(cb, document.createTextNode('on'));
      head.appendChild(sw);
    }
    groupEl.appendChild(head);

    for (const s of g.sliders) {
      const row = document.createElement('div');
      row.className = 'row';

      const lbl = document.createElement('div');
      lbl.className = 'rlabel';
      const val = document.createElement('span');
      val.className = 'val';
      val.textContent = fmt(state[bath][s.key], s.step);
      lbl.innerHTML = `<span class="name">${s.label}</span>`;
      lbl.appendChild(val);

      const range = document.createElement('input');
      range.type = 'range';
      range.min = String(s.min);
      range.max = String(s.max);
      range.step = String(s.step);
      range.value = String(state[bath][s.key]);
      range.addEventListener('input', () => {
        const v = parseFloat(range.value);
        state[bath][s.key] = v;
        val.textContent = fmt(v, s.step);
        apply();
      });

      numInputs.set(s.key, range);
      numVals.set(s.key, val);
      row.append(lbl, range);
      groupEl.appendChild(row);
    }
    groupsEl.appendChild(groupEl);
  }
}

/** Push the active bath's stored params back into every widget. */
function syncWidgets(): void {
  for (const g of GROUPS) {
    if (g.toggle) {
      const cb = boolInputs.get(g.toggle);
      if (cb) cb.checked = state[bath][g.toggle];
    }
    for (const s of g.sliders) {
      const inp = numInputs.get(s.key);
      const val = numVals.get(s.key);
      if (inp) inp.value = String(state[bath][s.key]);
      if (val) val.textContent = fmt(state[bath][s.key], s.step);
    }
  }
  refreshJson();
}

function resize(): void {
  const rect = canvas.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  water.resize(Math.max(2, Math.round(rect.width * dpr)), Math.max(2, Math.round(rect.height * dpr)));
}

async function fetchBitmap(url: string): Promise<ImageBitmap> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url} -> ${r.status}`);
  return createImageBitmap(await r.blob());
}
async function fetchMaskBitmap(url: string): Promise<ImageBitmap> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url} -> ${r.status}`);
  return createImageBitmap(await r.blob(), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
}

async function init(): Promise<void> {
  water = new WaterLayer(canvas);

  const [openBath, closeBath, openMask, closeMask] = await Promise.all([
    fetchBitmap('/webgl/bath-open.png'),
    fetchBitmap('/webgl/bath-close.png'),
    fetchMaskBitmap('/webgl/bath-open-mask.png'),
    fetchMaskBitmap('/webgl/bath-close-mask.png'),
  ]);
  water.loadTexture('open', openBath);
  water.loadTexture('close', closeBath);
  water.loadMask('open', openMask);
  water.loadMask('close', closeMask);
  water.setTexture('open');
  water.setParams('open', state.open);
  water.setParams('close', state.close);

  painter = new MaskPainter(paintCanvas, {
    water,
    stills: { open: openBath, close: closeBath },
    getBath: () => bath as BathId,
  });

  buildControls();
  wirePaintUI();
  refreshJson();
  resize();
  window.addEventListener('resize', resize);

  // wiring
  bathSel.addEventListener('change', () => {
    bath = bathSel.value;
    water.setTexture(bath);
    syncWidgets();
    painter.setBath(bath as BathId);
  });
  playBtn.addEventListener('click', () => {
    animate = !animate;
    playBtn.textContent = animate ? 'Freeze' : 'Play';
  });
  resetBtn.addEventListener('click', () => {
    state[bath] = defaultParamsFor(bath);
    apply();
    syncWidgets();
  });
  copyBtn.addEventListener('click', async () => {
    refreshJson();
    try {
      await navigator.clipboard.writeText(outEl.value);
      copyBtn.textContent = 'Copied';
      setTimeout(() => (copyBtn.textContent = 'Copy settings JSON'), 1200);
    } catch {
      // clipboard may be blocked; the textarea still shows the JSON to copy manually
      outEl.select();
    }
  });

  const loop = () => {
    resizeIfNeeded();
    water.render(performance.now() - startTime, animate ? 1 : 0);
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
}

// ---- Paint-mode wiring -----------------------------------------------------
function setMode(paint: boolean): void {
  paintMode = paint;
  effectsPanel.hidden = paint;
  paintPanel.hidden = !paint;
  modeEffectsBtn.classList.toggle('active', !paint);
  modePaintBtn.classList.toggle('active', paint);
  painter.setActive(paint);
}

function wirePaintUI(): void {
  modeEffectsBtn.addEventListener('click', () => setMode(false));
  modePaintBtn.addEventListener('click', () => setMode(true));

  document.querySelectorAll<HTMLInputElement>('input[name="chan"]').forEach((r) => {
    r.addEventListener('change', () => {
      if (r.checked) painter.setChannel(r.value as ChannelId);
    });
  });

  const brushSize = document.getElementById('brush-size') as HTMLInputElement;
  const brushVal = document.getElementById('brush-val')!;
  brushSize.addEventListener('input', () => {
    brushVal.textContent = brushSize.value;
    painter.setBrushSize(parseInt(brushSize.value, 10));
  });

  const brushHard = document.getElementById('brush-hard') as HTMLInputElement;
  const hardVal = document.getElementById('hard-val')!;
  brushHard.addEventListener('input', () => {
    hardVal.textContent = parseFloat(brushHard.value).toFixed(2);
    painter.setHardness(parseFloat(brushHard.value));
  });

  (document.getElementById('erase') as HTMLInputElement).addEventListener('change', (e) => {
    painter.setErase((e.target as HTMLInputElement).checked);
  });
  (document.getElementById('solo') as HTMLInputElement).addEventListener('change', (e) => {
    painter.setSolo((e.target as HTMLInputElement).checked);
  });
  document.querySelectorAll<HTMLInputElement>('input[data-vis]').forEach((cb) => {
    cb.addEventListener('change', () => {
      painter.setChannelVisible(cb.dataset.vis as ChannelId, cb.checked);
    });
  });

  document.getElementById('undo')!.addEventListener('click', () => painter.undo());
  document.getElementById('clear-ch')!.addEventListener('click', () => painter.clearChannel());
  document.getElementById('invert-ch')!.addEventListener('click', () => painter.invertChannel());
  document.getElementById('seed')!.addEventListener('click', () => painter.seedDefaults());
  const loadNote = document.getElementById('dl-note')!;
  document.getElementById('load-existing')!.addEventListener('click', () => {
    const ok = painter.loadExisting();
    if (!ok) loadNote.textContent = 'Could not read existing mask (WebGL readback unavailable).';
  });

  // Peek: hold to hide the paint overlay and reveal the live gated shader.
  const peek = document.getElementById('peek') as HTMLButtonElement;
  const show = () => (paintCanvas.style.display = paintMode ? 'block' : 'none');
  const hide = () => (paintCanvas.style.display = 'none');
  peek.addEventListener('pointerdown', hide);
  peek.addEventListener('pointerup', show);
  peek.addEventListener('pointerleave', show);

  document.getElementById('dl-mask')!.addEventListener('click', () => {
    const name = painter.downloadMask();
    loadNote.innerHTML = `Downloaded <code>${name}</code>. Drop it into <code>public/webgl/</code> to promote it to the live site.`;
  });
  document.getElementById('dl-debug')!.addEventListener('click', () => {
    const names = painter.downloadDebug();
    loadNote.textContent = 'Downloaded debug PNGs: ' + names.join(', ');
  });
}

// Cheap resize guard so DPR / layout changes stay crisp without a ResizeObserver.
let lastW = 0;
let lastH = 0;
function resizeIfNeeded(): void {
  const rect = canvas.getBoundingClientRect();
  if (Math.round(rect.width) !== lastW || Math.round(rect.height) !== lastH) {
    lastW = Math.round(rect.width);
    lastH = Math.round(rect.height);
    resize();
  }
}

init().catch((e) => {
  errEl.hidden = false;
  errEl.textContent = 'Lab init failed: ' + (e?.message ?? String(e));
  console.error(e);
});
