// The embedding-space scene: camera, point cloud state, and the choreography that plays the real RAG trace.
// Rendering is delegated to render-gl.js (WebGL2) or render-2d.js (Canvas 2D fallback).
import { perspective, lookAt, mul, mat4 } from "./mat.js";
import { GLRenderer } from "./render-gl.js";
import { Canvas2DRenderer } from "./render-2d.js";

export const KINDS = ["site", "linkedin", "essay", "demo", "github", "meta"];
export const KIND_LABEL = { site: "Site pages", linkedin: "LinkedIn", essay: "Essay", demo: "Demo repos", github: "GitHub", meta: "Meta notes" };

// One palette, two themes. The page CSS reads the same colours through custom properties (see applyPaletteVars).
export const PAL = {
  dark: {
    site: [0.42, 0.66, 1.0], linkedin: [0.24, 0.86, 0.6], essay: [1.0, 0.45, 0.7], demo: [0.62, 0.52, 1.0], github: [0.9, 0.93, 1.0], meta: [0.92, 0.8, 0.5],
    lex: [1.0, 0.62, 0.22], den: [0.2, 0.88, 1.0], fus: [0.8, 0.62, 1.0], win: [1.0, 0.95, 0.8], q: [1, 1, 1], grey: [0.55, 0.58, 0.66], link: [0.5, 0.62, 0.95],
  },
  light: {
    site: [0.1, 0.3, 0.85], linkedin: [0.04, 0.5, 0.35], essay: [0.76, 0.08, 0.35], demo: [0.36, 0.25, 0.84], github: [0.1, 0.1, 0.13], meta: [0.5, 0.38, 0.05],
    lex: [0.76, 0.34, 0.04], den: [0.03, 0.46, 0.62], fus: [0.45, 0.22, 0.8], win: [0.07, 0.07, 0.1], q: [0.82, 0.16, 0.08], grey: [0.55, 0.55, 0.58], link: [0.25, 0.3, 0.5],
  },
};
export const rgbCss = (c) => `rgb(${(c[0] * 255) | 0} ${(c[1] * 255) | 0} ${(c[2] * 255) | 0})`;

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const damp = (c, t, l, dt) => t + (c - t) * Math.exp(-l * dt);
const CH = ["lex", "den", "fus", "win", "lose", "conv", "pull", "grey", "hov", "sel", "hiG", "hiR", "kd"];
const RATE = { lex: 5, den: 5, fus: 4, win: 3.2, lose: 3.5, conv: 2.6, pull: 2.6, grey: 3, hov: 14, sel: 10, hiG: 6, hiR: 6, kd: 8 };
// seconds each stage's cue lasts when played at normal speed
const DUR = { scope: 0.5, rewrite: 0.4, lexical: 1.0, dense: 1.1, fuse: 0.95, rerank: 1.35, gate: 0.7, generate: 0.25, verify: 0.45, __finish: 0.4 };

export class Cloud {
  constructor(host, proj, { reduced = false, coarse = false, forceRenderer = "", onHover = () => {}, onPick = () => {}, onBadges = () => {}, onRenderer = () => {} } = {}) {
    this.host = host; this.opts = { onHover, onPick, onBadges, onRenderer };
    this.reduced = reduced; this.coarse = coarse; this.theme = "dark";
    const N = this.N = proj.x.length;
    this.chunks = proj.chunks; this.kindIdx = proj.chunks.map((c) => Math.max(0, KINDS.indexOf(c.kind)));
    this.idIndex = new Map(proj.chunks.map((c, i) => [c.id, i]));
    // centre and scale by the real bounds (the PCA z range is -1..0.62, not -1..1)
    const ax = [proj.x, proj.y, proj.z], mid = [], half = [];
    for (const a of ax) { let lo = Infinity, hi = -Infinity; for (const v of a) { if (v < lo) lo = v; if (v > hi) hi = v; } mid.push((lo + hi) / 2); half.push((hi - lo) / 2); }
    const sc = 1 / Math.max(...half, 1e-6);
    this.P0 = new Float32Array(N * 3); this.P = new Float32Array(N * 3);
    for (let i = 0; i < N; i++) for (let k = 0; k < 3; k++) this.P0[i * 3 + k] = (ax[k][i] - mid[k]) * sc;
    this.size0 = new Float32Array(N); for (let i = 0; i < N; i++) this.size0[i] = 0.05 + 0.024 * clamp((this.chunks[i].words || 0) / 90, 0, 1);
    // neighbour pairs, de-duplicated
    const seen = new Set(), pairs = [];
    (proj.neighbors || []).forEach((list, i) => list.forEach(([j, s]) => { const a = Math.min(i, j), b = Math.max(i, j), key = a * N + b; if (!seen.has(key)) { seen.add(key); pairs.push([a, b, s]); } }));
    this.pairs = pairs;
    this.cur = {}; this.tgt = {};
    for (const c of CH) { this.cur[c] = new Float32Array(N); this.tgt[c] = new Float32Array(N); }
    this.cam = { yaw: 0.4, pitch: 0.15, dist: 3.4, tx: 0, ty: 0, tz: 0, sx: 0, sy: 0 };
    this.camT = { ...this.cam }; this.focus = null;
    this.par = { x: 0, y: 0, tx: 0, ty: 0 }; this.drag = { x: 0, y: 0, on: false, moved: 0, lx: 0, ly: 0 }; this.idle = 0;
    this.q = { pos: [0, 0, 0], tgt: [0, 0, 0], a: 0, aT: 0, far: false, pulse: -9, label: "" };
    this.rays = []; this.cues = []; this.cueEnd = 0; this.runId = 0; this.trace = []; this.result = null; this.wave = null;
    this.winners = []; this.greyIdx = []; this.fusedSet = new Set();
    this.hover = -1; this.pointer = { x: -1, y: -1, inside: false, moved: false }; this.selected = -1;
    this.time = 0; this.last = 0; this.running = false; this.dirty = true; this.frameAvg = 16; this.slowFrames = 0; this.dprScale = 1;
    this.vp = mat4(); this.pm = mat4(); this.vm = mat4();
    this.S = new Float32Array(N * 3);
    this.pts = new Float32Array((N * 3 + 40) * 9); this.lns = new Float32Array((pairs.length + 400) * 2 * 10);
    this.nPts = 0; this.nLns = 0; this.cssW = 1; this.cssH = 1; this.dpr = 1;
    this._makeRenderer(forceRenderer);
    this._bind();
    this.resize();
  }

