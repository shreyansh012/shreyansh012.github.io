// RAG engine: orchestrates the stages in core.js and emits a trace the pages can animate.
// Backends (optional, loaded on demand): embed(text)->Float32Array, rerank(q, texts)->number[], generate(opts)->string.
import * as C from "./core.js";

export const STAGES = [
  { id: "scope", name: "Scope check", blurb: "Is this a question the public pages can answer?" },
  { id: "rewrite", name: "Rewrite", blurb: "Clean the question and add related terms." },
  { id: "lexical", name: "Keyword search", blurb: "BM25 scores exact word matches." },
  { id: "dense", name: "Meaning search", blurb: "Sentence embeddings find similar meaning." },
  { id: "fuse", name: "Fuse", blurb: "Reciprocal rank fusion merges both lists." },
  { id: "rerank", name: "Rerank", blurb: "A cross-encoder reads question and passage together." },
  { id: "gate", name: "Gate", blurb: "Is the best evidence strong enough to answer?" },
  { id: "generate", name: "Answer", blurb: "Quote the evidence, or let a small model write it." },
  { id: "verify", name: "Verify", blurb: "Check every sentence against its source." },
];

const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

async function loadJson(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: ${r.status}`);
  return r.json();
}

async function loadBin(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: ${r.status}`);
  return new Uint8Array(await r.arrayBuffer());
}

export class Rag {
  constructor(kb, emb, backends = {}, sentences = null, bins = {}) {
    this.chunks = kb.chunks;
    this.byId = new Map(this.chunks.map((c, i) => [c.id, i]));
    this.D = emb.dim;
    this.mat = C.decodeEmbeddings(emb, bins.emb);
    this.pca = emb.pca;
    this.neighbors = emb.neighbors;
    this.embModel = emb.model;
    this.bm25 = new C.BM25(this.chunks.map(c => `${c.label} ${c.title} ${c.text}`));
    this.backends = backends;
    this.cache = new Map();
    this.sent = null;
    if (sentences) {
      const index = new Map(sentences.idx.map(([ci, si], row) => [ci + ":" + si, row]));
      this.sent = { vecs: C.decodeEmbeddings(sentences, bins.sent), D: sentences.dim, index, count: sentences.idx.length };
    }
  }

  static async create({ base = "../shared", backends = {}, loader = loadJson, bin = loadBin } = {}) {
    const [kb, emb, sentences] = await Promise.all([loader(`${base}/kb/chunks.json`), loader(`${base}/kb/embeddings.json`), loader(`${base}/kb/sentences.json`)]);
    const [eb, sb] = await Promise.all([
      emb.enc === "bin" ? bin(`${base}/kb/${emb.file}`) : null,
      sentences.enc === "bin" ? bin(`${base}/kb/${sentences.file}`) : null,
    ]);
    return new Rag(kb, emb, backends, sentences, { emb: eb, sent: sb });
  }

  setBackends(b) { Object.assign(this.backends, b); }
  has(k) { return typeof this.backends[k] === "function"; }
  vec(i) { return this.mat.subarray(i * this.D, (i + 1) * this.D); }
  chunkSim(i, j) {
    let s = 0; const a = this.vec(i), b = this.vec(j);
    for (let d = 0; d < this.D; d++) s += a[d] * b[d];
    return Math.max(0, s);
  }

  async embedQuery(q) {
    if (this.cache.has(q)) return this.cache.get(q);
    const v = await this.backends.embed(q);
    this.cache.set(q, v); return v;
  }

