// The evidence panel: live pipeline, answer with numbered citations, source cards, refusal states.
// Every value shown here comes from the engine's onEvent stream or the ask() result.
import { $, el, snippet, f2 } from "./util.js";
import { KIND_LABEL } from "./cloud.js";

const SVG = "http://www.w3.org/2000/svg";
function svg(w, h, inner) { const s = document.createElementNS(SVG, "svg"); s.setAttribute("viewBox", `0 0 ${w} ${h}`); s.setAttribute("aria-hidden", "true"); s.innerHTML = inner; return s; }

const MODE_LABEL = { lexical: "keyword search only", hybrid: "keyword + meaning, fused", rerank: "keyword + meaning, fused and reranked" };
const SCOPE_HEAD = {
  private: "That is not in the public pages.",
  injection: "That is an instruction, not a question.",
  availability: "The public pages say nothing about that.",
  empty: "Ask about the work, the skills, the demos or the essay.",
};

export class Evidence {
  constructor(a, hooks) {
    this.a = a; this.h = hooks;
    this.root = $("#evidence"); this.body = $("#ev-body"); this.qEl = $("#ev-q"); this.ans = $("#ev-answer");
    this.srcSec = $("#ev-sources-sec"); this.srcList = $("#ev-sources"); this.stageList = $("#ev-stages");
    $("#ev-close").addEventListener("click", () => this.close());
    $("#ev-replay").addEventListener("click", () => hooks.replay());
    this.isOpen = false; this.tokens = "";
  }
  label(i) { return this.a.chunks[i]?.label || "?"; }

  open() { this.root.classList.add("open"); this.root.removeAttribute("inert"); this.isOpen = true; this.h.onToggle(true); }
  close() { if (!this.isOpen) return; this.root.classList.remove("open"); this.root.setAttribute("inert", ""); this.isOpen = false; this.h.onToggle(false); }

  begin(question) {
    this.tokens = ""; this.qEl.textContent = question;
    this.ans.replaceChildren(el("p", { class: "thinking" }, el("i"), el("span", { text: "Working. Each stage below lights up as the engine reports it." })));
    this.srcSec.hidden = true; this.srcList.replaceChildren();
    this.stageList.replaceChildren(...this.a.stages.map((s) => el("li", { class: "stage", "data-stage": s.id, "data-s": "idle" },
      el("span", { class: "ic", "aria-hidden": "true" }),
      el("div", { class: "sn" }, el("span", { text: s.name }), el("small", { class: "st", text: "waiting" })),
      el("div", { class: "sd" }, el("span", { class: "bl", text: s.blurb })))));
    this.body.scrollTop = 0; this.open();
  }

  token(t) {
    this.tokens += t;
    let p = this.ans.querySelector(".stream");
    if (!p) { this.ans.replaceChildren(el("p", { class: "kindline", text: "Language model, writing now. It is checked before you see it as the answer." }), el("p", { class: "ans stream" })); p = this.ans.querySelector(".stream"); }
    p.textContent = this.tokens;
  }