  // ---------- renderer ----------
  _makeRenderer(force) {
    const canvas = document.createElement("canvas");
    canvas.setAttribute("aria-hidden", "true"); canvas.className = "cloud-canvas";
    let r = null;
    if (force !== "2d") { try { r = new GLRenderer(canvas, { onLost: () => this._fallback() }); } catch (e) { console.info("WebGL2 unavailable, using 2D canvas:", e.message); } }
    if (!r) { try { r = new Canvas2DRenderer(canvas); } catch (e) { console.warn("no canvas renderer", e); } }
    if (this.canvas) this.canvas.remove();
    this.canvas = canvas; this.renderer = r; this.host.appendChild(canvas);
    document.documentElement.dataset.renderer = r ? r.kind : "none";
    this.opts.onRenderer(r ? r.kind : "none");
  }
  _fallback() { console.info("WebGL context lost, switching to 2D canvas"); this._makeRenderer("2d"); this.resize(); this.dirty = true; }

  setTheme(t) { this.theme = t === "light" ? "light" : "dark"; this.dirty = true; }
  setReduced(v) { this.reduced = v; this.dirty = true; }

  resize() {
    const w = this.host.clientWidth || innerWidth, h = this.host.clientHeight || innerHeight;
    this.cssW = w; this.cssH = h;
    const cap = this.coarse ? 1.5 : 2;
    this.dpr = Math.max(0.75, Math.min(devicePixelRatio || 1, cap) * this.dprScale);
    if (this.renderer) this.renderer.resize(Math.max(2, Math.round(w * this.dpr)), Math.max(2, Math.round(h * this.dpr)));
    this.dirty = true;
  }

  // ---------- input ----------
  _bind() {
    this._onResize = () => this.resize();
    addEventListener("resize", this._onResize);
    this._onMove = (e) => {
      if (e.pointerType === "mouse" && !this.coarse) {
        this.par.tx = (e.clientX / innerWidth - 0.5); this.par.ty = (e.clientY / innerHeight - 0.5);
      }
      if (this.drag.on) {
        const dx = e.clientX - this.drag.lx, dy = e.clientY - this.drag.ly; this.drag.lx = e.clientX; this.drag.ly = e.clientY;
        this.drag.moved += Math.abs(dx) + Math.abs(dy);
        this.drag.x += dx * 0.006; this.drag.y = clamp(this.drag.y + dy * 0.004, -0.9, 0.9); this.dirty = true;
      }
      const onCanvas = e.target === this.canvas;
      this.pointer.inside = onCanvas && e.pointerType === "mouse"; this.pointer.x = e.clientX; this.pointer.y = e.clientY; this.pointer.moved = true;
      if (!this.pointer.inside && this.hover !== -1 && !this.extHover) { this.hover = -1; this.tgt.hov.fill(0); this.opts.onHover(-1, 0, 0); }
    };
    this._onDown = (e) => { if (e.target === this.canvas && e.pointerType === "mouse" && e.button === 0) { this.drag.on = true; this.drag.moved = 0; this.drag.lx = e.clientX; this.drag.ly = e.clientY; } };
    this._onUp = () => { this.drag.on = false; };
    this._onClick = (e) => {
      if (e.target !== this.canvas || this.drag.moved > 5) return;
      const i = this.pick(e.clientX, e.clientY, 18); if (i >= 0) this.opts.onPick(i);
    };
    addEventListener("pointermove", this._onMove, { passive: true }); addEventListener("pointerdown", this._onDown, { passive: true });
    addEventListener("pointerup", this._onUp, { passive: true }); addEventListener("click", this._onClick);
    this._onVis = () => { if (document.hidden) this.stop(); else this.start(); };
    document.addEventListener("visibilitychange", this._onVis);
  }

