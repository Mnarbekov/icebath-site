/**
 * WaterLayer - a raw WebGL full-screen quad that renders a still bath image as a
 * texture and adds a real-time, authored effects layer so the opening and closing
 * baths look genuinely ALIVE while preserving the exact photographic still
 * (Rook arch doc section 10, Option A; Iris look-spec section 9.6).
 *
 * We reuse ONE gl canvas for both cinematic bookends: the opening (empty ice bath,
 * top-down) and the close (girl resting in the bath, top-down). Because both source
 * stills share identical framing, swapping the texture loop-closes the piece exactly
 * (Misha's symmetry redline).
 *
 * The bath stills are TRANSPARENT PNGs (transparent outside the oval rim), so the
 * scroll-driven surround color shows through the corners - the bath oval floats on
 * the surround, no grey rectangle. The canvas is therefore created with alpha and
 * cleared to fully transparent each frame; the fragment writes the still's own alpha.
 *
 * Effects are aimed by an AUTHORED RGBA mask per bath (painted by Iris, pixel-aligned
 * to the still, 1536x1024):
 *   R = water region        (apply refraction ripple + caustics here)
 *   G = ice cubes           (0 = none; the grey value doubles as a per-cube phase seed)
 *   B = shine-sweep allow   (a slow travelling specular band may catch here)
 *   A = exclude / protect   (255 = PROTECTED: rim, surround, and the lady; effect *= 1 - A)
 *
 * CRITICAL (Iris): the mask must be uploaded with NO alpha premultiply and NO color
 * conversion, otherwise premultiply zeroes the RGB data wherever A = 0 - which is
 * exactly the water and ice we need to read. See loadMask().
 *
 * Everything is procedural time-based noise, so there is no visible loop seam.
 * Reduced motion sets anim = 0 to freeze all motion to the locked still.
 */

import { type EffectParams, defaultParamsFor } from './waterParams';

const VERT = `
attribute vec2 aPos;
varying vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

const FRAG = `
precision highp float;
varying vec2 vUv;
uniform sampler2D uTex;   // bath still (RGBA, transparent outside the oval)
uniform sampler2D uMask;  // authored RGBA mask (R water, G ice+phase, B shine, A protect)
uniform float uTime;
uniform vec2 uCanvas;
uniform vec2 uImage;
uniform float uAnim;      // 1 = animate, 0 = freeze (reduced motion)

// --- Tunable effect uniforms (see waterParams.ts) -----------------------
uniform float uMaster;                 // master intensity over all effects
uniform float uWarpOn, uCausticOn, uShineOn, uIceOn; // per-effect enables (1/0)
uniform float uWarpAmp, uWarpSpeed, uWarpScale;
uniform float uCausticOpacity, uCausticContrast, uCausticSpeed, uCausticScale;
uniform float uShineBrightness, uShineWidth, uShineSpeed;
uniform float uIceAmp, uIceSpeed;

const float TAU = 6.28318530718;

// object-fit: cover in UV space
vec2 coverUv(vec2 uv) {
  float ca = uCanvas.x / uCanvas.y;
  float ia = uImage.x / uImage.y;
  vec2 s = vec2(1.0);
  if (ca > ia) { s.y = ia / ca; } else { s.x = ca / ia; }
  return (uv - 0.5) * s + 0.5;
}

float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  float a = hash(i), b = hash(i + vec2(1.0, 0.0));
  float c = hash(i + vec2(0.0, 1.0)), d = hash(i + vec2(1.0, 1.0));
  vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

mat2 rot(float a) { float c = cos(a), s = sin(a); return mat2(c, -s, s, c); }

// Fractal noise; each octave is rotated so there are no axis-aligned artifacts.
float fbm(vec2 p) {
  float v = 0.0, a = 0.6;
  for (int i = 0; i < 2; i++) {
    v += a * noise(p);
    p = rot(0.5) * p * 2.03 + vec2(19.1, 7.3);
    a *= 0.5;
  }
  return v;
}

// A domain that evolves IN PLACE: slow rotation about the oval centre plus a
// gentle breathing scale. No single-vector scroll, so nothing marches across
// and no parallel wave fronts can form. Speed + spatial scale are tunable.
vec2 evolveDomain(vec2 uv, float tt) {
  vec2 p = uv - 0.5;
  p = rot(tt * 0.10 * uWarpSpeed) * p;
  p *= (1.0 + 0.05 * sin(tt * 0.09 * uWarpSpeed));
  return p * uWarpScale + 0.5;
}

