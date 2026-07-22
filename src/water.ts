/**
 * WaterLayer - a raw WebGL full-screen quad that renders a still bath image as a
 * texture with a real-time animated water shimmer (Rook arch doc section 3).
 *
 * We reuse ONE gl canvas for both cinematic bookends: the opening (empty ice
 * bath, top-down) and the close (girl resting in the bath, top-down). Because
 * both source stills share identical framing, swapping the texture loop-closes
 * the piece exactly (Misha's symmetry redline).
 *
 * The shimmer is confined to the water region via a blue/saturation mask so the
 * bath rim, the neutral surround and the figure stay stable while the water
 * ripples and a specular highlight drifts across it - genuinely "alive", not a
 * looping video.
 */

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
uniform sampler2D uTex;
uniform float uTime;
uniform vec2 uCanvas;
uniform vec2 uImage;
uniform float uAnim;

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

void main() {
  vec2 uv = coverUv(vUv);
  vec2 cuv = clamp(uv, 0.0, 1.0);
  vec3 base = texture2D(uTex, cuv).rgb;

  // Water = bright and blue-dominant. Rim/surround/figure fail this mask.
  float blueness = clamp((base.b - base.r) * 2.5, 0.0, 1.0);
  float lum = dot(base, vec3(0.299, 0.587, 0.114));
  float mask = blueness * smoothstep(0.15, 0.55, lum);

  float t = uTime * uAnim;
  float n1 = noise(uv * 18.0 + vec2(t * 0.05, t * 0.03));
  float n2 = noise(uv * 30.0 - vec2(t * 0.04, t * 0.06));
  vec2 disp = (vec2(n1, n2) - 0.5) * 0.010 * mask;

  vec3 col = texture2D(uTex, clamp(uv + disp, 0.0, 1.0)).rgb;

  float spec = pow(noise(uv * 42.0 + vec2(-t * 0.08, t * 0.05)), 6.0);
  col += spec * mask * 0.35 * vec3(0.8, 0.95, 1.0);

  gl_FragColor = vec4(col, 1.0);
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

export class WaterLayer {
  private gl: WebGLRenderingContext;
  private prog: WebGLProgram;
  private textures = new Map<string, { tex: WebGLTexture; w: number; h: number }>();
  private current: string | null = null;
  private loc: Record<string, WebGLUniformLocation | null> = {};
  private cw = 1;
  private ch = 1;

  constructor(canvas: HTMLCanvasElement) {
    const gl = canvas.getContext('webgl', { alpha: false, antialias: true });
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
    // two triangles covering clip space
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
      gl.STATIC_DRAW,
    );
    const aPos = gl.getAttribLocation(prog, 'aPos');
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

    for (const u of ['uTex', 'uTime', 'uCanvas', 'uImage', 'uAnim']) {
      this.loc[u] = gl.getUniformLocation(prog, u);
    }
  }

  loadTexture(name: string, bmp: ImageBitmap): void {
    const gl = this.gl;
    const tex = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, bmp);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    this.textures.set(name, { tex, w: bmp.width, h: bmp.height });
    if (!this.current) this.current = name;
  }

  setTexture(name: string): void {
    if (this.textures.has(name)) this.current = name;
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
    const t = this.textures.get(this.current)!;
    gl.useProgram(this.prog);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, t.tex);
    gl.uniform1i(this.loc.uTex, 0);
    gl.uniform1f(this.loc.uTime, timeMs / 1000);
    gl.uniform2f(this.loc.uCanvas, this.cw, this.ch);
    gl.uniform2f(this.loc.uImage, t.w, t.h);
    gl.uniform1f(this.loc.uAnim, anim);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
  }
}