  pick(cx, cy, radius = 14) {
    const r = this.canvas.getBoundingClientRect(); const x = cx - r.left, y = cy - r.top;
    let best = -1, bd = Infinity;
    for (let i = 0; i < this.N; i++) {
      const sx = this.S[i * 3], sy = this.S[i * 3 + 1], w = this.S[i * 3 + 2]; if (w <= 0) continue;
      const rad = Math.max(radius * 0.7, this.size0[i] * this.px / w * 0.5 + 6);
      const d = Math.hypot(sx - x, sy - y); if (d > rad) continue;
      const score = d + w * 1.5;       // prefer the nearer point when two overlap
      if (score < bd) { bd = score; best = i; }
    }
    return best;
  }

  // ---------- public controls ----------
  setCamera(k) { Object.assign(this.camT, k); this.dirty = true; }
  setFocus(f) { this.focus = f; this.dirty = true; }
  setHover(i, external = true) { this.extHover = external && i >= 0; this.hover = i; this.tgt.hov.fill(0); if (i >= 0) this.tgt.hov[i] = 1; this.dirty = true; }
  setSelected(i) { this.selected = i; this.tgt.sel.fill(0); if (i >= 0) this.tgt.sel[i] = 1; this.dirty = true; }
  setKindFocus(kind) { const k = kind ? KINDS.indexOf(kind) : -1; for (let i = 0; i < this.N; i++) this.tgt.kd[i] = k >= 0 && this.kindIdx[i] !== k ? 1 : 0; this.dirty = true; }
  setHighlight(gold = [], ranked = []) { this.tgt.hiG.fill(0); this.tgt.hiR.fill(0); for (const i of gold) this.tgt.hiG[i] = 1; for (const i of ranked) this.tgt.hiR[i] = 1; this.dirty = true; }
  indexOf(chunkId) { return this.idIndex.get(chunkId) ?? -1; }
  hasQuery() { return this.q.aT > 0; }

