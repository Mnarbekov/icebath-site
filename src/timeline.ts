/**
 * Timeline - turns the manifest beats into an ordered list of scroll phases and,
 * for any global scroll progress g in [0,1], returns exactly what to render.
 *
 * Transition types come straight from the manifest / architecture doc section 8.2:
 *  - "morph" beats (the plunge frames 1..105 and the eyes-open frames 106..122)
 *    are baked RIFE runs, so we just PLAY through them frame by frame.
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
  | { kind: 'webgl'; tex: 'open' | 'close'; text?: boolean; weight: number }
  | { kind: 'play'; from: number; to: number; weight: number }
  | { kind: 'frame'; frame: number; callout?: string; weight: number }
  | { kind: 'xfade'; from: State; to: State; weight: number };

export interface RenderInstruction {
  /** frame index to draw on the 2D canvas, or null. */
  frameIndex: number | null;
  /** optional second frame for a 2D crossfade + its alpha. */
  frameB?: number;
  frameBAlpha?: number;
  /** which webgl texture to show, or null to hide the gl layer. */
  webgl: 'open' | 'close' | null;
  webglOpacity: number;
  /** opening "JUMP / scroll to jump in" overlay opacity. */
  introTextOpacity: number;
  /** active callout text + opacity. */
  callout: string | null;
  calloutOpacity: number;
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

export class Timeline {
  private phases: Phase[];
  private bounds: { start: number; end: number }[] = [];
  private calloutText: Record<string, string> = {};

  constructor(m: Manifest) {
    const p1b = beat(m, 'p1b_side').startFrame ?? 0;
    const fallStart = beat(m, 'fall_descent').startFrame ?? 1;
    const plungeEnd = beat(m, 'impact_underwater').endFrame ?? 105;
    const eyes = beat(m, 'face_eyes_open');
    const eyesStart = eyes.startFrame ?? 106;
    const eyesEnd = eyes.endFrame ?? 122;
    const brainF = beat(m, 'brain').startFrame ?? 123;
    const circF = beat(m, 'circulation').startFrame ?? 124;
    this.calloutText.brain = beat(m, 'brain').callout?.text ?? '';
    this.calloutText.circ = beat(m, 'circulation').callout?.text ?? '';

    // Scroll weights: the plunge is the hero motion so it owns the most scroll.
    this.phases = [
      { kind: 'webgl', tex: 'open', text: true, weight: 8 },
      { kind: 'xfade', from: { webgl: 'open' }, to: { frame: p1b }, weight: 4 },
      { kind: 'xfade', from: { frame: p1b }, to: { frame: fallStart }, weight: 3 },
      { kind: 'play', from: fallStart, to: plungeEnd, weight: 40 },
      { kind: 'xfade', from: { frame: plungeEnd }, to: { frame: eyesStart }, weight: 5 },
      { kind: 'play', from: eyesStart, to: eyesEnd, weight: 12 },
      { kind: 'xfade', from: { frame: eyesEnd }, to: { frame: brainF }, weight: 5 },
      { kind: 'frame', frame: brainF, callout: 'brain', weight: 9 },
      { kind: 'xfade', from: { frame: brainF }, to: { frame: circF }, weight: 5 },
      { kind: 'frame', frame: circF, callout: 'circ', weight: 9 },
      { kind: 'xfade', from: { frame: circF }, to: { webgl: 'close' }, weight: 5 },
      { kind: 'webgl', tex: 'close', weight: 10 },
    ];

    const total = this.phases.reduce((s, p) => s + p.weight, 0);
    let acc = 0;
    for (const p of this.phases) {
      const start = acc / total;
      acc += p.weight;
      this.bounds.push({ start, end: acc / total });
    }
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
      introTextOpacity: 0,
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
        if (phase.text) out.introTextOpacity = 1;
        break;
      case 'play': {
        const n = Math.round(phase.from + (phase.to - phase.from) * t);
        out.frameIndex = n;
        break;
      }
      case 'frame': {
        out.frameIndex = phase.frame;
        if (phase.callout) {
          out.callout = this.calloutText[phase.callout];
          // fade in over first 25%, hold, fade out over last 25%
          out.calloutOpacity = Math.min(smoothstep(0, 0.25, t), smoothstep(1, 0.75, t));
        }
        break;
      }
      case 'xfade': {
        const from = phase.from;
        const to = phase.to;
        if ('webgl' in from) {
          // webgl -> frame: fade gl out, frame shown underneath
          out.webgl = from.webgl;
          out.webglOpacity = 1 - t;
          out.frameIndex = (to as { frame: number }).frame;
        } else if ('webgl' in to) {
          // frame -> webgl: fade gl in over the held frame
          out.webgl = to.webgl;
          out.webglOpacity = t;
          out.frameIndex = (from as { frame: number }).frame;
        } else {
          // frame -> frame: 2D alpha blend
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
