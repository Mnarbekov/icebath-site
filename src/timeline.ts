/**
 * Timeline - turns the manifest beats into an ordered list of scroll phases and,
 * for any global scroll progress g in [0,1], returns exactly what to render.
 *
 * Also owns the scroll-driven SURROUND COLOR (Iris arch doc section 9): nine
 * curated per-beat hex stops, anchored to the same beat scroll ranges as the
 * canvas, continuously interpolated in OKLab so the margin around the 70% panel
 * shifts in lockstep with the cinematic (including across the WebGL handoffs, so
 * circulation -> close lerps violet -> icy while the canvas crossfades home).
 *
 * Transition types come from the manifest / architecture doc section 8.2:
 *  - "morph" beats (plunge frames 1..105, eyes-open frames 106..122) are baked
 *    RIFE runs, so we PLAY through them frame by frame.
 *  - "crossfade" transitions are NOT baked - we alpha-blend the two held anchors
 *    (frame<->frame, or webgl<->frame) across the transition's scroll range.
 */

export interface Manifest {
  frameCount: number;
  fps: number;
  variants: string[];
  framePath: string; // "frames/{variant}/frame_{index:04d}.webp"
  beats: Beat[];
}
export interface Beat {
  id: string;
  render: 'webgl' | 'frames';
  scene?: string;
  startFrame?: number;
  endFrame?: number;
  transitionIn?: string;
  transitionOut?: string;
  callout?: { text: string; triggerFrame: number };
}

type State = { frame: number } | { webgl: 'open' | 'close' };

type Phase =
  | { kind: 'webgl'; tex: 'open' | 'close'; weight: number }
  | { kind: 'play'; from: number; to: number; weight: number }
  | { kind: 'frame'; frame: number; callout?: string; weight: number }
  | { kind: 'xfade'; from: State; to: State; weight: number }
  // Opening choreography (Misha's directed rotate-while-dropping move, arch doc 8.2):
  //  f1turn: crossfade the live top-down bath (F1) out while the turning
  //          (aerial-oblique ~55 deg) bath cutout fades in, centered - the
  //          camera pitching from overhead toward oblique. The cutout is already
  //          drifting down so the move never stops before the side view.
  //  turnf2: crossfade the turning bath to the side-on bath (F2), still centered
  //          at the same scale while finishing the downward travel.
  //  f2park: F2 HOLDS at the fixed resting stop while the sky settles in behind
  //          it (rim + water surface parked near the panel bottom).
  //  f2f3: with the bath parked, the falling-girl-with-sky frame (F3) fades in;
  //        the parked bath hands off to F3 (which has its own water) at the end.
  | { kind: 'f1turn'; weight: number }
  | { kind: 'turnf2'; weight: number }
  | { kind: 'f2park'; weight: number }
  | { kind: 'f2f3'; fall: number; weight: number };

/** Parked resting level for the side bath (F2), as a fraction of canvas height
 *  it is translated DOWN from centre. Chosen so the side bath's WATER SURFACE
 *  lines up with the water surface of the fall frame behind it, so the girl
 *  falls toward one continuous waterline and the handoff into the plunge is
 *  seamless. Derivation (both layers cover-fit the same 3:2 panel, so image
 *  height fractions map straight to panel fractions):
 *    fall-frame waterline  = 0.899 of panel height
 *    side-bath water centre = 0.539 of its image height
 *    initial offset = 0.899 - 0.539 = 0.360
 *  Rendered self-check showed a remaining visual gap, so the parked stop is lower. */
export const F2_PARK_OFFSET = 0.42;
const TURN_DROP_START_SHARE = 0.44;
const SKY_HOLD_FRAC = 0.46;

export interface RenderInstruction {
  /** frame index to draw on the 2D canvas, or null. */
  frameIndex: number | null;
  /** alpha for the primary frame (default 1); used to fade F3 in behind F2. */
  frameIndexAlpha?: number;
  /** skip reduced-motion frame snapping for this frame (opening choreography). */
  exactFrame?: boolean;
  /** optional second frame for a 2D crossfade + its alpha. */
  frameB?: number;
  frameBAlpha?: number;
  /** optional bottom-up reveal layer for the impact -> underwater handoff. */
  bottomRevealFrame?: number;
  bottomRevealProgress?: number;
  /** side-view bath cutout (F2) layer: opacity + vertical offset (fraction of
   *  canvas height; 0 = centered, positive = translated down). */
  sideBathOpacity?: number;
  sideBathOffsetY?: number;
  /** turning (aerial-oblique) bath cutout opacity, drawn centered at the same
   *  scale as F1/F2, with a matching downward drift during the opening move. */
  turnOpacity?: number;
  turnOffsetY?: number;
  /** opaque sky backdrop (grade-matched to the fall frame) shown behind the
   *  parked bath during the opening move: 0 = off. Drawn as the BACK layer so
   *  the falling-girl frame can crossfade in over it seamlessly. */
  skyOpacity?: number;
  /** which webgl texture to show, or null to hide the gl layer. */
  webgl: 'open' | 'close' | null;
  webglOpacity: number;
  /** panel drop-shadow strength 0..1 (defaults to 1 - webglOpacity). Set to 0
   *  for the transparent F2 cutout so no rectangle shows behind it. */
  panelShadow?: number;
  /** active callout text + opacity. */
  callout: string | null;
  calloutKey?: string;
  calloutOpacity: number;
  calloutProgress?: number;
  nerveOverlayOpacity?: number;
}