  // ---------- query choreography ----------
  _resetChannels(keep = []) { for (const c of ["lex", "den", "fus", "win", "lose", "conv", "pull", "grey"]) if (!keep.includes(c)) this.tgt[c].fill(0); }
  beginQuery() {
    this.runId++; this.cues = []; this.cueEnd = this.time; this.trace = []; this.result = null; this.wave = null;
    this._resetChannels(); this.rays = []; this.winners = []; this.greyIdx = []; this.fusedSet = new Set(); this.gateFail = false;
    const d = this._camDir();
    this.q.far = false; this.q.label = ""; this.q.aT = 1; this.q.pos = [d[0] * 1.35, d[1] * 1.35 + 0.15, d[2] * 1.35]; this.q.tgt = this.q.pos.slice(); this.q.pulse = this.time;
    this.focus = { tx: 0, ty: 0, tz: 0, dist: 3.1 };
    this.cLex = null; this.cDen = null; this.dirty = true;
  }
  clearQuery() {
    this.runId++; this.cues = []; this.trace = []; this.result = null; this.wave = null; this.q.aT = 0; this.q.far = false;
    this._resetChannels(); this.winners = []; this.greyIdx = []; this.focus = null;
    for (const r of this.rays) r.aT = 0; this.dirty = true;
    this.opts.onBadges({ q: null, items: [] });
  }
  onEvent(ev) { this.trace.push(ev); this._enqueue(ev); }
  finish(result) { this.result = result; this._enqueue({ stage: "__finish", status: "done", result }); }
  replay() {
    const trace = this.trace.slice(), result = this.result; if (!trace.length) return;
    this.beginQuery(); for (const e of trace) { this.trace.push(e); this._enqueue(e); }
    if (result) { this.result = result; this._enqueue({ stage: "__finish", status: "done", result }); }
  }
  _enqueue(ev) {
    const backlog = this.cueEnd - this.time;
    const speed = this.reduced ? 100 : backlog > 1.8 ? 2.4 : 1;
    const d = (DUR[ev.stage] ?? 0.3) / speed * (ev.status === "skipped" ? 0.25 : 1);
    const at = Math.max(this.time, this.cueEnd); this.cueEnd = at + d;
    this.cues.push({ at, dur: d, ev, run: this.runId }); this.dirty = true;
  }
  _centroid(list, n = 6) {
    let x = 0, y = 0, z = 0, w = 0;
    list.slice(0, n).forEach((h, k) => { const i = h.i ?? h; const wt = 1 / (k + 1); x += this.P0[i * 3] * wt; y += this.P0[i * 3 + 1] * wt; z += this.P0[i * 3 + 2] * wt; w += wt; });
    return w ? [x / w, y / w, z / w] : [0, 0, 0];
  }
  _ray(i, kind, dur, delay = 0, alpha = 0.7) {
    const col = kind === "lex" ? "lex" : kind === "den" ? "den" : kind === "fus" ? "fus" : kind === "grey" ? "grey" : "win";
    this.rays.push({ i, kind, col, a: 0, aT: alpha, t0: this.time + delay, dur: Math.max(0.05, dur), dash: kind === "den" || kind === "grey" ? 22 : 0 });
  }
  _farPos(from) {
    let [x, y, z] = from; y = Math.abs(y) * 0.5 + 0.3; let l = Math.hypot(x, y, z);
    if (l < 0.15) { const d = this._camDir(); x = -d[2]; y = 0.35; z = d[0]; l = Math.hypot(x, y, z); }
    const k = (l + 1.15) / l; return [x * k, y * k, z * k];
  }
  _play(cue) {
    if (cue.run !== this.runId) return;
    const { ev, dur } = cue, T = this.time, q = this.q;
    switch (ev.stage) {
      case "scope":
        if (ev.status === "done") {
          q.pulse = T;
          if (!ev.data.ok) { q.far = true; q.tgt = this._farPos([0, 0, 0]); this.tgt.lose.fill(0.3); this.focus = { tx: q.tgt[0] * 0.35, ty: q.tgt[1] * 0.35, tz: q.tgt[2] * 0.35, dist: 4.4 }; }
        }
        break;
      case "rewrite": q.pulse = T; break;
      case "lexical": {
        if (ev.status !== "done") break;
        const hits = ev.data.hits, mx = hits[0]?.score || 1;
        hits.forEach((h, k) => { this.tgt.lex[h.i] = 0.3 + 0.7 * h.score / mx; this._ray(h.i, "lex", dur * 0.7, (k / Math.max(1, hits.length)) * dur * 0.3, 0.55); });
        this.cLex = this._centroid(hits); q.tgt = this.cLex.map((v) => v * 0.85);
        this.focus = { tx: this.cLex[0] * 0.5, ty: this.cLex[1] * 0.5, tz: this.cLex[2] * 0.5, dist: 3.0 };
        break;
      }
      case "dense": {
        if (ev.status !== "done") break;
        const hits = ev.data.hits, all = ev.data.all;
        let lo = Infinity, hi = -Infinity; for (let i = 0; i < all.length; i++) { if (all[i] < lo) lo = all[i]; if (all[i] > hi) hi = all[i]; }
        const span = Math.max(1e-6, hi - lo);
        for (let i = 0; i < this.N; i++) this.tgt.den[i] = 0.5 * Math.pow((all[i] - lo) / span, 3.2);   // every cosine, tinting the whole cloud
        hits.forEach((h, k) => { this.tgt.den[h.i] = Math.max(this.tgt.den[h.i], 0.45 + 0.55 * (h.score - lo) / span); this._ray(h.i, "den", dur * 0.7, (k / Math.max(1, hits.length)) * dur * 0.3, 0.6); });
        this.cDen = this._centroid(hits); const m = this.cLex ? this.cLex.map((v, k) => (v + this.cDen[k]) / 2) : this.cDen;
        q.tgt = m.map((v) => v * 0.85); this.focus = { tx: m[0] * 0.5, ty: m[1] * 0.5, tz: m[2] * 0.5, dist: 3.0 };
        break;
      }
      case "fuse": {
        if (ev.status !== "done") break;
        const list = ev.data.list; this.fusedSet = new Set(list.map((l) => l.i));
        this.tgt.lose.fill(0.5); this.tgt.lex.fill(0); this.tgt.den.fill(0);
        for (const it of list) { const both = it.ranks && it.ranks[0] && it.ranks[1]; this.tgt.fus[it.i] = both ? 1 : 0.75; this.tgt.conv[it.i] = 1; this.tgt.lose[it.i] = 0; this._ray(it.i, "fus", dur * 0.6, 0.1, both ? 0.95 : 0.6); }
        for (const r of this.rays) if (r.kind !== "fus") r.aT = 0.06;
        const c = this._centroid(list); q.tgt = c.map((v) => v * 0.7); q.pulse = T;
        break;
      }
      case "rerank": {
        if (ev.status !== "done") break;
        const list = ev.data.list; if (!list.length) break;
        const fin = list.map((l) => l.final), hi = Math.max(...fin), lo = Math.min(...fin), span = Math.max(1e-6, hi - lo);
        this.wave = { t0: T, dur: Math.max(0.2, dur * 0.95), maxR: 2.3 };
        list.forEach((l, k) => { const s = (l.final - lo) / span; if (k < 4) { this.tgt.win[l.i] = 0.55 + 0.45 * s; this.tgt.lose[l.i] = 0; this.tgt.pull[l.i] = 0.45; } else { this.tgt.win[l.i] = 0; this.tgt.lose[l.i] = 0.7; this.tgt.fus[l.i] = 0.25; } });
        for (const r of this.rays) if (r.kind === "fus") r.aT = 0.2;
        q.pulse = T;
        break;
      }
      case "gate":
        if (ev.status !== "done") break;
        q.pulse = T;
        if (!ev.data.pass) {
          this.gateFail = true;
          for (const c of ["lex", "den", "fus", "win", "pull", "conv"]) this.tgt[c].fill(0);
          this.tgt.lose.fill(0.55); for (const r of this.rays) r.aT = 0.05;
          const c = this.cDen || this.cLex || [0, 0, 0]; q.far = true; q.tgt = this._farPos(c);
          this.focus = { tx: q.tgt[0] * 0.5, ty: q.tgt[1] * 0.5, tz: q.tgt[2] * 0.5, dist: 4.4 };
        }
        break;
      case "__finish": this._finish(ev.result); break;
      default: break;
    }
  }
  _finish(r) {
    const q = this.q; q.pulse = this.time;
    if (r.refused) {
      if (r.refusalKind === "weak-evidence") {
        q.label = "too far from anything";
        const idx = (r.nearest || []).map((n) => this.idIndex.get(n.chunk.id)).filter((i) => i != null);
        this.greyIdx = idx; for (const i of idx) { this.tgt.grey[i] = 1; this.tgt.lose[i] = 0; this._ray(i, "grey", 0.8, 0, 0.5); }
        const c = this._centroid(idx.length ? idx : [0]); q.far = true; q.tgt = this._farPos(c);
        this.focus = { tx: (q.tgt[0] + c[0]) * 0.5, ty: (q.tgt[1] + c[1]) * 0.5, tz: (q.tgt[2] + c[2]) * 0.5, dist: 4.4 };
      } else { q.label = "stopped before searching"; }
      this.winners = []; this.opts.onBadges({ q: { text: q.label }, items: [] });
      return;
    }
    const idx = (r.citations || []).map((c) => ({ n: c.n, i: this.idIndex.get(c.chunk.id) })).filter((c) => c.i != null);
    this.winners = idx;
    this.tgt.win.fill(0); this.tgt.pull.fill(0); this.tgt.fus.fill(0); this.tgt.lose.fill(0.72); this.tgt.lex.fill(0); this.tgt.den.fill(0);
    for (const w of idx) { this.tgt.win[w.i] = 1; this.tgt.pull[w.i] = 1; this.tgt.lose[w.i] = 0; this.tgt.conv[w.i] = 0.5; }
    this.rays = this.rays.filter((x) => { if (x.kind === "win") return true; x.aT = 0; return true; });
    idx.forEach((w, k) => this._ray(w.i, "win", 0.6, k * 0.08, 0.85));
    const c = this._centroid(idx.map((w) => w.i), 4); this.q.tgt = c.map((v) => v * 0.55);
    this.focus = { tx: c[0] * 0.55, ty: c[1] * 0.55, tz: c[2] * 0.55, dist: 2.8 };
  }

