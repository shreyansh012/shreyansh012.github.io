// Raw WebGL2 renderer: glow sprites, rays, bloom. No library.
// Point vertex: x y z  r g b a  size type          (9 floats)
// Line  vertex: x y z  r g b a  u head dash        (10 floats)

const PT_VS = `#version 300 es
in vec3 a_pos; in vec4 a_col; in float a_size; in float a_type;
uniform mat4 u_vp; uniform float u_px; uniform float u_maxPt; uniform vec2 u_fog;
out vec4 v_col; out float v_type; out float v_fog;
void main(){
  vec4 c = u_vp * vec4(a_pos, 1.0);
  if (c.w <= 0.02) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); gl_PointSize = 0.0; return; }
  gl_Position = c;
  float s = a_size * u_px / c.w;
  gl_PointSize = clamp(s, 1.0, u_maxPt);
  v_col = a_col; v_col.a *= min(1.0, s);
  v_type = a_type;
  v_fog = smoothstep(u_fog.x, u_fog.y, c.w);
}`;

const PT_FS = `#version 300 es
precision mediump float;
in vec4 v_col; in float v_type; in float v_fog;
uniform float u_light; uniform float u_fogMin; uniform float u_time;
out vec4 o;
void main(){
  vec2 p = gl_PointCoord * 2.0 - 1.0;
  float d = length(p);
  if (d > 1.0) discard;
  int t = int(v_type + 0.5);
  float fog = mix(1.0, u_fogMin, v_fog);
  vec3 rgb = v_col.rgb;
  float a = 0.0;
  if (u_light < 0.5) {
    if (t == 0) {
      float core = smoothstep(0.42, 0.0, d);
      float halo = exp(-d * d * 4.2);
      a = halo * 0.62 + core;
      rgb = rgb + vec3(core * 0.35);
    } else if (t == 1) {
      float ring = smoothstep(0.09, 0.0, abs(d - 0.82));
      a = ring + exp(-d * d * 3.0) * 0.22;
    } else if (t == 2) {
      float core = smoothstep(0.2, 0.0, d);
      float halo = exp(-d * d * 5.0) * 0.55;
      float fl = (exp(-abs(p.x) * 16.0) * exp(-abs(p.y) * 2.4) + exp(-abs(p.y) * 16.0) * exp(-abs(p.x) * 2.4)) * 0.6;
      a = core * 1.4 + halo + fl;
      rgb = mix(rgb, vec3(1.0), core);
    } else {
      float ang = atan(p.y, p.x);
      float dash = step(0.5, fract(ang * 1.2732395));
      a = smoothstep(0.09, 0.0, abs(d - 0.82)) * dash;
    }
    o = vec4(rgb * a * v_col.a * fog, 1.0);
  } else {
    if (t == 0) {
      float disc = smoothstep(0.58, 0.46, d);
      float halo = exp(-d * d * 7.0) * 0.2;
      a = max(disc, halo);
    } else if (t == 1) {
      a = smoothstep(0.1, 0.0, abs(d - 0.82));
    } else if (t == 2) {
      float disc = smoothstep(0.34, 0.26, d);
      float ring = smoothstep(0.09, 0.0, abs(d - 0.66));
      a = max(disc, ring);
    } else {
      float ang = atan(p.y, p.x);
      a = smoothstep(0.09, 0.0, abs(d - 0.82)) * step(0.5, fract(ang * 1.2732395));
    }
    o = vec4(rgb, a * v_col.a * fog);
  }
}`;

const LN_VS = `#version 300 es
in vec3 a_pos; in vec4 a_col; in float a_u; in float a_head; in float a_dash;
uniform mat4 u_vp; uniform vec2 u_fog;
out vec4 v_col; out float v_u; out float v_head; out float v_dash; out float v_fog;
void main(){
  vec4 c = u_vp * vec4(a_pos, 1.0);
  gl_Position = c;
  v_col = a_col; v_u = a_u; v_head = a_head; v_dash = a_dash;
  v_fog = smoothstep(u_fog.x, u_fog.y, max(c.w, 0.0));
}`;

const LN_FS = `#version 300 es
precision mediump float;
in vec4 v_col; in float v_u; in float v_head; in float v_dash; in float v_fog;
uniform float u_light; uniform float u_fogMin;
out vec4 o;
void main(){
  float a = v_col.a;
  if (v_head >= 0.0) {
    if (v_u > v_head) discard;
    float k = v_head - v_u;
    float tail = clamp(1.0 - k * 2.2, 0.0, 1.0);
    float glow = exp(-k * k * 380.0) * 1.5;
    a = a * (0.22 + 0.78 * tail) + glow * v_col.a;
  }
  if (v_dash > 0.5 && fract(v_u * v_dash) > 0.55) discard;
  a *= mix(1.0, u_fogMin, v_fog);
  if (u_light < 0.5) o = vec4(v_col.rgb * a, 1.0);
  else o = vec4(v_col.rgb, a);
}`;

