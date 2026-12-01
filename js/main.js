// Embedding Space: wiring. One assistant, one cloud, one evidence panel.
import { createAssistant, SAMPLE_QUESTIONS } from "../shared/rag/assistant.js";
import { Cloud, PAL, KINDS, KIND_LABEL, rgbCss } from "./cloud.js";
import { Evidence } from "./panel.js";
import { initSections } from "./sections.js";
import { $, $$, el, snippet, onceVisible } from "./util.js";

const root = document.documentElement;
root.classList.add("js");
const BASE = "shared";
const params = new URLSearchParams(location.search);
// The brief states the smart tier is about 46 MB. The live total replaces it as soon as a download starts.
const SMART_MB_HINT = 46;
const mqReduced = matchMedia("(prefers-reduced-motion: reduce)");
const isNarrow = () => innerWidth < 760;
const coarse = matchMedia("(hover: none) and (pointer: coarse)").matches || isNarrow();

/* ---------- theme ---------- */
function applyPaletteVars(theme) {
  const p = PAL[theme];
  for (const k of KINDS) root.style.setProperty(`--k-${k}`, rgbCss(p[k]));
}
let cloud = null;
function setTheme(t, save = true) {
  root.dataset.theme = t; applyPaletteVars(t);
  const b = $("#theme"); b.setAttribute("aria-label", t === "dark" ? "Switch to daylight theme" : "Switch to space theme"); b.title = b.getAttribute("aria-label");
  if (save) { try { localStorage.setItem("v2-theme", t); } catch (e) { /* storage can be blocked */ } }
  cloud?.setTheme(t);
}
setTheme(root.dataset.theme, false);
$("#theme").addEventListener("click", () => setTheme(root.dataset.theme === "dark" ? "light" : "dark"));

/* ---------- small layout helpers ---------- */
const dock = $("#ask");
const setDock = () => root.style.setProperty("--dock-h", Math.ceil(dock.getBoundingClientRect().height) + "px");
setDock(); if ("ResizeObserver" in window) new ResizeObserver(setDock).observe(dock);
$("#hud-toggle").addEventListener("click", (e) => { const o = $("#hud").classList.toggle("open"); e.currentTarget.setAttribute("aria-expanded", String(o)); });
$$(".panel, .cards > li, .demos > li, .how-grid > li").forEach((n) => n.classList.add("reveal"));
const io = "IntersectionObserver" in window ? new IntersectionObserver((es) => es.forEach((e) => { if (e.isIntersecting) { e.target.classList.add("in"); io.unobserve(e.target); } }), { rootMargin: "0px 0px -8% 0px", threshold: 0.04 }) : null;
const watchReveal = () => $$(".reveal").forEach((n) => (io ? io.observe(n) : n.classList.add("in")));

/* ---------- boot ---------- */
const hint = $("#hero-hint"), status = $("#hero-status");
const tierCallbacks = [];
let a, content, baseline, evalMeta;
let llmOn = true, llmEnabled = false;

try {
  const [c, bl, ev] = await Promise.all([
    fetch(`${BASE}/content.json`).then((r) => r.json()),
    null, null,
  ]);
  content = c;
  a = await createAssistant({ base: BASE, onTier: (t, s, err) => { paintTier(t); tierCallbacks.forEach((f) => f(t, s)); }, onProgress: (p) => paintProgress(p) });
  baseline = await a.baseline();
  const evj = await a.evalQuestions();
  evalMeta = { note: evj.note, questions: evj.questions, sourceNote: baseline.source ? baseline.source.charAt(0).toUpperCase() + baseline.source.slice(1) + "." : "" };
} catch (e) {
  console.error(e); status.textContent = "The knowledge base could not be loaded. Keyword search is unavailable, but the page text below is complete.";
  throw e;
}