  // ---------- frame ----------
  start() { if (this.running) return; this.running = true; this.last = performance.now(); this._raf = requestAnimationFrame((t) => this._tick(t)); }
  stop() { this.running = false; cancelAnimationFrame(this._raf); }
  _tick(now) {
    if (!this.running) return;
    this._raf = requestAnimationFrame((t) => this._tick(t));
    let dt = Math.min(0.05, (now - this.last) / 1000) * (this.slow || 1); this.last = now;   // `slow` is a test hook (README)
    const animating = this.cues.length || this.rays.some((r) => r.a > 0.01 && r.a !== r.aT) || this.wave || this.q.a !== this.q.aT || this.drag.on || this.dirty;
    if (this.reduced && !animating && !this._settling()) return;
    this.time += dt;
    this.update(dt); this.draw();
    // adaptive resolution: if the machine struggles, shed pixels before dropping frames
    if (now > 0) { this.frameAvg = this.frameAvg * 0.94 + dt * 1000 * 0.06; if (this.frameAvg > 24 && this.dprScale > 0.6) { if (++this.slowFrames > 45) { this.dprScale -= 0.15; this.slowFrames = 0; this.frameAvg = 16; this.resize(); } } else this.slowFrames = 0; }
  }
  _settling() { return this.cues.length > 0; }
  _camDir() { const c = this.cam; return [Math.cos(c.pitch) * Math.sin(c.yaw), Math.sin(c.pitch), Math.cos(c.pitch) * Math.cos(c.yaw)]; }

  update(dt) {
    const R = this.reduced, T = this.time;
    // camera
    const tgt = { ...this.camT }; if (this.focus) for (const k of Object.keys(this.focus)) tgt[k] = (k[0] === "t" && this.cssW < 760) ? this.focus[k] * 0.35 : this.focus[k];
    const lam = R ? 1000 : 2.4;
    for (const k of ["yaw", "pitch", "dist", "tx", "ty", "tz", "sx", "sy"]) this.cam[k] = damp(this.cam[k], tgt[k], k === "sx" || k === "sy" ? lam * 1.2 : lam, dt);
    if (!R) {
      this.idle += dt * (this.coarse ? 0.05 : 0.035);
      this.par.x = damp(this.par.x, this.par.tx, 3, dt); this.par.y = damp(this.par.y, this.par.ty, 3, dt);
      if (!this.drag.on) { this.drag.x = damp(this.drag.x, 0, 0.35, dt); this.drag.y = damp(this.drag.y, 0, 0.35, dt); }
    }
    // cues
    while (this.cues.length && this.cues[0].at <= T) this._play(this.cues.shift());
    // query point
    const q = this.q; for (let k = 0; k < 3; k++) q.pos[k] = damp(q.pos[k], q.tgt[k], R ? 1000 : 2.2, dt);
    q.a = damp(q.a, q.aT, R ? 1000 : 4, dt); if (Math.abs(q.a - q.aT) < 0.004) q.a = q.aT;
    // channels
    for (const c of CH) { const cu = this.cur[c], tg = this.tgt[c], rate = R ? 1000 : RATE[c]; for (let i = 0; i < this.N; i++) { const v = damp(cu[i], tg[i], rate, dt); cu[i] = Math.abs(v - tg[i]) < 0.002 ? tg[i] : v; } }
    for (const r of this.rays) r.a = damp(r.a, r.aT, R ? 1000 : 3.5, dt);
    this.rays = this.rays.filter((r) => !(r.aT === 0 && r.a < 0.01));
    if (this.wave && T - this.wave.t0 > this.wave.dur) this.wave = null;
    this.dirty = false;
  }