  onEvent(ev) {
    const li = this.stageList.querySelector(`[data-stage="${ev.stage}"]`); if (!li) return;
    const st = li.querySelector(".st"), sd = li.querySelector(".sd");
    if (ev.status === "start") { li.dataset.s = "running"; st.textContent = "running"; return; }
    if (ev.status === "skipped") { li.dataset.s = "skipped"; st.textContent = "skipped"; sd.replaceChildren(el("span", { class: "bl", text: ev.data?.reason || "Not used." })); return; }
    li.dataset.s = "done"; st.textContent = ev.ms != null ? `${ev.ms < 10 ? ev.ms.toFixed(1) : Math.round(ev.ms)} ms` : "done";
    const d = ev.data || {}; let content;
    switch (ev.stage) {
      case "scope": if (!d.ok) li.dataset.fail = "1"; content = el("span", { text: d.ok ? "In scope. The search can go ahead." : `Stopped (${d.kind}). ${d.reason}` }); break;
      case "rewrite": content = d.added?.length ? [el("span", { class: "bl", text: "Added related terms" }), el("div", { class: "tags" }, d.added.map((t) => el("span", { text: t })))] : el("span", { text: "No related terms added." }); break;
      case "lexical": {
        const terms = (d.terms || []).slice().sort((a, b) => b.idf - a.idf).slice(0, 8);
        const top = d.hits.slice(0, 3), mx = d.hits[0]?.score || 1;
        content = [el("div", { class: "tags" }, terms.map((t) => el("span", {}, t.term, " ", el("em", { text: `idf ${t.idf}` })))), ...top.map((h) => this.mini(this.label(h.i), h.score / mx, f2(h.score), "var(--lex)"))];
        if (!d.hits.length) content = el("span", { text: "No chunk shares a word with the question." });
        break;
      }
      case "dense": {
        const top = d.hits.slice(0, 3);
        content = [el("span", { class: "bl", text: "Cosine similarity, closest chunks" }), ...top.map((h) => this.mini(this.label(h.i), Math.max(0, h.score), f2(h.score), "var(--den)"))]; break;
      }
      case "fuse": {
        const top = d.list.slice(0, 4), mx = d.list[0]?.score || 1;
        content = top.map((h) => this.mini(`${this.label(h.i)}  (${h.ranks?.[0] ? "kw #" + h.ranks[0] : "kw –"}, ${h.ranks?.[1] ? "meaning #" + h.ranks[1] : "meaning –"})`, h.score / mx, h.score.toFixed(3), "var(--fus)")); break;
      }
      case "rerank": {
        const top = d.list.slice(0, 4), hi = Math.max(...d.list.map((l) => l.final)), lo = Math.min(...d.list.map((l) => l.final)), span = Math.max(1e-6, hi - lo);
        content = [el("span", { class: "bl", text: "Cross-encoder logit plus a small source prior" }), ...top.map((h) => this.mini(`${this.label(h.i)}  (was #${h.fusedRank})`, (h.final - lo) / span, f2(h.final), "var(--win)"))]; break;
      }
      case "gate": {
        const pad = Math.max(0.15 * Math.abs(d.threshold), 0.1), lo = Math.min(d.value, d.threshold) - 1.5 * pad, hi = Math.max(d.value, d.threshold) + 1.5 * pad, pos = (x) => ((x - lo) / (hi - lo)) * 100;
        if (!d.pass) li.dataset.fail = "1";
        content = [el("span", { text: `${d.metric} ${f2(d.value)} ${d.pass ? "≥" : "<"} bar ${d.threshold}. ${d.pass ? "Enough evidence to answer." : "Not enough evidence."}` }),
          el("div", { class: "meter" + (d.pass ? "" : " fail"), style: `--t:${pos(d.threshold)}%`, role: "img", "aria-label": `${d.metric} ${f2(d.value)} against bar ${d.threshold}` }, el("i", { style: `width:${pos(d.value)}%` }), el("b"))]; break;
      }
      case "generate": content = el("span", { text: d.mode === "generated" ? "Written by the language model." : "Quoted straight from the sources." }); break;
      case "verify": {
        if (!d.ok) li.dataset.fail = "1";
        content = el("ul", { class: "checks" }, (d.checks || []).map((c) => el("li", { class: c.ok ? "" : "no" }, c.name, " ", el("small", { text: `· ${c.detail}` })))); break;
      }
      default: content = el("span", { text: "done" });
    }
    sd.replaceChildren(...[].concat(content));
  }

  mini(label, frac, val, color) {
    return el("div", { class: "mini" }, el("span", { text: label, title: label }), el("span", { class: "mb", style: `--w:${Math.round(Math.max(2, Math.min(100, frac * 100)))};--c:${color}` }, el("i")), el("span", { text: val }));
  }

  cite(n) {
    const c = this.lastCitations?.find((x) => x.n === n);
    const i = c ? this.h.indexOf(c.chunk.id) : -1;
    return el("button", { class: "cite", type: "button", "aria-label": `Source ${n}${c ? ": " + c.chunk.label : ""}`,
      onclick: () => i >= 0 && this.h.openChunk(i), onmouseenter: () => i >= 0 && this.h.hover(i), onmouseleave: () => this.h.hover(-1), onfocus: () => i >= 0 && this.h.hover(i), onblur: () => this.h.hover(-1) }, String(n));
  }