const FS_VS = `#version 300 es
void main(){
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const BLUR_FS = `#version 300 es
precision mediump float;
uniform sampler2D u_tex; uniform vec2 u_dir; uniform vec2 u_res;
out vec4 o;
void main(){
  vec2 uv = gl_FragCoord.xy / u_res;
  vec3 s = texture(u_tex, uv).rgb * 0.227027;
  s += texture(u_tex, uv + u_dir * 1.3846154).rgb * 0.3162162;
  s += texture(u_tex, uv - u_dir * 1.3846154).rgb * 0.3162162;
  s += texture(u_tex, uv + u_dir * 3.2307692).rgb * 0.0702703;
  s += texture(u_tex, uv - u_dir * 3.2307692).rgb * 0.0702703;
  o = vec4(s, 1.0);
}`;

const COMP_FS = `#version 300 es
precision highp float;
uniform sampler2D u_scene; uniform sampler2D u_b1; uniform sampler2D u_b2;
uniform vec2 u_res; uniform float u_time; uniform float u_still; uniform vec2 u_center;
out vec4 o;
float hash(vec2 p){ p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
void main(){
  vec2 uv = gl_FragCoord.xy / u_res;
  vec3 scene = texture(u_scene, uv).rgb;
  vec3 b1 = texture(u_b1, uv).rgb;
  vec3 b2 = texture(u_b2, uv).rgb;
  float glow = smoothstep(0.95, 0.0, length((uv - u_center) * vec2(u_res.x / u_res.y, 1.0)));
  vec3 bg = mix(vec3(0.010, 0.014, 0.034), vec3(0.030, 0.046, 0.115), glow * glow);
  bg += vec3(0.020, 0.008, 0.045) * smoothstep(0.7, 0.0, length(uv - vec2(0.18, 0.88)));
  vec2 g = floor(gl_FragCoord.xy / 2.0);
  float h = hash(g);
  float star = step(0.9972, h) * (0.35 + 0.65 * sin(u_time * 0.7 * u_still + h * 90.0));
  bg += vec3(0.5, 0.6, 0.9) * star * 0.16;
  vec3 col = bg + scene + b1 * 0.5 + b2 * 0.85;
  col = col / (1.0 + col * 0.28);
  float vig = smoothstep(1.25, 0.35, length((uv - 0.5) * vec2(1.0, 0.9)));
  col *= mix(0.7, 1.0, vig);
  col += (hash(gl_FragCoord.xy + u_time) - 0.5) / 255.0;
  o = vec4(col, 1.0);
}`;

function compile(gl, type, src) {
  const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error("shader: " + gl.getShaderInfoLog(s));
  return s;
}
function program(gl, vs, fs) {
  const p = gl.createProgram();
  gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, vs)); gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error("link: " + gl.getProgramInfoLog(p));
  const u = {}; const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < n; i++) { const info = gl.getActiveUniform(p, i); u[info.name] = gl.getUniformLocation(p, info.name); }
  return { p, u };
}

export class GLRenderer {
  constructor(canvas, { onLost } = {}) {
    this.canvas = canvas; this.kind = "webgl2";
    const gl = canvas.getContext("webgl2", { alpha: false, antialias: false, depth: false, stencil: false, powerPreference: "high-performance" });
    if (!gl) throw new Error("no webgl2");
    this.gl = gl;
    canvas.addEventListener("webglcontextlost", (e) => { e.preventDefault(); this.lost = true; onLost && onLost(); });
    this.pt = program(gl, PT_VS, PT_FS);
    this.ln = program(gl, LN_VS, LN_FS);
    this.blur = program(gl, FS_VS, BLUR_FS);
    this.comp = program(gl, FS_VS, COMP_FS);
    this.maxPt = Math.min(gl.getParameter(gl.ALIASED_POINT_SIZE_RANGE)[1] || 64, 256);
    this.vaoPt = gl.createVertexArray(); this.vboPt = gl.createBuffer();
    gl.bindVertexArray(this.vaoPt); gl.bindBuffer(gl.ARRAY_BUFFER, this.vboPt);
    this._attrs(this.pt.p, [["a_pos", 3], ["a_col", 4], ["a_size", 1], ["a_type", 1]], 9);
    this.vaoLn = gl.createVertexArray(); this.vboLn = gl.createBuffer();
    gl.bindVertexArray(this.vaoLn); gl.bindBuffer(gl.ARRAY_BUFFER, this.vboLn);
    this._attrs(this.ln.p, [["a_pos", 3], ["a_col", 4], ["a_u", 1], ["a_head", 1], ["a_dash", 1]], 10);
    gl.bindVertexArray(null);
    this.vaoEmpty = gl.createVertexArray();
    this.cap = { pt: 0, ln: 0 };
    this.fbo = null; this.w = 0; this.h = 0;
  }
  _attrs(p, spec, stride) {
    const gl = this.gl; let off = 0;
    for (const [name, size] of spec) {
      const loc = gl.getAttribLocation(p, name);
      gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, size, gl.FLOAT, false, stride * 4, off * 4); off += size;
    }
  }
  _tex(w, h) {
    const gl = this.gl, t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const f = gl.createFramebuffer(); gl.bindFramebuffer(gl.FRAMEBUFFER, f);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t, 0);
    return { t, f, w, h };
  }
  resize(w, h) {
    const gl = this.gl;
    this.canvas.width = w; this.canvas.height = h; this.w = w; this.h = h;
    if (this.fbo) for (const k of Object.keys(this.fbo)) { gl.deleteTexture(this.fbo[k].t); gl.deleteFramebuffer(this.fbo[k].f); }
    const hw = Math.max(2, w >> 1), hh = Math.max(2, h >> 1), qw = Math.max(2, w >> 2), qh = Math.max(2, h >> 2);
    this.fbo = { scene: this._tex(w, h), a: this._tex(hw, hh), b: this._tex(hw, hh), c: this._tex(qw, qh), d: this._tex(qw, qh) };
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }
  _upload(vbo, data, count, floats, key) {
    const gl = this.gl; gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    if (this.cap[key] < data.length) { gl.bufferData(gl.ARRAY_BUFFER, data.byteLength, gl.DYNAMIC_DRAW); this.cap[key] = data.length; }
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, data, 0, count * floats);
  }
  // f: { vp, theme, time, still, points, nPoints, lines, nLines (vertices), px, center:[x,y] }
  render(f) {
    const gl = this.gl; if (this.lost || !this.fbo) return;
    const light = f.theme === "light";
    const target = light ? null : this.fbo.scene.f;
    gl.bindFramebuffer(gl.FRAMEBUFFER, target);
    gl.viewport(0, 0, this.w, this.h);
    gl.disable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    if (light) { gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA); gl.clearColor(0.957, 0.945, 0.918, 1); }
    else { gl.blendFunc(gl.ONE, gl.ONE); gl.clearColor(0, 0, 0, 1); }
    gl.clear(gl.COLOR_BUFFER_BIT);
    const fogMin = light ? 0.45 : 0.2;
    // lines first so points sit on top
    if (f.nLines) {
      gl.useProgram(this.ln.p); gl.bindVertexArray(this.vaoLn);
      this._upload(this.vboLn, f.lines, f.nLines, 10, "ln");
      gl.uniformMatrix4fv(this.ln.u.u_vp, false, f.vp);
      gl.uniform2f(this.ln.u.u_fog, f.fog[0], f.fog[1]); gl.uniform1f(this.ln.u.u_light, light ? 1 : 0); gl.uniform1f(this.ln.u.u_fogMin, fogMin);
      gl.drawArrays(gl.LINES, 0, f.nLines);
    }
    gl.useProgram(this.pt.p); gl.bindVertexArray(this.vaoPt);
    this._upload(this.vboPt, f.points, f.nPoints, 9, "pt");
    gl.uniformMatrix4fv(this.pt.u.u_vp, false, f.vp);
    gl.uniform1f(this.pt.u.u_px, f.px); gl.uniform1f(this.pt.u.u_maxPt, this.maxPt);
    gl.uniform2f(this.pt.u.u_fog, f.fog[0], f.fog[1]); gl.uniform1f(this.pt.u.u_light, light ? 1 : 0); gl.uniform1f(this.pt.u.u_fogMin, fogMin);
    gl.drawArrays(gl.POINTS, 0, f.nPoints);
    gl.bindVertexArray(null);
    if (light) return;
    // bloom: scene -> half (h,v) -> quarter (h,v) -> composite
    gl.disable(gl.BLEND); gl.bindVertexArray(this.vaoEmpty);
    const pass = (prog, src, dst, dx, dy) => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, dst.f); gl.viewport(0, 0, dst.w, dst.h);
      gl.useProgram(prog.p); gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, src.t);
      gl.uniform1i(prog.u.u_tex, 0); gl.uniform2f(prog.u.u_dir, dx / src.w, dy / src.h); gl.uniform2f(prog.u.u_res, dst.w, dst.h);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    };
    const F = this.fbo;
    pass(this.blur, F.scene, F.a, 1.2, 0); pass(this.blur, F.a, F.b, 0, 1.2);
    pass(this.blur, F.b, F.c, 1.6, 0); pass(this.blur, F.c, F.d, 0, 1.6);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, this.w, this.h);
    const c = this.comp; gl.useProgram(c.p);
    const bind = (i, tex, name) => { gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, tex.t); gl.uniform1i(c.u[name], i); };
    bind(0, F.scene, "u_scene"); bind(1, F.b, "u_b1"); bind(2, F.d, "u_b2");
    gl.uniform2f(c.u.u_res, this.w, this.h); gl.uniform1f(c.u.u_time, f.time); gl.uniform1f(c.u.u_still, f.still);
    gl.uniform2f(c.u.u_center, f.center[0], f.center[1]);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(null);
    gl.activeTexture(gl.TEXTURE0);
  }
  dispose() { try { this.gl.getExtension("WEBGL_lose_context")?.loseContext(); } catch (e) { /* ignore */ } }
}