/* ---------- cloud ---------- */
const tip = $("#tip"), overlay = $("#overlay");
const badgeEls = new Map(); let qEl = null;
cloud = new Cloud($("#stage"), a.projection(), {
  reduced: mqReduced.matches, coarse, forceRenderer: params.get("renderer") || "",
  onHover: (i, x, y) => {
    if (i < 0) { tip.hidden = true; return; }
    const c = a.chunks[i];
    tip.replaceChildren(el("b", { text: c.label }), el("div", { class: "t-meta", text: `${KIND_LABEL[c.kind] || c.kind} · ${c.words} words` }), el("p", { text: snippet(c.text, 170) }), el("i", { text: "Click to open the source card" }));
    tip.hidden = false;
    const w = tip.offsetWidth, h = tip.offsetHeight;
    tip.style.transform = `translate(${Math.min(innerWidth - w - 12, x + 16)}px, ${Math.min(innerHeight - h - 12, y + 16)}px)`;
  },
  onPick: (i) => openChunk(i),
  onBadges: ({ q, items }) => {
    if (!q) { qEl?.remove(); qEl = null; } else {
      if (!qEl) { qEl = el("div", { class: "qlabel", title: "Your question, placed near the points it matched. Its position is an approximation, not a true projection." }); overlay.append(qEl); }
      qEl.textContent = q.text ? `your question · ${q.text}` : "your question";
      if (q.x != null) { const lw = qEl.offsetWidth; let lx = q.x + 14; if (lx + lw > innerWidth - (panelOpen && !isNarrow() ? 500 : 12)) lx = q.x - lw - 14; qEl.style.transform = `translate(${Math.round(Math.max(8, lx))}px, ${Math.round(q.y - 30)}px)`; }
    }
    const keep = new Set();
    for (const it of items) {
      keep.add(it.n); let b = badgeEls.get(it.n);
      if (!b) { b = el("div", { class: "badge", text: String(it.n) }); overlay.append(b); badgeEls.set(it.n, b); }
      b.style.transform = `translate(${Math.round(it.x + 16)}px, ${Math.round(it.y - 16)}px)`;
    }
    for (const [n, b] of badgeEls) if (!keep.has(n)) { b.remove(); badgeEls.delete(n); }
  },
  onRenderer: (k) => { $("#dock-fine").dataset.renderer = k; },
});
cloud.setTheme(root.dataset.theme);
mqReduced.addEventListener?.("change", (e) => cloud.setReduced(e.matches));

/* ---------- source card ---------- */
const card = $("#card"); let cardFrom = null;
function openChunk(i) {
  const c = a.chunks[i]; if (!c) return;
  cardFrom = document.activeElement;
  $("#card-kind").textContent = KIND_LABEL[c.kind] || c.kind; $("#card-kind").style.setProperty("--c", `var(--k-${c.kind})`);
  $("#card-title").textContent = c.label; $("#card-id").textContent = `${c.id} · ${c.words} words`;
  $("#card-text").textContent = c.text; $("#card-link").href = c.url;
  const near = a.rag.neighbors?.[i] || [];
  $("#card-near").replaceChildren(el("b", { text: "Nearest in meaning" }), ...near.slice(0, 3).map(([j, s]) => el("button", { type: "button", onclick: () => openChunk(j), text: `${a.chunks[j].label} (${s.toFixed(2)})` })));
  card.hidden = false; cloud.setSelected(i); $("#card-close").focus({ preventScroll: true });
}
function closeCard() { if (card.hidden) return; card.hidden = true; cloud.setSelected(-1); if (cardFrom && document.contains(cardFrom) && cardFrom !== document.body) cardFrom.focus({ preventScroll: true }); cardFrom = null; }
$("#card-close").addEventListener("click", closeCard);
addEventListener("keydown", (e) => { if (e.key !== "Escape") return; if (!card.hidden) closeCard(); else if (ev.isOpen) ev.close(); });

/* ---------- evidence + ask ---------- */
let run = 0;
const ev = new Evidence(a, {
  indexOf: (id) => cloud.indexOf(id), openChunk, hover: (i) => cloud.setHover(i, true), replay: () => cloud.replay(),
  onToggle: (open) => { panelOpen = open; root.classList.toggle("ev-open", open); applyScroll(); if (!open) { run++; cloud.clearQuery(); } },
});
let panelOpen = false;

async function ask(q) {
  q = (q || "").trim(); if (!q) return;
  const token = ++run;
  ev.begin(q); cloud.beginQuery(); applyScroll();
  const useLLM = llmEnabled && a.state.llm === "ready" && llmOn;
  let result;
  try {
    result = await a.ask(q, {
      useLLM,
      onEvent: (e) => { if (token !== run) return; ev.onEvent(e); cloud.onEvent(e); },
      onToken: (t) => { if (token === run) ev.token(t); },
    });
  } catch (err) { console.error(err); if (token === run) ev.error(err); return; }
  if (token !== run) return;
  ev.finish(result); cloud.finish(result); window.__lastResult = result;
}
$("#ask").addEventListener("submit", (e) => { e.preventDefault(); ask($("#q").value); });
const samples = SAMPLE_QUESTIONS;
$("#samples").replaceChildren(...samples.map((s) => el("button", { type: "button", text: s, onclick: () => { $("#q").value = s; ask(s); } })));