function beat(m: Manifest, id: string): Beat {
  const b = m.beats.find((x) => x.id === id);
  if (!b) throw new Error('manifest missing beat ' + id);
  return b;
}

function smoothstep(a: number, b: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
}

// ---- OKLab color interpolation (arch doc section 9.3) ----

type Lab = [number, number, number];

function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '');
  return [
    parseInt(h.slice(0, 2), 16),
    parseInt(h.slice(2, 4), 16),
    parseInt(h.slice(4, 6), 16),
  ];
}

function srgbToLinear(c: number): number {
  c /= 255;
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}
function linearToSrgb(c: number): number {
  const v = c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  return Math.round(Math.max(0, Math.min(1, v)) * 255);
}
function rgbToOklab([r, g, b]: [number, number, number]): Lab {
  const lr = srgbToLinear(r);
  const lg = srgbToLinear(g);
  const lb = srgbToLinear(b);
  const l = 0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb;
  const m = 0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb;
  const s = 0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb;
  const l_ = Math.cbrt(l);
  const m_ = Math.cbrt(m);
  const s_ = Math.cbrt(s);
  return [
    0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_,
    1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_,
    0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_,
  ];
}
function oklabToRgbStr([L, a, b]: Lab): string {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;
  const l = l_ ** 3;
  const m = m_ ** 3;
  const s = s_ ** 3;
  const lr = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const lg = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const lb = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;
  return `rgb(${linearToSrgb(lr)}, ${linearToSrgb(lg)}, ${linearToSrgb(lb)})`;
}

export class Timeline {
  private phases: Phase[];
  private bounds: { start: number; end: number }[] = [];
  private calloutText: Record<string, string> = {};
  private colorStops: { g: number; lab: Lab }[] = [];
  private readonly plungeStartFrame: number;
  private readonly impactFrame: number;
  private readonly underwaterFrame: number;

  constructor(m: Manifest) {
    const p1b = beat(m, 'p1b_side').startFrame ?? 0;
    const fallStart = beat(m, 'fall_descent').startFrame ?? 1;
    this.plungeStartFrame = fallStart;
    this.impactFrame = beat(m, 'fall_impact').endFrame ?? 73;
    const plungeEnd = beat(m, 'impact_underwater').endFrame ?? 105;
    this.underwaterFrame = plungeEnd;
    const eyes = beat(m, 'face_eyes_open');
    const eyesStart = eyes.startFrame ?? 106;
    const eyesEnd = eyes.endFrame ?? 122;
    const brainF = beat(m, 'brain').startFrame ?? 123;
    const circF = beat(m, 'circulation').startFrame ?? 124;
    this.calloutText.eyes = eyes.callout?.text ?? '';
    this.calloutText.brain = beat(m, 'brain').callout?.text ?? '';
    this.calloutText.circ = beat(m, 'circulation').callout?.text ?? '';

    // Scroll weights: the plunge is the hero motion so it owns the most scroll.
    this.phases = [
      { kind: 'webgl', tex: 'open', weight: 8 }, // 0  F1: live top-down bath hold
      { kind: 'f1turn', weight: 9 }, // 1  F1 (top-down) -> turning (oblique)
      { kind: 'turnf2', weight: 9 }, // 2  turning (oblique) -> F2 (side-on)
      { kind: 'f2park', weight: 4 }, // 3  F2 slides down to its parked stop and holds
      { kind: 'f2f3', fall: fallStart, weight: 5 }, // 4  bath parked; F3 fades in
      { kind: 'play', from: fallStart, to: plungeEnd, weight: 40 }, // 5 (fall/impact/underwater)
      { kind: 'xfade', from: { frame: plungeEnd }, to: { frame: eyesStart }, weight: 5 }, // 6
      { kind: 'play', from: eyesStart, to: eyesEnd, weight: 12 }, // 7 (face/eyes-open)
      { kind: 'frame', frame: eyesEnd, callout: 'eyes', weight: 9 }, // 8 - held for alarm read
      { kind: 'xfade', from: { frame: eyesEnd }, to: { frame: brainF }, weight: 5 }, // 9
      { kind: 'frame', frame: brainF, callout: 'brain', weight: 9 }, // 10
      { kind: 'xfade', from: { frame: brainF }, to: { frame: circF }, weight: 5 }, // 11
      { kind: 'frame', frame: circF, callout: 'circ', weight: 24 }, // 12 - held for live heart/nerve read
      { kind: 'xfade', from: { frame: circF }, to: { webgl: 'close' }, weight: 5 }, // 13
      { kind: 'webgl', tex: 'close', weight: 10 }, // 14
    ];
    void p1b; // p1b_side is now superseded by the F2 side-bath cutout layer

    const total = this.phases.reduce((s, p) => s + p.weight, 0);
    let acc = 0;
    for (const p of this.phases) {
      const start = acc / total;
      acc += p.weight;
      this.bounds.push({ start, end: acc / total });
    }

    this.buildColorStops();
  }

