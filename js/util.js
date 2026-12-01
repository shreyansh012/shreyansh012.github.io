// Small DOM helpers. Everything user- or data-derived goes in through textContent, never innerHTML.
export const $ = (s, r = document) => r.querySelector(s);
export const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));

export function el(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === "class") n.className = v;
    else if (k === "text") n.textContent = v;
    else if (k === "style") n.setAttribute("style", v);
    else if (k.startsWith("on") && typeof v === "function") n.addEventListener(k.slice(2), v);
    else n.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) { if (kid == null || kid === false) continue; n.append(kid.nodeType ? kid : document.createTextNode(String(kid))); }
  return n;
}

export const snippet = (s, n = 180) => { s = (s || "").replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n - 1).replace(/\s+\S*$/, "") + "…" : s; };
export const f2 = (v) => (Number.isFinite(v) ? v.toFixed(2) : "–");
export const prefersReduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

// Count a number up once. Respects reduced motion.
export function countUp(node, to, { dur = 1100, dec = 0, fmt = null } = {}) {
  const show = (v) => (node.textContent = fmt ? fmt(v) : v.toFixed(dec));
  if (prefersReduced()) return show(to);
  const t0 = performance.now();
  const step = (t) => { const p = Math.min(1, (t - t0) / dur); show(to * (1 - Math.pow(1 - p, 3))); if (p < 1) requestAnimationFrame(step); else show(to); };
  requestAnimationFrame(step);
}

export function onceVisible(node, fn, margin = "0px 0px -12% 0px") {
  if (!("IntersectionObserver" in window)) return fn();
  const io = new IntersectionObserver((es) => { if (es.some((e) => e.isIntersecting)) { io.disconnect(); fn(); } }, { rootMargin: margin });
  io.observe(node);
}