/* ---------- tiers (HUD) ---------- */
const smartBtn = $("#t-smart"), llmBtn = $("#t-llm");
const bar = (btn, pct) => { btn.querySelector(".tier-bar i").style.width = pct + "%"; };
const setMeta = (btn, text) => { btn.querySelector(".tier-meta").textContent = text; };
function paintTier(tier) {
  const s = a.state[tier];
  if (tier === "smart") {
    smartBtn.dataset.state = s; smartBtn.disabled = s === "loading" || s === "ready";
    if (s === "idle") { setMeta(smartBtn, `about ${SMART_MB_HINT} MB · runs in this browser`); bar(smartBtn, 0); }
    if (s === "loading") setMeta(smartBtn, "loading…");
    if (s === "ready") { setMeta(smartBtn, "ready · running in this browser"); bar(smartBtn, 100); }
    if (s === "failed") { setMeta(smartBtn, "could not load · keyword search still works · tap to retry"); bar(smartBtn, 0); smartBtn.disabled = false; }
    if (s === "ready") { $("#dock-fine").textContent = "Meaning search and the reranker are loaded. Runs in this browser. Nothing you type leaves it."; }
  } else {
    if (!llmEnabled) return;
    llmBtn.dataset.state = s;
    llmBtn.disabled = s === "loading" || !a.caps.webgpu;
    if (s === "idle") setMeta(llmBtn, llmIdleText());
    if (s === "loading") setMeta(llmBtn, "loading…");
    if (s === "ready") { llmBtn.setAttribute("aria-pressed", String(llmOn)); setMeta(llmBtn, `${a.llmInfo.id} · ${llmOn ? "on" : "off"} · tap to switch`); bar(llmBtn, 100); }
    if (s === "failed") { setMeta(llmBtn, "could not load · quoted answers are used · tap to retry"); bar(llmBtn, 0); }
  }
}
function llmIdleText() {
  if (!a.caps.webgpu) return `needs ${a.llmInfo.needs}, not available here · quoted answers are used`;
  return `about ${a.llmInfo.approxMB} MB · from ${a.llmInfo.host} · needs ${a.llmInfo.needs}`;
}
function paintProgress({ tier, pct, loadedMB, totalMB }) {
  const b = tier === "llm" ? llmBtn : smartBtn; bar(b, pct);
  setMeta(b, `${loadedMB.toFixed(1)} of ${totalMB.toFixed(0)} MB · ${Math.round(pct)}%`);
}
smartBtn.addEventListener("click", () => a.enable("smart"));
llmBtn.addEventListener("click", () => { if (a.state.llm === "ready") { llmOn = !llmOn; paintTier("llm"); } else a.enable("llm"); });
llmEnabled = a.llmInfo.enabled !== false && a.state.llm !== "disabled";
if (llmEnabled) {
  llmBtn.hidden = false; paintTier("llm");
  if (!a.caps.webgpu) llmBtn.setAttribute("aria-disabled", "true");
  $("#hud-note").textContent = `Nothing you type leaves this browser. The optional language model file is downloaded from ${a.llmInfo.host}; your questions are not sent there.`;
} else {
  // Switched off in the engine: nothing to turn on. Show the engine's own reason, as a decision.
  const why = $("#t-why"), pop = $("#why-pop");
  $("#why-text").textContent = a.llmInfo.disabledReason || "";
  why.hidden = false;
  if (isNarrow()) pop.hidden = false;
  why.addEventListener("click", () => { const o = pop.hidden; pop.hidden = !o; why.setAttribute("aria-expanded", String(o)); });
  addEventListener("keydown", (e) => { if (e.key === "Escape" && !pop.hidden && card.hidden && !ev.isOpen && !isNarrow()) { pop.hidden = true; why.setAttribute("aria-expanded", "false"); why.focus(); } });
}
paintTier("smart");

/* ---------- sections ---------- */
initSections({ a, content, cloud, baseline, evalMeta, samples, ask, openChunk, onTier: tierCallbacks });
watchReveal();