  /** g within a phase at a given fraction (0..1). */
  private gAt(phaseIdx: number, frac: number): number {
    const b = this.bounds[phaseIdx];
    return b.start + frac * (b.end - b.start);
  }

  /** Curated per-beat surround stops (arch doc section 9.2), anchored to the
   *  matching scroll positions inside the beat scroll ranges. */
  private buildColorStops(): void {
    const stops: { g: number; hex: string }[] = [
      { g: 0.0, hex: '#C9D8E2' }, // Opening (identical to close)
      { g: this.gAt(5, 0.154), hex: '#9CC0DD' }, // Fall (sky/air)
      { g: this.gAt(5, 0.5), hex: '#49A6C6' }, // Impact (whitewater cyan)
      { g: this.gAt(5, 0.904), hex: '#123A5A' }, // Underwater (deep ocean)
      { g: this.gAt(7, 0.1), hex: '#0E2C46' }, // Face relaxed (calm navy)
      { g: this.gAt(7, 0.9), hex: '#15436A' }, // Eyes open (steel-blue jolt)
      { g: this.gAt(9, 0.5), hex: '#1E2A57' }, // Brain (cyber indigo)
      { g: this.gAt(11, 0.5), hex: '#001426' }, // Circulation (image-matched deep navy)
      { g: 1.0, hex: '#C9D8E2' }, // Close (identical to opening)
    ];
    this.colorStops = stops.map((s) => ({ g: s.g, lab: rgbToOklab(hexToRgb(s.hex)) }));
  }

  /** Continuous OKLab-interpolated surround color for a given g. */
  surroundColor(g: number): string {
    const s = this.colorStops;
    if (g <= s[0].g) return oklabToRgbStr(s[0].lab);
    if (g >= s[s.length - 1].g) return oklabToRgbStr(s[s.length - 1].lab);
    for (let i = 0; i < s.length - 1; i++) {
      if (g <= s[i + 1].g) {
        const span = s[i + 1].g - s[i].g;
        const t = span > 0 ? (g - s[i].g) / span : 0;
        const a = s[i].lab;
        const b = s[i + 1].lab;
        return oklabToRgbStr([
          a[0] + (b[0] - a[0]) * t,
          a[1] + (b[1] - a[1]) * t,
          a[2] + (b[2] - a[2]) * t,
        ]);
      }
    }
    return oklabToRgbStr(s[s.length - 1].lab);
  }

  /** Normalized g at which the opening WebGL hold ends (used for load gating). */
  get openingEnd(): number {
    return this.bounds[0].end;
  }