  srcItem(c, grey = false) {
    const ch = c.chunk, i = this.h.indexOf(ch.id);
    const score = grey ? `score ${f2(c.score)}` : c.logit != null ? `reranker ${f2(c.logit)}` : `score ${f2(c.score)}`;
    return el("li", { class: "src" + (grey ? " grey" : "") },
      el("span", { class: "num", "aria-hidden": "true", text: grey ? "·" : String(c.n) }),
      el("h4", {}, el("span", { text: (grey ? "" : `[${c.n}] `) + ch.label }), el("span", { class: "kind-chip", style: `--c:var(--k-${ch.kind})`, text: KIND_LABEL[ch.kind] || ch.kind }), el("span", { class: "sc", text: score })),
      el("p", { text: snippet(ch.text, 210) }),
      el("div", { class: "acts" }, el("button", { type: "button", onclick: () => i >= 0 && this.h.openChunk(i), text: "Read the chunk" }), el("a", { href: ch.url, target: "_blank", rel: "noopener noreferrer", text: "Open the source page" })));
  }

  finish(r) {
    this.lastCitations = r.citations || [];
    this.ans.replaceChildren();
    if (r.refused) { this.refusal(r); this.timing(r); return; }
    const meta = `${r.answer.kind === "generated" ? "Written by the language model, then checked sentence by sentence" : "Quoted from the sources, each sentence checked as verbatim"} · ${MODE_LABEL[r.mode] || r.mode}`;
    const p = el("p", { class: "ans" });
    if (r.answer.kind === "extractive") r.answer.parts.forEach((part, k) => { if (k) p.append(" "); p.append(part.sentence, " ", this.cite(part.n)); });
    else {
      let last = 0; const txt = r.answer.text;
      for (const m of txt.matchAll(/\[(\d+)\]/g)) { p.append(txt.slice(last, m.index)); p.append(this.cite(+m[1])); last = m.index + m[0].length; }
      p.append(txt.slice(last));
    }
    this.ans.append(el("p", { class: "kindline", text: meta }), p);
    if (r.rejectedText) this.ans.append(el("details", { class: "rej" }, el("summary", { text: "The language model wrote something that failed the checks" }), el("blockquote", { text: r.rejectedText })));
    this.srcSec.querySelector("h3").textContent = "Sources"; this.srcList.replaceChildren(...r.citations.map((c) => this.srcItem(c))); this.srcSec.hidden = false;
    this.timing(r);
  }

  timing(r) {
    const t = r.timings || {}; const parts = [`total ${Math.round(t.total ?? 0)} ms`]; if (t.generate) parts.push(`language model ${Math.round(t.generate)} ms`);
    $("#ev-timing")?.remove(); this.body.append(el("p", { class: "timing", id: "ev-timing", text: parts.join(" · ") }));
  }

  refusal(r) {
    const weak = r.refusalKind === "weak-evidence";
    const art = weak
      ? svg(220, 54, `<g class="cl"><circle cx="150" cy="22" r="3"/><circle cx="162" cy="32" r="2.5"/><circle cx="172" cy="18" r="3.2"/><circle cx="184" cy="30" r="2.6"/><circle cx="196" cy="24" r="3"/></g><circle class="far" cx="22" cy="28" r="6"/><path d="M30 28 C 70 10, 110 44, 144 24"/>`)
      : svg(220, 54, `<circle class="far" cx="22" cy="28" r="6"/><path d="M30 28 H 150"/><path d="M162 10 V 46" style="stroke-dasharray:none;stroke-width:3"/>`);
    const head = weak ? "Too far from anything." : (SCOPE_HEAD[r.refusalKind] || "That is outside what it can answer.");
    const box = el("div", { class: "refusal" }, art, el("h3", { text: head }), el("p", { text: r.reason }),
      el("p", { class: "hint", text: weak ? "Not an error. The nearest points are greyed in the map." : "Stopped at the scope check, before any search ran." }));
    this.ans.append(box);
    if (weak && r.nearest?.length) {
      this.srcList.replaceChildren(...r.nearest.map((c) => this.srcItem(c, true)));
      this.srcSec.querySelector("h3").textContent = "Nearest points it found"; this.srcSec.hidden = false;
    } else this.srcSec.hidden = true;
    if (!weak) this.srcSec.querySelector("h3").textContent = "Sources";
    if (r.refusalKind && r.refusalKind !== "weak-evidence") this.srcSec.querySelector("h3").textContent = "Sources";
    if (!weak) return;
  }

  error(e) { this.ans.replaceChildren(el("div", { class: "refusal" }, el("h3", { text: "Something went wrong." }), el("p", { text: String(e && e.message || e) }))); }
}