  draw() {
    const R = this.reduced, T = this.time, light = this.theme === "light", pal = PAL[this.theme], W = this.cssW, H = this.cssH, c = this.cam;
    const aspect = W / H;
    // fit the cloud on narrow screens
    const fit = aspect < 1 ? Math.pow(0.95 / aspect, 0.72) : 1;
    const dist = c.dist * Math.max(1, fit);
    let yaw = c.yaw + this.idle + this.par.x * 0.35 + this.drag.x, pitch = clamp(c.pitch + this.par.y * 0.2 + this.drag.y, -1.2, 1.2);
    if (this.coarse && !R) { yaw += Math.sin(T * 0.17) * 0.12; pitch += Math.sin(T * 0.23) * 0.04; }
    const eye = [c.tx + dist * Math.cos(pitch) * Math.sin(yaw), c.ty + dist * Math.sin(pitch), c.tz + dist * Math.cos(pitch) * Math.cos(yaw)];
    const fov = 0.8;
    perspective(this.pm, fov, aspect, 0.1, 30, c.sx, c.sy); lookAt(this.vm, eye[0], eye[1], eye[2], c.tx, c.ty, c.tz); mul(this.vp, this.pm, this.vm);
    const px = (H * this.dpr) * 0.5 / Math.tan(fov / 2); this.px = px / this.dpr;   // css-space px for picking; device px for shading
    const camDir = [eye[0] - c.tx, eye[1] - c.ty, eye[2] - c.tz]; const cl = Math.hypot(...camDir) || 1; camDir.forEach((v, i) => (camDir[i] = v / cl));
    const q = this.q, cu = this.cur, N = this.N, P0 = this.P0, P = this.P;
    // wave
    let waveR = -1, waveF = 0;
    if (this.wave) { const p = clamp((T - this.wave.t0) / this.wave.dur, 0, 1); waveR = this.wave.maxR * (1 - Math.pow(1 - p, 3)); waveF = 1 - p; }
    // points
    const pts = this.pts; let n = 0;
    const cap = pts.length / 9;
    const put = (x, y, z, r, g, b, a, s, t) => { if (n >= cap) return; const o = n * 9; pts[o] = x; pts[o + 1] = y; pts[o + 2] = z; pts[o + 3] = r; pts[o + 4] = g; pts[o + 5] = b; pts[o + 6] = a; pts[o + 7] = s; pts[o + 8] = t; n++; };
    const extra = [];   // ring sprites drawn after the dots
    for (let i = 0; i < N; i++) {
      const wob = R ? 0 : 0.012;
      const cv = cu.conv[i], pl = cu.pull[i];
      let x = P0[i * 3] + cv * (q.pos[0] - P0[i * 3]) * 0.3 + camDir[0] * 0.55 * pl + (R ? 0 : Math.sin(T * 0.6 + i * 1.7) * wob);
      let y = P0[i * 3 + 1] + cv * (q.pos[1] - P0[i * 3 + 1]) * 0.3 + camDir[1] * 0.55 * pl + (R ? 0 : Math.cos(T * 0.5 + i * 2.3) * wob);
      let z = P0[i * 3 + 2] + cv * (q.pos[2] - P0[i * 3 + 2]) * 0.3 + camDir[2] * 0.55 * pl + (R ? 0 : Math.sin(T * 0.45 + i * 3.1) * wob);
      P[i * 3] = x; P[i * 3 + 1] = y; P[i * 3 + 2] = z;
      const base = pal[KINDS[this.kindIdx[i]]];
      let lex = cu.lex[i], den = cu.den[i], fus = cu.fus[i], win = cu.win[i];
      let wv = 0;
      if (waveR >= 0) { const d = Math.hypot(x - q.pos[0], y - q.pos[1], z - q.pos[2]); wv = Math.exp(-Math.pow((d - waveR) / 0.16, 2)) * waveF; }
      const wsum = lex + den + fus + win;
      const dimK = clamp(1 - 0.8 * cu.lose[i] - 0.62 * cu.grey[i] - 0.72 * cu.kd[i], 0.07, 1);
      let r = base[0], g = base[1], b = base[2];
      if (wsum > 0) { const k = Math.min(1, wsum) * 0.85; const tr = (pal.lex[0] * lex + pal.den[0] * den + pal.fus[0] * fus + pal.win[0] * win) / wsum, tg = (pal.lex[1] * lex + pal.den[1] * den + pal.fus[1] * fus + pal.win[1] * win) / wsum, tb = (pal.lex[2] * lex + pal.den[2] * den + pal.fus[2] * fus + pal.win[2] * win) / wsum; r = r * (1 - k) + tr * k; g = g * (1 - k) + tg * k; b = b * (1 - k) + tb * k; }
      if (cu.grey[i] > 0.01) { const k = cu.grey[i]; r = r * (1 - k) + pal.grey[0] * k; g = g * (1 - k) + pal.grey[1] * k; b = b * (1 - k) + pal.grey[2] * k; }
      if (wv > 0.02) { const k = Math.min(0.7, wv); r = r * (1 - k) + pal.win[0] * k; g = g * (1 - k) + pal.win[1] * k; b = b * (1 - k) + pal.win[2] * k; }
      const hov = cu.hov[i], sel = cu.sel[i];
      let a = light ? 0.97 * dimK + 0.2 * Math.min(1, wsum) : (0.78 * dimK + 0.5 * Math.min(1, wsum) + 0.5 * wv + 0.3 * hov) * (dimK < 0.2 ? dimK * 4 + 0.2 : 1);
      a = clamp(a, 0, 1.15);
      if (this.quiet && !this.q.aT) a *= this._qf(this.S[i * 3], this.S[i * 3 + 1]);
      const breathe = R ? 1 : 1 + 0.07 * Math.sin(T * 1.3 + i);
      const sz = this.size0[i] * breathe * (1 + 0.8 * Math.min(1, lex + den) + 0.5 * fus + 1.2 * win + 0.9 * wv + 0.6 * hov + 0.8 * sel) * (1 - 0.3 * cu.lose[i]);
      put(x, y, z, r, g, b, a, sz, 0);
      if (hov > 0.05 || sel > 0.05) extra.push([x, y, z, pal.win[0], pal.win[1], pal.win[2], Math.max(hov, sel) * 0.95, this.size0[i] * 3.0, 1]);
      if (win > 0.6 && this.winners.length) extra.push([x, y, z, pal.win[0], pal.win[1], pal.win[2], 0.85 * win, this.size0[i] * (2.6 + (R ? 0 : 0.25 * Math.sin(T * 2.5 + i))), 1]);
      if (cu.grey[i] > 0.5) extra.push([x, y, z, pal.grey[0], pal.grey[1], pal.grey[2], 0.9, this.size0[i] * 2.6, 3]);
      if (cu.hiG[i] > 0.05) extra.push([x, y, z, pal.den[0], pal.den[1], pal.den[2], cu.hiG[i] * 0.95, this.size0[i] * 3.0, 1]);
      if (cu.hiR[i] > 0.05) extra.push([x, y, z, pal.lex[0], pal.lex[1], pal.lex[2], cu.hiR[i] * 0.95, this.size0[i] * 2.1, 3]);
    }
    for (const e of extra) put(e[0], e[1], e[2], e[3], e[4], e[5], e[6], e[7], e[8]);
    if (q.a > 0.01) { const pulse = clamp(1 - (T - q.pulse) / 0.9, 0, 1); put(q.pos[0], q.pos[1], q.pos[2], pal.q[0], pal.q[1], pal.q[2], q.a * (q.far ? 0.75 : 1), (0.15 + 0.08 * pulse + (R ? 0 : 0.012 * Math.sin(T * 3))) * (0.6 + 0.4 * q.a), 2); }
    this.nPts = n;
    // lines
    const L = this.lns; let m = 0;
    const seg = (ax, ay, az, bx, by, bz, r, g, b, a, head, dash) => {
      if (m + 2 > L.length / 10) return; let o = m * 10;
      L[o] = ax; L[o + 1] = ay; L[o + 2] = az; L[o + 3] = r; L[o + 4] = g; L[o + 5] = b; L[o + 6] = a; L[o + 7] = 0; L[o + 8] = head; L[o + 9] = dash; o += 10;
      L[o] = bx; L[o + 1] = by; L[o + 2] = bz; L[o + 3] = r; L[o + 4] = g; L[o + 5] = b; L[o + 6] = a; L[o + 7] = 1; L[o + 8] = head; L[o + 9] = dash; m += 2;
    };
    const lk = pal.link, hv = this.hover, sl = this.selected;
    for (const [i, j, s] of this.pairs) {
      let a = 0.03 + 0.2 * clamp((s - 0.35) / 0.45, 0, 1); if (light) a = 0.07 + 0.2 * clamp((s - 0.35) / 0.45, 0, 1);
      a *= 1 - 0.85 * Math.max(cu.lose[i], cu.lose[j], cu.kd[i], cu.kd[j]);
      let col = lk;
      if (i === hv || j === hv || i === sl || j === sl) { a = 0.55; col = pal[KINDS[this.kindIdx[i === hv || i === sl ? j : i]]]; }
      if (this.quiet && !q.aT) a *= Math.min(this._qf(this.S[i * 3], this.S[i * 3 + 1]), this._qf(this.S[j * 3], this.S[j * 3 + 1])) ** 1.5;
      if (a < 0.006) continue;
      seg(P[i * 3], P[i * 3 + 1], P[i * 3 + 2], P[j * 3], P[j * 3 + 1], P[j * 3 + 2], col[0], col[1], col[2], a, -1, 0);
    }
    if (q.a > 0.01) for (const r of this.rays) {
      const head = clamp((T - r.t0) / r.dur, 0, 1); if (T < r.t0 || r.a < 0.01) continue;
      const col = pal[r.col]; const i = r.i;
      seg(q.pos[0], q.pos[1], q.pos[2], P[i * 3], P[i * 3 + 1], P[i * 3 + 2], col[0], col[1], col[2], r.a * (light ? 1.1 : 1), head >= 1 ? -1 : head, r.dash);
    }
    if (this.wave) {   // three great circles = an expanding wire sphere
      const rad = waveR, al = 1.0 * waveF, wc = pal.win; const S = 64;
      for (let ax = 0; ax < 3; ax++) for (let k = 0; k < S; k++) {
        const a0 = (k / S) * 6.2832, a1 = ((k + 1) / S) * 6.2832; const c0 = Math.cos(a0) * rad, s0 = Math.sin(a0) * rad, c1 = Math.cos(a1) * rad, s1 = Math.sin(a1) * rad;
        const p0 = ax === 0 ? [c0, s0, 0] : ax === 1 ? [c0, 0, s0] : [0, c0, s0], p1 = ax === 0 ? [c1, s1, 0] : ax === 1 ? [c1, 0, s1] : [0, c1, s1];
        seg(q.pos[0] + p0[0], q.pos[1] + p0[1], q.pos[2] + p0[2], q.pos[0] + p1[0], q.pos[1] + p1[1], q.pos[2] + p1[2], wc[0], wc[1], wc[2], al, -1, 0);
      }
    }
    this.nLns = m;
    const fog = [Math.max(0.2, dist - 1.0), dist + 1.5];
    const cx = (c.sx * 0.5 + 0.5), cy = (c.sy * 0.5 + 0.5);
    const frame = { vp: this.vp, theme: this.theme, time: T, still: R ? 0 : 1, points: pts, nPoints: n, lines: L, nLines: m, px, dpr: this.dpr, fog, center: [cx, cy] };
    this.renderer && this.renderer.render(frame);
    this._project(); this._hoverPick(); this._badges();
  }