  // ----- retrieval, with each mode usable alone for ablations -----
  async retrieve(question, { mode = "rerank", signals = {} } = {}, emit = () => {}) {
    let t = now();
    const rw = C.rewriteQuery(question);
    emit({ stage: "rewrite", status: "done", ms: now() - t, data: rw });

    t = now();
    const lex = this.bm25.search(rw.expanded, C.CONFIG.topLexical);
    signals.bm25Top = lex.hits[0]?.score || 0;
    emit({ stage: "lexical", status: "done", ms: now() - t,
      data: { terms: lex.terms, hits: lex.hits.map(h => ({ i: h.i, id: this.chunks[h.i].id, score: h.score })) } });

    let dense = null;
    if ((mode === "dense" || mode === "hybrid" || mode === "rerank") && this.has("embed")) {
      t = now();
      const qv = await this.embedQuery(question);
      const cos = C.cosineAgainst(qv, this.mat, this.D);
      dense = C.topK(cos, C.CONFIG.topDense);
      signals.cosTop = dense[0].score;
      emit({ stage: "dense", status: "done", ms: now() - t,
        data: { hits: dense.map(h => ({ i: h.i, id: this.chunks[h.i].id, score: h.score })), all: cos } });
    } else {
      emit({ stage: "dense", status: "skipped", data: { reason: "The embedding model is not loaded." } });
    }

    const tFuse = now();
    let fused;
    if (mode === "lexical") fused = lex.hits.map(h => ({ i: h.i, score: h.score, ranks: { 0: 0 } }));
    else if (mode === "dense" && dense) fused = dense.map(h => ({ i: h.i, score: h.score, ranks: { 1: 0 } }));
    else {
      const lists = [lex.hits]; if (dense) lists.push(dense);
      fused = C.rrf(lists);
    }
    emit({ stage: "fuse", status: mode === "lexical" || mode === "dense" ? "skipped" : "done", ms: now() - tFuse,
      data: { list: fused.slice(0, C.CONFIG.fuseTop).map(f => ({ i: f.i, id: this.chunks[f.i].id, score: f.score, ranks: f.ranks })) } });

    let ranked = fused.slice(0, C.CONFIG.fuseTop);
    if (mode === "rerank" && this.has("rerank") && ranked.length) {
      t = now();
      const logits = await this.backends.rerank(question, ranked.map(f => `${this.chunks[f.i].label}. ${this.chunks[f.i].text}`));
      ranked = ranked.map((f, n) => {
        const kind = this.chunks[f.i].kind;
        const prior = 8 * (C.CONFIG.prior[kind] || 0);
        return { ...f, logit: logits[n], prior, final: logits[n] + prior, fusedRank: n + 1 };
      }).sort((a, b) => b.final - a.final);
      signals.rerankTop = ranked[0].logit;
      emit({ stage: "rerank", status: "done", ms: now() - t,
        data: { list: ranked.map(r => ({ i: r.i, id: this.chunks[r.i].id, logit: r.logit, prior: r.prior, final: r.final, fusedRank: r.fusedRank })) } });
      // diversify so the answer is not four copies of one passage
      const picked = C.mmr(ranked.map(r => ({ i: r.i, score: r.final })), (a, b) => this.chunkSim(a, b), C.CONFIG.finalK);
      const keep = new Set(picked.map(p => p.i));
      ranked = picked.map(p => ranked.find(r => r.i === p.i)).concat(ranked.filter(r => !keep.has(r.i)));
    } else {
      emit({ stage: "rerank", status: "skipped", data: { reason: mode === "rerank" ? "The reranker is not loaded." : "Not used in this mode." } });
      ranked = ranked.map(r => ({ ...r, final: r.score }));
    }
    return { ranked, signals, rewrite: rw, lex, dense };
  }

  gate(mode, s) {
    const g = C.CONFIG.gate;
    if (mode === "rerank" && s.rerankTop != null) return { pass: s.rerankTop >= g.rerank, metric: "reranker score", value: s.rerankTop, threshold: g.rerank };
    if ((mode === "hybrid" || mode === "dense" || mode === "rerank") && s.cosTop != null) return { pass: s.cosTop >= g.denseCos, metric: "best cosine", value: s.cosTop, threshold: g.denseCos };
    return { pass: s.bm25Top >= g.lexicalMin, metric: "best BM25", value: s.bm25Top, threshold: g.lexicalMin };
  }

