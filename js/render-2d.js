// Canvas 2D fallback. Same frame contract as the WebGL2 renderer, so the scene code does not care.
export class Canvas2DRenderer {
  constructor(canvas) {
    this.canvas = canvas; this.kind = "2d";
    this.ctx = canvas.getContext("2d", { alpha: false });
    if (!this.ctx) throw new Error("no 2d context");
    this.w = 0; this.h = 0;
  }
  resize(w, h) { this.canvas.width = w; this.canvas.height = h; this.w = w; this.h = h; }
  _proj(vp, x, y, z) {
    const cx = vp[0] * x + vp[4] * y + vp[8] * z + vp[12];
    const cy = vp[1] * x + vp[5] * y + vp[9] * z + vp[13];
    const cw = vp[3] * x + vp[7] * y + vp[11] * z + vp[15];
    if (cw <= 0.02) return null;
    return [(cx / cw * 0.5 + 0.5) * this.w, (1 - (cy / cw * 0.5 + 0.5)) * this.h, cw];
  }
  render(f) {
    const ctx = this.ctx, light = f.theme === "light", W = this.w, H = this.h;
    ctx.globalCompositeOperation = "source-over";
    if (light) { ctx.fillStyle = "#f4f1ea"; ctx.fillRect(0, 0, W, H); }
    else {
      const g = ctx.createRadialGradient(f.center[0] * W, (1 - f.center[1]) * H, 0, f.center[0] * W, (1 - f.center[1]) * H, Math.max(W, H) * 0.7);
      g.addColorStop(0, "#080f26"); g.addColorStop(1, "#02040c");
      ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
    }
    ctx.globalCompositeOperation = light ? "source-over" : "lighter";
    const fogMin = light ? 0.28 : 0.2;
    const fogA = (w) => { const t = Math.min(1, Math.max(0, (w - f.fog[0]) / (f.fog[1] - f.fog[0]))); return 1 - (1 - fogMin) * t * t * (3 - 2 * t); };
    const L = f.lines, rgba = (r, g, b, a) => `rgba(${(r * 255) | 0},${(g * 255) | 0},${(b * 255) | 0},${Math.max(0, Math.min(1, a)).toFixed(3)})`;
    ctx.lineWidth = Math.max(1, W / 1400);
    for (let v = 0; v + 1 < f.nLines; v += 2) {
      const o = v * 10, o2 = o + 10;
      const A = this._proj(f.vp, L[o], L[o + 1], L[o + 2]), B = this._proj(f.vp, L[o2], L[o2 + 1], L[o2 + 2]);
      if (!A || !B) continue;
      const head = L[o + 8], dash = L[o + 9];
      let a = L[o + 6] * fogA((A[2] + B[2]) / 2);
      let ex = B[0], ey = B[1];
      if (head >= 0) { ex = A[0] + (B[0] - A[0]) * head; ey = A[1] + (B[1] - A[1]) * head; a *= 0.85; }
      ctx.strokeStyle = rgba(L[o + 3], L[o + 4], L[o + 5], a);
      ctx.setLineDash(dash > 0.5 ? [5 * f.dpr, 5 * f.dpr] : []);
      ctx.beginPath(); ctx.moveTo(A[0], A[1]); ctx.lineTo(ex, ey); ctx.stroke();
      if (head >= 0 && head < 1) {
        ctx.fillStyle = rgba(L[o + 3], L[o + 4], L[o + 5], L[o + 6] * 1.2);
        ctx.beginPath(); ctx.arc(ex, ey, 2.2 * f.dpr, 0, 6.2832); ctx.fill();
      }
    }
    ctx.setLineDash([]);
    const P = f.points, order = [];
    for (let i = 0; i < f.nPoints; i++) {
      const o = i * 9, p = this._proj(f.vp, P[o], P[o + 1], P[o + 2]);
      if (p) order.push([i, p]);
    }
    order.sort((a, b) => b[1][2] - a[1][2]);
    for (const [i, p] of order) {
      const o = i * 9, r = P[o + 3], g = P[o + 4], b = P[o + 5], a = P[o + 6] * fogA(p[2]), type = P[o + 8] | 0;
      const rad = Math.min(160, Math.max(1, P[o + 7] * f.px / p[2])) / 2;
      if (a <= 0.005) continue;
      if (type === 0 || type === 2) {
        const gr = ctx.createRadialGradient(p[0], p[1], 0, p[0], p[1], rad);
        if (light) {
          gr.addColorStop(0, rgba(r, g, b, a)); gr.addColorStop(0.55, rgba(r, g, b, a)); gr.addColorStop(0.62, rgba(r, g, b, a * 0.25)); gr.addColorStop(1, rgba(r, g, b, 0));
        } else {
          gr.addColorStop(0, rgba(Math.min(1, r + 0.4), Math.min(1, g + 0.4), Math.min(1, b + 0.4), a)); gr.addColorStop(0.3, rgba(r, g, b, a * 0.7)); gr.addColorStop(1, rgba(r, g, b, 0));
        }
        ctx.fillStyle = gr; ctx.beginPath(); ctx.arc(p[0], p[1], rad, 0, 6.2832); ctx.fill();
      } else {
        ctx.strokeStyle = rgba(r, g, b, a); ctx.lineWidth = Math.max(1, 1.4 * f.dpr);
        ctx.setLineDash(type === 3 ? [4 * f.dpr, 3 * f.dpr] : []);
        ctx.beginPath(); ctx.arc(p[0], p[1], rad * 0.82, 0, 6.2832); ctx.stroke();
        ctx.setLineDash([]);
      }
    }
    ctx.globalCompositeOperation = "source-over";
  }
  dispose() {}
}