/* ---------- scroll steers the camera ---------- */
const D = (yaw, pitch, dist, sx = 0, sy = 0, extra = {}) => ({ yaw, pitch, dist, sx, sy, tx: 0, ty: 0, tz: 0, ...extra });
const KF_DESK = { top: D(0.35, 0.18, 3.5, 0.38), knowledge: D(1.25, 0.3, 3.0, 0.34), travel: D(2.2, -0.12, 3.1, -0.34), how: D(2.9, 0.32, 4.3, 0, 0.1), honesty: D(3.7, 0.1, 3.6, 0.34), evaluation: D(4.5, 0.36, 4.2, 0, 0.14), work: D(5.3, -0.2, 3.9, 0.2), skills: D(6.0, 0.25, 3.9, -0.2), demos: D(6.7, -0.1, 3.7, 0.2), contact: D(7.4, 0.2, 3.3, 0.34) };
const KF_MOB = { top: D(0.35, 0.2, 4.1, 0, -0.42), knowledge: D(1.25, 0.3, 3.3, 0, 0.42), travel: D(2.2, -0.1, 3.4, 0, 0.42), how: D(2.9, 0.3, 4.0, 0, 0.4), honesty: D(3.7, 0.1, 3.8, 0, 0.42), evaluation: D(4.5, 0.36, 4.0, 0, 0.4), work: D(5.3, -0.2, 4.0, 0, 0.4), skills: D(6.0, 0.25, 4.0, 0, 0.4), demos: D(6.7, -0.1, 4.0, 0, 0.4), contact: D(7.4, 0.2, 3.5, 0, 0.4) };
const stops = ["top", "knowledge", "travel", "how", "honesty", "evaluation", "work", "skills", "demos", "contact"].map((id) => ({ id, el: id === "how" ? $(".how") : $("#" + id) })).filter((s) => s.el);
let centers = [];
const measure = () => { centers = stops.map((s) => { const r = s.el.getBoundingClientRect(); return { id: s.id, y: r.top + scrollY + (s.id === "top" ? Math.min(r.height / 2, 300) : r.height / 2) }; }); };
const ss = (t) => t * t * (3 - 2 * t);
function applyScroll() {
  if (!centers.length) measure();
  const KF = isNarrow() ? KF_MOB : KF_DESK, y = scrollY + innerHeight * 0.5;
  let i = 0; while (i < centers.length - 1 && y > centers[i + 1].y) i++;
  const A = KF[centers[i].id], Bk = KF[centers[Math.min(i + 1, centers.length - 1)].id];
  const span = (centers[Math.min(i + 1, centers.length - 1)].y - centers[i].y) || 1, t = ss(Math.max(0, Math.min(1, (y - centers[i].y) / span)));
  const k = {}; for (const key of Object.keys(A)) k[key] = A[key] + (Bk[key] - A[key]) * t;
  k.yaw += scrollY / innerHeight * 0.06;
  if (panelOpen) { if (isNarrow()) k.sy = 0.5; else k.sx -= 0.34; }
  cloud.setCamera(k);
  const hr = $(".hero-copy").getBoundingClientRect();
  cloud.quiet = !panelOpen && hr.bottom > 0 && hr.top < innerHeight ? { x0: hr.left - 10, y0: hr.top - 10, x1: hr.right + 10, y1: hr.bottom + 10, k: 0.72 } : null;
  cloud.dirty = true;
}
addEventListener("scroll", applyScroll, { passive: true });
addEventListener("resize", () => { measure(); applyScroll(); });
addEventListener("load", () => { measure(); applyScroll(); });
setTimeout(() => { measure(); applyScroll(); }, 600); setTimeout(() => { measure(); applyScroll(); }, 2500);
measure(); applyScroll();

/* ---------- ready ---------- */
const nSrc = new Set(a.chunks.map((c) => c.source)).size;
status.textContent = `${a.chunks.length} chunks from ${nSrc} public pages are loaded. Ask below, or scroll.`;
hint.classList.add("ready");
if (isNarrow()) $("#q").placeholder = "Ask a question";
$("#q").disabled = false; $("#ask-btn").disabled = false;
if (!document.hidden) cloud.start();
document.addEventListener("visibilitychange", () => { if (!document.hidden) cloud.start(); });
window.__v2 = { a, cloud, ask, ev, openChunk, setTheme, paintTier, paintProgress };   // handles for the test runs in the README
if (params.get("q")) ask(params.get("q"));