  // ----- the full question flow -----
  async ask(question, { mode, useLLM = false, onEvent = () => {}, onToken = () => {}, signal } = {}) {
    const t0 = now();
    const emit = e => onEvent(e);
    const result = { question, refused: false, reason: "", citations: [], answer: null, mode: null, verify: null, gate: null, nearest: [], timings: {} };
    if (!mode) mode = this.has("rerank") ? "rerank" : this.has("embed") ? "hybrid" : "lexical";
    if (mode === "rerank" && !this.has("rerank")) mode = this.has("embed") ? "hybrid" : "lexical";
    if ((mode === "hybrid" || mode === "dense") && !this.has("embed")) mode = "lexical";
    result.mode = mode;

    emit({ stage: "scope", status: "start" });
    const tScope = now();
    const sc = C.scopeCheck(question);
    emit({ stage: "scope", status: "done", ms: now() - tScope, data: sc });
    if (!sc.ok) {
      result.refused = true; result.reason = sc.reason; result.refusalKind = sc.kind;
      for (const s of ["rewrite", "lexical", "dense", "fuse", "rerank", "gate", "generate", "verify"]) emit({ stage: s, status: "skipped", data: { reason: "Stopped at the scope check." } });
      result.timings.total = now() - t0;
      return result;
    }

    const signals = {};
    const r = await this.retrieve(question, { mode, signals }, emit);
    const tGate = now();
    const g = this.gate(mode, signals);
    emit({ stage: "gate", status: "done", ms: now() - tGate, data: g });
    result.gate = g; result.signals = signals; result.rewrite = r.rewrite;
    if (!g.pass) {
      result.refused = true;
      result.reason = "The best evidence scored below the bar, so the honest answer is that these sources do not say.";
      result.refusalKind = "weak-evidence";
      for (const s of ["generate", "verify"]) emit({ stage: s, status: "skipped", data: { reason: "Stopped at the gate." } });
      result.nearest = r.ranked.slice(0, 2).map(x => ({ n: 0, chunk: this.chunks[x.i], score: x.final }));
      result.timings.total = now() - t0;
      return result;
    }

    const top = r.ranked.slice(0, C.CONFIG.finalK);
    const ctx = top.map(x => this.chunks[x.i]);
    result.citations = top.map((x, n) => ({ n: n + 1, chunk: this.chunks[x.i], score: x.final, logit: x.logit }));

    emit({ stage: "generate", status: "start" });
    let gen = null, verify = null, verifyMs = 0;
    if (useLLM && this.has("generate")) {
      const t = now();
      let text = "";
      try {
        text = (await this.backends.generate({ messages: C.buildMessages(question, ctx), onToken, signal })).trim();
      } catch (e) { text = ""; result.generateError = String(e && e.message || e); }
      result.timings.generate = now() - t;
      if (text && !/^i do not know/i.test(text)) {
        const tv = now();
        verify = C.verifyAnswer(text, ctx, { question });
        verifyMs = now() - tv;
        if (verify.ok) gen = { kind: "generated", text: verify.text || text };
        else result.rejectedText = text;
      } else if (text) { result.rejectedText = text; verify = { ok: false, checks: [{ name: "model found an answer", ok: false, detail: "The model said it did not know." }] }; }
    }
    emit({ stage: "generate", status: "done", ms: result.timings.generate, data: { mode: gen ? "generated" : "extractive" } });
    // The quoted answer is always built. It is the default, and it sits beside a generated answer so a reader can compare.
    const tEx = now();
    const ex = C.composeExtractive(question, top, this.chunks, { qvec: this.cache.get(question) || null, sent: this.sent, expanded: r.rewrite.expanded });
    const idxOf = new Map(top.map((x, n) => [x.i, n + 1]));   // renumber citations to the order of the final list
    const quoted = { kind: "extractive", parts: ex.parts.map(p => ({ sentence: p.sentence, n: idxOf.get(p.chunk) })) };
    if (!gen) {
      gen = quoted;
      result.timings.generate = (result.timings.generate || 0) + (now() - tEx);
      if (!verify) {
        const tv = now();
        verify = C.verifyQuotes(gen.parts, ctx);
        verifyMs = now() - tv;
        verify.note = "Quoted sentences are checked for being verbatim.";
      } else verify.note = "The generated text failed, so the quoted version is shown.";
    } else {
      result.quoted = quoted;
      verify.note = "The generated text passed. The quoted answer is kept beside it.";
    }
    emit({ stage: "verify", status: "done", ms: verifyMs, data: verify });
    result.answer = gen; result.verify = verify;
    result.timings.total = now() - t0;
    return result;
  }

  // ----- frozen-question evaluation, with an ablation across modes -----
  async evaluate(questions, { modes = ["lexical", "dense", "hybrid", "rerank"], k = C.CONFIG.finalK, onProgress = () => {} } = {}) {
    const out = {};
    for (const mode of modes) {
      if ((mode === "dense" || mode === "hybrid") && !this.has("embed")) continue;
      if (mode === "rerank" && !this.has("rerank")) continue;
      const rows = [];
      for (let qi = 0; qi < questions.length; qi++) {
        const q = questions[qi];
        const sc = C.scopeCheck(q.q);
        let refused = !sc.ok, ranked = [];
        if (sc.ok) {
          const signals = {};
          const r = await this.retrieve(q.q, { mode, signals });
          const g = this.gate(mode, signals);
          refused = !g.pass;
          const seen = new Set();
          for (const x of r.ranked) { const s = this.chunks[x.i].source; if (!seen.has(s)) { seen.add(s); ranked.push(s); } }
          // rank sources by the chunk order used for the answer
        }
        rows.push({ q: q.q, refuse: !!q.refuse, gold: q.gold || [], ranked, refused, split: q.split || "dev", hit: q.refuse ? refused : (!refused && ranked.slice(0, k).some(s2 => (q.gold || []).includes(s2))) });
        onProgress({ mode, done: qi + 1, total: questions.length });
      }
      out[mode] = { metrics: C.evalMetrics(rows, k), rows };
    }
    return out;
  }
}