  _project() {
    const vp = this.vp, S = this.S, P = this.P, W = this.cssW, H = this.cssH;
    for (let i = 0; i < this.N; i++) {
      const x = P[i * 3], y = P[i * 3 + 1], z = P[i * 3 + 2];
      const cw = vp[3] * x + vp[7] * y + vp[11] * z + vp[15];
      if (cw <= 0.02) { S[i * 3 + 2] = -1; continue; }
      S[i * 3] = ((vp[0] * x + vp[4] * y + vp[8] * z + vp[12]) / cw * 0.5 + 0.5) * W;
      S[i * 3 + 1] = (1 - ((vp[1] * x + vp[5] * y + vp[9] * z + vp[13]) / cw * 0.5 + 0.5)) * H;
      S[i * 3 + 2] = cw;
    }
  }
  // Calms points and lines behind the hero text so the lead stays readable. Soft edge, never fully hidden.
  _qf(x, y) { const q = this.quiet; if (!q) return 1; const dx = Math.max(q.x0 - x, 0, x - q.x1), dy = Math.max(q.y0 - y, 0, y - q.y1); return 1 - q.k * (1 - Math.min(1, Math.hypot(dx, dy) / 90)); }
  _screen(pos) {
    const vp = this.vp, [x, y, z] = pos, cw = vp[3] * x + vp[7] * y + vp[11] * z + vp[15];
    if (cw <= 0.02) return null;
    return [((vp[0] * x + vp[4] * y + vp[8] * z + vp[12]) / cw * 0.5 + 0.5) * this.cssW, (1 - ((vp[1] * x + vp[5] * y + vp[9] * z + vp[13]) / cw * 0.5 + 0.5)) * this.cssH];
  }
  _hoverPick() {
    if (!this.pointer.moved && !this.dirtyHover) return; this.pointer.moved = false;
    if (!this.pointer.inside || this.drag.on) return;
    const i = this.pick(this.pointer.x, this.pointer.y);
    if (i !== this.hover) { this.hover = i; this.extHover = false; this.tgt.hov.fill(0); if (i >= 0) this.tgt.hov[i] = 1; this.canvas.style.cursor = i >= 0 ? "pointer" : (this.coarse ? "default" : "grab"); }
    this.opts.onHover(i, this.pointer.x, this.pointer.y);
  }
  _badges() {
    const q = this.q; let qs = null;
    if (q.a > 0.05) { const s = this._screen(q.pos); if (s) qs = { x: s[0], y: s[1], text: q.label }; }
    const items = [];
    for (const w of this.winners) { const o = w.i * 3; if (this.S[o + 2] > 0) items.push({ n: w.n, x: this.S[o], y: this.S[o + 1] }); }
    this.opts.onBadges({ q: qs, items });
  }
  dispose() { this.stop(); removeEventListener("resize", this._onResize); removeEventListener("pointermove", this._onMove); removeEventListener("pointerdown", this._onDown); removeEventListener("pointerup", this._onUp); removeEventListener("click", this._onClick); document.removeEventListener("visibilitychange", this._onVis); this.renderer?.dispose(); }
}