void main() {
  vec2 uv = coverUv(vUv);
  vec2 cuv = clamp(uv, 0.0, 1.0);

  vec4 m = texture2D(uMask, cuv);
  float water   = m.r;
  float ice     = m.g;            // nonzero => a cube; value = per-cube phase seed
  float shineOk = m.b;
  float protect = m.a;            // 1 = protected (rim / surround / lady)
  float freeAll = 1.0 - protect;  // effects only allowed where NOT protected

  float t = uTime * uAnim;
  float waterEff = water * freeAll;

  // --- Organic domain-warped water field (shared by warp + caustics) -------
  // Two-level domain warp of an in-place-evolving domain = curling, cloud-like
  // motion with NO linear fronts and no tiling bands (replaces the old
  // directional refraction ripple Misha disliked).
  vec2 dq = evolveDomain(uv, t);
  vec2 wv = vec2(fbm(dq), fbm(dq + vec2(5.2, 1.3)));
  vec2 warpUV = dq + 3.5 * wv;

  // --- 1. Organic warp displacement (subtle liquid underlayer only) --------
  // Reuse the swirling warp field (wv) as a divergence-free-looking vector so we
  // add no extra noise cost. Tiny amplitude so it never bends ice or the rim.
  vec2 warpDisp = (wv - 0.5) * uWarpAmp * uWarpOn * uMaster * waterEff;

  // --- 2. Per-cube ice bob (rigid, phase-offset by the G grey value) -------
  // Offset the SAMPLED uv a few pixels so the baked cube visibly rises, settles
  // and micro-tilts. Kept small enough that no hole is revealed behind it.
  float phase = ice * TAU * 3.7;
  float bob = sin(t * 1.15 * uIceSpeed + phase) * (4.0 / uImage.y);        // vertical rise/settle
  float sway = sin(t * 0.9 * uIceSpeed + phase * 1.3) * (2.0 / uImage.x);  // faint horizontal tilt
  vec2 iceDisp = vec2(sway, -bob) * step(0.02, ice) * uIceAmp * uIceOn * uMaster;

  vec2 sampleUv = clamp(cuv + warpDisp + iceDisp, 0.0, 1.0);
  vec3 col = texture2D(uTex, sampleUv).rgb;
  // Use the UNDISPLACED alpha so the oval rim stays perfectly crisp.
  float alpha = texture2D(uTex, cuv).a;

  // --- 3. Animated caustics on the water (PRIMARY motion) -----------------
  // The curling light Misha likes. Fed by the same swirling warp field so it
  // reads as coherent moving light, not sparkle. Optional extra in-place drift.
  vec2 cDrift = vec2(cos(t * uCausticSpeed * 0.6), sin(t * uCausticSpeed * 0.45)) * (uCausticSpeed * 0.25);
  float caustic = pow(clamp(fbm(warpUV * uCausticScale + cDrift) * 1.18 + 0.02, 0.0, 1.0), uCausticContrast);
  col += caustic * waterEff * uCausticOpacity * uCausticOn * uMaster * vec3(0.72, 0.9, 1.0) * uAnim;

  // --- 4. Travelling specular shine sweep (SECONDARY accent) --------------
  // One broad, feathered highlight band drifting slowly across the shine-allow
  // area (single sweep). Brightness / width / speed are tunable.
  float ang = t * 0.11 * uShineSpeed;
  vec2 dir = vec2(cos(ang), sin(ang));
  float coord = dot(uv - 0.5, dir);
  float center = (fract(t * 0.085 * uShineSpeed) - 0.5) * 1.2;   // travels across the surface
  float band = smoothstep(uShineWidth, 0.0, abs(coord - center));
  col += band * shineOk * freeAll * uShineBrightness * uShineOn * uMaster * vec3(0.85, 0.95, 1.0) * uAnim;

  gl_FragColor = vec4(col, alpha);
}`;

function compile(gl: WebGLRenderingContext, type: number, src: string): WebGLShader {
  const sh = gl.createShader(type)!;
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    throw new Error('shader compile: ' + gl.getShaderInfoLog(sh));
  }
  return sh;
}

interface BathEntry {
  tex: WebGLTexture;
  mask: WebGLTexture | null;
  w: number;
  h: number;
}

export class WaterLayer {
  private gl: WebGLRenderingContext;
  private prog: WebGLProgram;
  private entries = new Map<string, BathEntry>();
  private current: string | null = null;
  private loc: Record<string, WebGLUniformLocation | null> = {};
  private cw = 1;
  private ch = 1;
  // Per-bath tunable effect parameters. Defaults reproduce the baked look; the
  // water lab overrides these live via setParams().
  private paramsByBath = new Map<string, EffectParams>();
  // A neutral 1x1 fully-protected mask so a bath with no mask still renders as
  // the plain still (protect = 1 => every effect is zeroed).
  private fallbackMask: WebGLTexture;

  constructor(canvas: HTMLCanvasElement) {
    // alpha + straight (non-premultiplied) so the transparent bath oval composites
    // cleanly over the scroll-driven surround color behind the canvas.
    const gl = canvas.getContext('webgl', {
      alpha: true,
      premultipliedAlpha: false,
      antialias: true,
    });
    if (!gl) throw new Error('WebGL unavailable');
    this.gl = gl;

    const prog = gl.createProgram()!;
    gl.attachShader(prog, compile(gl, gl.VERTEX_SHADER, VERT));
    gl.attachShader(prog, compile(gl, gl.FRAGMENT_SHADER, FRAG));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      throw new Error('program link: ' + gl.getProgramInfoLog(prog));
    }
    this.prog = prog;
    gl.useProgram(prog);

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
      gl.STATIC_DRAW,
    );
    const aPos = gl.getAttribLocation(prog, 'aPos');
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

    for (const u of [
      'uTex', 'uMask', 'uTime', 'uCanvas', 'uImage', 'uAnim', 'uMaster',
      'uWarpOn', 'uCausticOn', 'uShineOn', 'uIceOn',
      'uWarpAmp', 'uWarpSpeed', 'uWarpScale',
      'uCausticOpacity', 'uCausticContrast', 'uCausticSpeed', 'uCausticScale',
      'uShineBrightness', 'uShineWidth', 'uShineSpeed',
      'uIceAmp', 'uIceSpeed',
    ]) {
      this.loc[u] = gl.getUniformLocation(prog, u);
    }

    // 1x1 protect=1 (A=255) mask => no effect, plain still.
    this.fallbackMask = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, this.fallbackMask);
    gl.texImage2D(
      gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE,
      new Uint8Array([0, 0, 0, 255]),
    );
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  }

  private makeTex(bmp: ImageBitmap, opts: { premultiply: boolean }): WebGLTexture {
    const gl = this.gl;
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 1);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, opts.premultiply);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bmp);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    // restore defaults
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    return tex;
  }

  /** Load a bath still. Transparent PNG expected (alpha outside the oval). */
  loadTexture(name: string, bmp: ImageBitmap): void {
    // The still is a normal image: premultiply is fine for the color channels.
    const tex = this.makeTex(bmp, { premultiply: true });
    const existing = this.entries.get(name);
    this.entries.set(name, {
      tex,
      mask: existing?.mask ?? null,
      w: bmp.width,
      h: bmp.height,
    });
    if (!this.current) this.current = name;
  }

  /**
   * Load the authored effects mask for a bath.
   * MUST be a bitmap decoded with premultiplyAlpha:'none' + colorSpaceConversion:'none'
   * (see main.ts). We upload with premultiply = FALSE so the RGB payload survives
   * wherever A = 0 - the water and ice we need to animate (Iris caveat).
   */
  loadMask(name: string, bmp: ImageBitmap): void {
    const tex = this.makeTex(bmp, { premultiply: false });
    const existing = this.entries.get(name);
    if (existing) {
      existing.mask = tex;
    } else {
      this.entries.set(name, { tex: this.fallbackMask, mask: tex, w: bmp.width, h: bmp.height });
    }
  }

  setTexture(name: string): void {
    if (this.entries.has(name)) this.current = name;
  }

  /**
   * Live-upload a hand-painted mask (raw straight-alpha RGBA bytes, top-down,
   * length = w*h*4) as the effects mask for a bath. Used by the mask painter so
   * the shader preview gates immediately as Misha paints.
   *
   * NOTE: UNPACK_FLIP_Y_WEBGL has NO effect on texImage2D from an ArrayBufferView
   * (it only applies to DOM/ImageBitmap sources), but the ImageBitmap masks ARE
   * uploaded with FLIP_Y = 1. So to land in the SAME orientation we flip the rows
   * here manually. Premultiply stays OFF so RGB survives where A = 0 (the water /
   * ice we animate) - the whole mask contract.
   */
  loadMaskFromPixels(name: string, w: number, h: number, pixels: Uint8Array): void {
    const gl = this.gl;
    const row = w * 4;
    const flipped = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      flipped.set(pixels.subarray(y * row, y * row + row), (h - 1 - y) * row);
    }
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, flipped);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    const e = this.entries.get(name);
    if (e) {
      if (e.mask && e.mask !== this.fallbackMask) gl.deleteTexture(e.mask);
      e.mask = tex;
      e.w = w;
      e.h = h;
    } else {
      this.entries.set(name, { tex: this.fallbackMask, mask: tex, w, h });
    }
  }

  /**
   * Read the current mask texture back to straight-alpha RGBA bytes (top-down,
   * length = w*h*4). Used by the mask painter's "Load existing mask" so Misha can
   * edit Iris's version. This is the only LOSSLESS way to read the mask: drawing
   * it to a 2D canvas would premultiply and wipe RGB where A = 0. We attach the
   * mask texture to a framebuffer and readPixels (which returns rows bottom-up,
   * so we flip back to top-down).
   */
  readMaskPixels(name: string): { pixels: Uint8Array; w: number; h: number } | null {
    const gl = this.gl;
    const e = this.entries.get(name);
    if (!e || !e.mask) return null;
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, e.mask, 0);
    let result: { pixels: Uint8Array; w: number; h: number } | null = null;
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE) {
      const w = e.w;
      const h = e.h;
      const bottomUp = new Uint8Array(w * h * 4);
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, bottomUp);
      const row = w * 4;
      const topDown = new Uint8Array(w * h * 4);
      for (let y = 0; y < h; y++) {
        topDown.set(bottomUp.subarray(y * row, y * row + row), (h - 1 - y) * row);
      }
      result = { pixels: topDown, w, h };
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.deleteFramebuffer(fb);
    return result;
  }

  /** Get the current effect params for a bath (defaults if never set). */
  getParams(name: string): EffectParams {
    return this.paramsByBath.get(name) ?? defaultParamsFor(name);
  }

  /** Live-override the effect params for a bath (used by the water lab). */
  setParams(name: string, params: EffectParams): void {
    this.paramsByBath.set(name, params);
  }

  resize(w: number, h: number): void {
    this.cw = w;
    this.ch = h;
    this.gl.canvas.width = w;
    this.gl.canvas.height = h;
    this.gl.viewport(0, 0, w, h);
  }

  /** timeMs = elapsed ms; anim = 1 to animate, 0 to freeze (reduced motion). */
  render(timeMs: number, anim: number): void {
    const gl = this.gl;
    if (!this.current) return;
    const e = this.entries.get(this.current)!;
    const p = this.getParams(this.current);

    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    gl.useProgram(this.prog);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, e.tex);
    gl.uniform1i(this.loc.uTex, 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, e.mask ?? this.fallbackMask);
    gl.uniform1i(this.loc.uMask, 1);

    gl.uniform1f(this.loc.uTime, timeMs / 1000);
    gl.uniform2f(this.loc.uCanvas, this.cw, this.ch);
    gl.uniform2f(this.loc.uImage, e.w, e.h);
    gl.uniform1f(this.loc.uAnim, anim);

    gl.uniform1f(this.loc.uMaster, p.master);
    gl.uniform1f(this.loc.uWarpOn, p.warpOn ? 1 : 0);
    gl.uniform1f(this.loc.uCausticOn, p.causticOn ? 1 : 0);
    gl.uniform1f(this.loc.uShineOn, p.shineOn ? 1 : 0);
    gl.uniform1f(this.loc.uIceOn, p.iceOn ? 1 : 0);
    gl.uniform1f(this.loc.uWarpAmp, p.warpAmp);
    gl.uniform1f(this.loc.uWarpSpeed, p.warpSpeed);
    gl.uniform1f(this.loc.uWarpScale, p.warpScale);
    gl.uniform1f(this.loc.uCausticOpacity, p.causticOpacity);
    gl.uniform1f(this.loc.uCausticContrast, p.causticContrast);
    gl.uniform1f(this.loc.uCausticSpeed, p.causticSpeed);
    gl.uniform1f(this.loc.uCausticScale, p.causticScale);
    gl.uniform1f(this.loc.uShineBrightness, p.shineBrightness);
    gl.uniform1f(this.loc.uShineWidth, p.shineWidth);
    gl.uniform1f(this.loc.uShineSpeed, p.shineSpeed);
    gl.uniform1f(this.loc.uIceAmp, p.iceAmp);
    gl.uniform1f(this.loc.uIceSpeed, p.iceSpeed);

    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }
}