  /** g in [0,1] across the whole pinned scene -> what to render this frame. */
  at(g: number): RenderInstruction {
    const out: RenderInstruction = {
      frameIndex: null,
      webgl: null,
      webglOpacity: 0,
      callout: null,
      calloutOpacity: 0,
    };
    let idx = this.phases.length - 1;
    for (let i = 0; i < this.phases.length; i++) {
      if (g <= this.bounds[i].end) {
        idx = i;
        break;
      }
    }
    const phase = this.phases[idx];
    const b = this.bounds[idx];
    const t = b.end > b.start ? (g - b.start) / (b.end - b.start) : 0;

    switch (phase.kind) {
      case 'webgl':
        out.webgl = phase.tex;
        out.webglOpacity = 1;
        break;
      case 'play': {
        const n = Math.round(phase.from + (phase.to - phase.from) * t);
        if (phase.from === this.plungeStartFrame && phase.to === this.underwaterFrame && n >= this.impactFrame) {
          const revealT = (n - this.impactFrame) / (this.underwaterFrame - this.impactFrame);
          out.frameIndex = this.impactFrame;
          out.exactFrame = true;
          out.bottomRevealFrame = n;
          out.bottomRevealProgress = smoothstep(0, 1, revealT);
        } else {
          out.frameIndex = n;
        }
        break;
      }
      case 'frame': {
        out.frameIndex = phase.frame;
        if (phase.callout) {
          out.callout = this.calloutText[phase.callout];
          out.calloutKey = phase.callout;
          out.calloutProgress = t;
          if (phase.callout === 'circ') {
            out.calloutOpacity = Math.min(smoothstep(0.02, 0.22, t), smoothstep(1, 0.78, t));
            out.nerveOverlayOpacity = Math.min(smoothstep(0, 0.16, t), smoothstep(1, 0.86, t));
          } else {
            out.calloutOpacity = Math.min(smoothstep(0.02, 0.22, t), smoothstep(1, 0.78, t));
          }
        }
        break;
      }
      case 'f1turn': {
        // Live top-down bath (F1, webgl on the top canvas) crossfades OUT while
        // the turning (oblique) bath cutout fades IN on the 2D layer beneath,
        // the camera pitching from overhead while already drifting down.
        const k = smoothstep(0, 1, t);
        const drop = k * F2_PARK_OFFSET * TURN_DROP_START_SHARE;
        out.webgl = 'open';
        out.webglOpacity = 1 - k;
        out.turnOpacity = k;
        out.turnOffsetY = drop;
        out.panelShadow = 0; // transparent cutouts on the surround: no rectangle
        break;
      }
      case 'turnf2': {
        // Turning (oblique) bath crossfades to the side-on bath (F2) while both
        // layers continue down to the parked stop.
        const k = smoothstep(0, 1, t);
        const drop = F2_PARK_OFFSET * (TURN_DROP_START_SHARE + (1 - TURN_DROP_START_SHARE) * k);
        out.turnOpacity = 1 - k;
        out.turnOffsetY = drop;
        out.sideBathOpacity = k;
        out.sideBathOffsetY = drop;
        out.panelShadow = 0;
        break;
      }
      case 'f2park': {
        // Bath (F2) has already reached the parked stop. This beat now holds the
        // bath steady while the opaque SKY backdrop fades in behind it, so by the
        // end we have a clean full sky with the parked bath and NO girl yet.
        out.sideBathOpacity = 1;
        out.sideBathOffsetY = F2_PARK_OFFSET;
        out.skyOpacity = smoothstep(0.35, 1, t); // sky fully present once parked
        out.panelShadow = 0; // transparent cutout on the surround: no rectangle
        break;
      }
      case 'f2f3': {
        // Bath is parked and the sky is full. The falling-girl-with-sky frame
        // (F3) now crossfades in OVER the sky-backdrop; because the backdrop is
        // grade-matched to F3's sky, the girl just "appears" in the same sky.
        // The parked bath stays at the bottom (covering F3's own bottom water
        // so there is no doubled waterline) and hands off to F3 at the very end
        // as F3 becomes the sole opaque layer.
        out.skyOpacity = 1; // held full behind the crossfade
        out.frameIndex = phase.fall;
        out.exactFrame = true; // keep F3 exact even under reduced-motion snapping
        out.frameIndexAlpha = smoothstep(SKY_HOLD_FRAC, 0.72, t);
        out.sideBathOpacity = 1 - smoothstep(0.7, 1, t); // seamless handoff to F3
        out.sideBathOffsetY = F2_PARK_OFFSET; // held at the stop
        out.panelShadow = out.frameIndexAlpha;
        break;
      }
      case 'xfade': {
        const from = phase.from;
        const to = phase.to;
        if ('webgl' in from) {
          out.webgl = from.webgl;
          out.webglOpacity = 1 - t;
          out.frameIndex = (to as { frame: number }).frame;
        } else if ('webgl' in to) {
          out.webgl = to.webgl;
          out.webglOpacity = smoothstep(0.46, 1, t);
          out.frameIndex = (from as { frame: number }).frame;
          out.frameIndexAlpha = 1 - smoothstep(0, 0.42, t);
        } else {
          out.frameIndex = (from as { frame: number }).frame;
          out.frameB = (to as { frame: number }).frame;
          out.frameBAlpha = t;
        }
        break;
      }
    }
    return out;
  }
}
