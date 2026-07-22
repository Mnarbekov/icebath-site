/**
 * Shared tunable parameters for the live-water effect shader (water.ts).
 *
 * These are the EXACT knobs the WebGL bath shader reads as uniforms. The main
 * scroll site uses the presets below (OPENING_PARAMS / CLOSE_PARAMS) which
 * reproduce the current baked look 1:1. The standalone water lab
 * (/water-lab.html) drives the same fields live via sliders, so any values
 * Misha settles on map directly back into these presets.
 */

export interface EffectParams {
  // per-effect on/off (isolate a single effect to see what it contributes)
  warpOn: boolean;
  causticOn: boolean;
  shineOn: boolean;
  iceOn: boolean;

  // Organic domain-warp displacement (the subtle liquid underlayer).
  warpAmp: number; // texture-sample displacement amplitude (UV units)
  warpSpeed: number; // field evolution speed multiplier
  warpScale: number; // field spatial scale (higher = finer swirls)

  // Animated caustics (the curling light; usually the primary motion).
  causticOpacity: number; // additive strength
  causticContrast: number; // pow() exponent - higher = crisper light veins
  causticSpeed: number; // extra swirl drift for the caustic sample (0 = none)
  causticScale: number; // caustic sample frequency multiplier

  // Travelling specular shine sweep (secondary accent).
  shineBrightness: number; // peak brightness of the band
  shineWidth: number; // feathered half-width of the band
  shineSpeed: number; // sweep travel/rotation speed multiplier

  // Per-cube rigid ice bob.
  iceAmp: number; // bob/sway amplitude multiplier
  iceSpeed: number; // bob/sway speed multiplier

  // Global.
  master: number; // master intensity over all four effects
}

/** Opening empty bath - current baked pass-2 look. */
export const OPENING_PARAMS: EffectParams = {
  warpOn: false,
  causticOn: false,
  shineOn: true,
  iceOn: true,

  warpAmp: 0.057,
  warpSpeed: 1.3,
  warpScale: 3.2,

  causticOpacity: 0.41,
  causticContrast: 2.0,
  causticSpeed: 0.0,
  causticScale: 1.0,

  shineBrightness: 0.19,
  shineWidth: 0.34,
  shineSpeed: 1.0,

  iceAmp: 2.0,
  iceSpeed: 0.95,

  master: 1.34,
};

/**
 * Close bath (girl resting) - Misha-approved playground tune (2026-07-22),
 * driving the live close bookend with the corrected waterline mask. Defined
 * explicitly (not spread from OPENING) so tuning the opening never disturbs it.
 */
export const CLOSE_PARAMS: EffectParams = {
  warpOn: false,
  causticOn: true,
  shineOn: true,
  iceOn: false,

  warpAmp: 0.024,
  warpSpeed: 1.3,
  warpScale: 3.2,

  causticOpacity: 0.34,
  causticContrast: 2.0,
  causticSpeed: 0.3,
  causticScale: 1.0,

  shineBrightness: 0.11,
  shineWidth: 0.25,
  shineSpeed: 0.5,

  iceAmp: 1.0,
  iceSpeed: 1.0,

  master: 1.0,
};

export function defaultParamsFor(name: string): EffectParams {
  return name === 'close' ? { ...CLOSE_PARAMS } : { ...OPENING_PARAMS };
}
