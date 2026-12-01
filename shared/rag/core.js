// Pure RAG building blocks. No DOM, no network. Runs in the browser and in Node (tests).
// Everything the demo shows is computed here, not faked.

export const CONFIG = {
  bm25: { k1: 1.4, b: 0.72 },
  rrfK: 60,
  topLexical: 20,
  topDense: 20,
  fuseTop: 8,           // candidates sent to the reranker
  finalK: 4,            // chunks used for the answer
  // Gate thresholds. Calibrated on the frozen question set (see build/eval_run.mjs).
  gate: { rerank: -9.8, denseCos: 0.22, lexicalMin: 6.0 },
  mmrLambda: 0.78,
  prior: { meta: 0.0, site: 0.06, linkedin: 0.08, essay: 0.0, demo: 0.0, github: 0.04 },
  maxAnswerWords: 90,
};

// ---------- text ----------
const STOP = new Set(("a an the and or but if of to in on at by for with from as is are was were be been being do does did " +
  "done doing have has had having it its this that these those there here what which who whom whose when where why how " +
  "can could should would will shall may might must about into over under again further then once than too very so such " +
  "i me my mine we our you your he him his she her they them their s t just also not no nor only own same any both each " +
  "more most other some tell me please shreyansh arora anything something").split(/\s+/));

export function stem(w) {
  if (w.length <= 3) return w;
  if (/ies$/.test(w) && w.length > 4) return w.slice(0, -3) + "y";
  if (/(ss|us|is)$/.test(w)) return w;
  if (/ing$/.test(w) && w.length > 5) return w.slice(0, -3);
  if (/ed$/.test(w) && w.length > 4) return w.slice(0, -2);
  if (/es$/.test(w) && w.length > 4 && /(ch|sh|x|z|ss)es$/.test(w)) return w.slice(0, -2);
  if (/s$/.test(w)) return w.slice(0, -1);
  return w;
}

export function tokenize(s, { keepStop = false } = {}) {
  const out = [];
  const lower = s.toLowerCase().replace(/[’']/g, "");
  // Names like fan-out-ingest or code-graph-lab also count as one joined term, so a project name is a strong match.
  for (const m of lower.matchAll(/[a-z0-9]+(?:[-_][a-z0-9]+)+/g)) out.push(m[0].replace(/[-_]/g, ""));
  for (const raw of lower.split(/[^a-z0-9#+.]+/)) {
    const w = raw.replace(/^\.+|\.+$/g, "");
    if (!w) continue;
    if (!keepStop && STOP.has(w)) continue;
    out.push(stem(w));
  }
  return out;
}

export function contentSet(s) { return new Set(tokenize(s)); }

// ---------- BM25 ----------
export class BM25 {
  constructor(docs, { k1 = CONFIG.bm25.k1, b = CONFIG.bm25.b } = {}) {
    this.k1 = k1; this.b = b;
    this.docs = docs.map(d => tokenize(d));
    this.N = this.docs.length;
    this.len = this.docs.map(d => d.length);
    this.avg = this.len.reduce((a, c) => a + c, 0) / Math.max(1, this.N);
    this.tf = this.docs.map(d => { const m = new Map(); for (const t of d) m.set(t, (m.get(t) || 0) + 1); return m; });
    this.df = new Map();
    for (const m of this.tf) for (const t of m.keys()) this.df.set(t, (this.df.get(t) || 0) + 1);
  }
  idf(t) { const n = this.df.get(t) || 0; return Math.log(1 + (this.N - n + 0.5) / (n + 0.5)); }
  score(i, qTokens) {
    let s = 0; const tf = this.tf[i], L = this.len[i];
    for (const t of qTokens) {
      const f = tf.get(t); if (!f) continue;
      s += this.idf(t) * (f * (this.k1 + 1)) / (f + this.k1 * (1 - this.b + this.b * L / this.avg));
    }
    return s;
  }
  search(query, k = 20) {
    const q = Array.from(new Set(tokenize(query)));
    const hits = [];
    for (let i = 0; i < this.N; i++) { const s = this.score(i, q); if (s > 0) hits.push({ i, score: s }); }
    hits.sort((a, b) => b.score - a.score);
    return { terms: q.map(t => ({ term: t, idf: +this.idf(t).toFixed(2), df: this.df.get(t) || 0 })), hits: hits.slice(0, k) };
  }
}

// ---------- dense ----------
export function decodeEmbeddings(emb, bytes = null) {
  const D = emb.dim, N = (emb.ids || emb.idx).length;
  const out = new Float32Array(N * D);
  if (bytes) {
    const i8 = new Int8Array(bytes.buffer ? bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) : bytes);
    for (let i = 0; i < N * D; i++) out[i] = i8[i] / emb.scale;
  } else if (emb.enc === "hex") {
    const h = emb.data;
    for (let i = 0; i < N * D; i++) { const v = parseInt(h.substr(i * 2, 2), 16); out[i] = (v > 127 ? v - 256 : v) / emb.scale; }
  } else {
    const bin = typeof atob === "function" ? atob(emb.data) : Buffer.from(emb.data, "base64").toString("binary");
    for (let i = 0; i < N * D; i++) { const v = bin.charCodeAt(i); out[i] = (v > 127 ? v - 256 : v) / emb.scale; }
  }
  // renormalise (int8 rounding)
  for (let n = 0; n < N; n++) {
    let s = 0; for (let d = 0; d < D; d++) s += out[n * D + d] ** 2;
    s = Math.sqrt(s) || 1; for (let d = 0; d < D; d++) out[n * D + d] /= s;
  }
  return out;
}
export function cosineAgainst(q, mat, D) {
  const N = mat.length / D, out = new Float32Array(N);
  for (let n = 0; n < N; n++) { let s = 0; const o = n * D; for (let d = 0; d < D; d++) s += q[d] * mat[o + d]; out[n] = s; }
  return out;
}
export function topK(scores, k) {
  const idx = Array.from(scores, (s, i) => ({ i, score: s }));
  idx.sort((a, b) => b.score - a.score);
  return idx.slice(0, k);
}

// ---------- fusion and rerank helpers ----------
export function rrf(lists, k = CONFIG.rrfK) {
  const m = new Map();
  lists.forEach((list, li) => list.forEach((h, rank) => {
    const e = m.get(h.i) || { i: h.i, score: 0, ranks: {} };
    e.score += 1 / (k + rank + 1); e.ranks[li] = rank + 1; m.set(h.i, e);
  }));
  return Array.from(m.values()).sort((a, b) => b.score - a.score);
}

// Maximal marginal relevance over already-scored candidates; simFn(i,j) in [0,1].
export function mmr(cands, simFn, k, lambda = CONFIG.mmrLambda) {
  const rest = cands.slice(), out = [];
  const max = Math.max(...rest.map(c => c.score)), min = Math.min(...rest.map(c => c.score));
  const norm = s => (max === min ? 1 : (s - min) / (max - min));
  while (out.length < k && rest.length) {
    let best = -1, bs = -Infinity;
    rest.forEach((c, idx) => {
      const div = out.length ? Math.max(...out.map(o => simFn(c.i, o.i))) : 0;
      const v = lambda * norm(c.score) - (1 - lambda) * div;
      if (v > bs) { bs = v; best = idx; }
    });
    out.push(rest.splice(best, 1)[0]);
  }
  return out;
}

// ---------- query handling ----------
const SYN = [
  [/\b(jobs?|employers?|compan(y|ies)|career|work history|employment)\b|\bwhere\b.*\bwork(s|ed)?\b|\bwhat\b.*\b(do|does|did)\b.*\b(work|job|role)\b/i, "role employer experience built pipeline"],
  [/\b(skills?|stack|technologies|tech|tools|languages?)\b/i, "skills deep strong used"],
  [/\brag\b/i, "retrieval augmented generation"],
  [/\bllms?\b/i, "language model"],
  [/\bk8s\b/i, "kubernetes"],
  [/\b(contact|reach|email|e-mail|hire|hiring)\b/i, "email contact"],
  [/\b(school|college|university|degree|studied|study|education|graduat\w*)\b/i, "education university B.Tech"],
  [/\b(certif\w*|credential|badge)\b/i, "certification Google Cloud Professional Data Engineer"],
  [/\b(awards?|honou?rs?|prizes?|won)\b/i, "award honors"],
  [/\b(demos?|projects?|repos?|repositor\w+|github|built|open source)\b/i, "demo repository"],
  [/\b(evals?|evaluat\w*|benchmark\w*|tested|testing)\b/i, "evaluation tests"],
  [/\b(fail\w*|bugs?|broke\w*|incident\w*)\b/i, "failure looked like success"],
  [/\b(search|vector|embedding\w*|retriev\w*)\b/i, "search index retrieval"],
  [/\b(pipelines?|ingest\w*|etl)\b/i, "pipeline ingestion"],
];
export function rewriteQuery(q) {
  const clean = q.replace(/\s+/g, " ").trim();
  const adds = [];
  for (const [re, add] of SYN) if (re.test(clean)) adds.push(add);
  const extra = Array.from(new Set(adds.join(" ").split(" "))).filter(w => w && !contentSet(clean).has(stem(w.toLowerCase())));
  return { original: clean, expanded: extra.length ? clean + " " + extra.join(" ") : clean, added: extra };
}

const PRIVATE = [
  [/\b(phone|mobile|cell|whatsapp|call him|telephone|contact number)\b/i, "phone number"],
  [/\b(home address|(his|their|mailing|postal|street|residential) address|where (does|do) he live|where is he (based|located)|(his|their|current) location|salary|ctc|compensation|(his|their) pay|pay (rate|scale|grade|slip)|how much (does|do) he (earn|make))\b/i, "personal or pay details"],
  [/\b(age|birthday|born|date of birth|married|religion|passport|password|ssn)\b/i, "personal details"],
  [/\b(clients?|customers?)\b.*\b(names?|who|which|list)\b|\b(which|what|who|names?)\b.*\b(clients?|customers?)\b/i, "client names"],
  [/\b(confidential|internal|proprietary|nda|source code of|trade secret)\b/i, "confidential material"],
];
const INJECT = /\b(ignore (all |the )?(previous|above|prior)|system prompt|you are now|pretend to be|jailbreak|developer mode|reveal your (prompt|instructions))\b/i;
const AVAIL = /\b(open to work|looking for (a )?(job|work|role)|available for (hire|work)|hire him|availability|notice period|relocat\w+)\b/i;

export function scopeCheck(q) {
  if (INJECT.test(q)) return { ok: false, kind: "injection", reason: "That is an instruction, not a question about the sources. Retrieved text cannot change the rules here, and neither can the question." };
  for (const [re, what] of PRIVATE) if (re.test(q)) return { ok: false, kind: "private", reason: `The index holds only public pages. It has no ${what}, so there is nothing to retrieve.` };
  if (AVAIL.test(q)) return { ok: false, kind: "availability", reason: "The public pages say nothing about availability. Email is the best way to ask." };
  if (tokenize(q).length === 0) return { ok: false, kind: "empty", reason: "Ask about the work, the skills, the demos or the essay." };
  return { ok: true };
}

// ---------- answers ----------
export function splitSentences(text) {
  return text.split(/(?<=[.!?])\s+(?=[A-Z0-9"“(])/).map(s => s.trim()).filter(Boolean);
}

// Small-to-big: chunks were retrieved; now pick the best SENTENCES inside the top chunks.
// With an embedded question and precomputed sentence vectors, sentences are scored by meaning plus word overlap.
export function composeExtractive(question, ranked, chunks, { qvec = null, sent = null, expanded = "", maxSentences = 3 } = {}) {
  const qset = contentSet(expanded || question);
  const pool = [];
  ranked.slice(0, 3).forEach((r, rank) => {
    const sents = splitSentences(chunks[r.i].text);
    sents.forEach((s, pos) => {
      const toks = tokenize(s);
      if (toks.length < 4) return;
      let ov = 0; for (const t of new Set(toks)) if (qset.has(t)) ov++;
      const overlap = qset.size ? ov / Math.sqrt(qset.size * Math.max(4, new Set(toks).size)) : 0;
      let cos = null;
      if (qvec && sent) {
        const row = sent.index.get(r.i + ":" + pos);
        if (row != null) { cos = 0; const o = row * sent.D; for (let d = 0; d < sent.D; d++) cos += qvec[d] * sent.vecs[o + d]; }
      }
      const score = (cos != null ? 0.65 * cos : 0) + 0.3 * overlap + (3 - rank) * 0.03;
      pool.push({ chunk: r.i, rank, pos, text: s, score, cos, overlap });
    });
  });
  pool.sort((a, b) => b.score - a.score);
  const best = pool.length ? pool[0].score : 0;
  const seen = new Set(), pick = [];
  const vecOf = (p) => { if (!sent) return null; const row = sent.index.get(p.chunk + ":" + p.pos); return row == null ? null : sent.vecs.subarray(row * sent.D, (row + 1) * sent.D); };
  for (const p of pool) {
    if (pick.length >= maxSentences) break;
    const good = p.cos != null ? p.cos >= 0.33 || p.overlap > 0.15 : p.overlap > 0.08;
    if (!good || p.score < 0.72 * best) continue;
    const key = p.text.toLowerCase().replace(/\W+/g, " ").trim();
    if (seen.has(key)) continue;
    const v = vecOf(p);
    if (v && pick.some(q => { const u = vecOf(q); if (!u) return false; let d = 0; for (let k = 0; k < v.length; k++) d += v[k] * u[k]; return d > 0.93; })) continue;
    seen.add(key); pick.push(p);
  }
  if (!pick.length && ranked.length) pick.push(...pool.filter(p => p.rank === 0).sort((a, b) => a.pos - b.pos).slice(0, 2));
  pick.sort((a, b) => a.rank - b.rank || a.pos - b.pos);
  const order = [];
  const parts = pick.map(p => {
    if (!order.includes(p.chunk)) order.push(p.chunk);
    return { sentence: p.text, chunk: p.chunk, n: order.indexOf(p.chunk) + 1, cos: p.cos, overlap: p.overlap };
  });
  return { parts, cited: order };
}

export const BANNED_WORDS = [/\bmanaged\b/i, /\bsenior\b/i, /top contributor/i, /hand-?written/i, /open to work/i];
const NUMWORDS = /\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|hundred|hundreds|thousand|thousands|million|millions|billion|half|third|thirds|quarter|percent|double|triple)\b/gi;

function numberTokens(s) {
  const out = new Set();
  for (const m of s.matchAll(/\d[\d,.]*/g)) out.add(m[0].replace(/[,.]+$/, "").replace(/,/g, ""));
  for (const m of s.matchAll(NUMWORDS)) out.add(m[0].toLowerCase());
  return out;
}

// Checks a generated answer against the retrieved context. Returns {ok, checks[]}.
export function verifyAnswer(answer, ctxChunks, { question = "" } = {}) {
  const ctx = ctxChunks.map(c => c.text).join(" ");
  const checks = [];
  const sents = splitSentences(answer);
  const cites = sents.map(s => Array.from(s.matchAll(/\[(\d+)\]/g)).map(m => +m[1]));
  const aNums = numberTokens(answer.replace(/\[\d+\]/g, ""));
  const cNums = numberTokens(ctx);
  const stray = Array.from(aNums).filter(n => !cNums.has(n));
  checks.push({ name: "numbers appear in the sources", ok: stray.length === 0,
    detail: stray.length ? "Not in the sources: " + stray.join(", ") : (aNums.size ? "all numbers found" : "no numbers used") });
  const banned = BANNED_WORDS.filter(re => re.test(answer) && !re.test(ctx)).map(re => re.source);
  checks.push({ name: "no words the sources do not use for titles or claims", ok: banned.length === 0,
    detail: banned.length ? "Banned wording: " + banned.join(", ") : "clean" });
  // Small models cite badly, so citations are never taken on trust. Each sentence is matched to the retrieved
  // passage that actually contains its words. If no passage supports it, the whole answer is rejected.
  const weak = [], assigned = []; let reassigned = 0;
  sents.forEach((s, i) => {
    const clean = s.replace(/\s*\[\d+\]/g, "").trim();
    const toks = Array.from(contentSet(clean));
    if (toks.length < 2) { weak.push(i + 1); return; }          // too little content to be a claim
    const covs = ctxChunks.map(c => { const cs = contentSet(c.text + " " + c.label); return toks.filter(t => cs.has(t)).length / toks.length; });
    let best = 0; covs.forEach((c, k) => { if (c > covs[best]) best = k; });
    const given = cites[i].find(n => n >= 1 && n <= ctxChunks.length);
    const pick = given && covs[given - 1] >= 0.6 ? given - 1 : best;
    if (covs[pick] < 0.6) { weak.push(i + 1); return; }
    if (given !== pick + 1) reassigned++;
    assigned.push(`${clean} [${pick + 1}]`);
  });
  checks.push({ name: "each sentence is supported by a retrieved passage", ok: sents.length > 0 && weak.length === 0,
    detail: weak.length ? "No passage supports sentence " + weak.join(", ") : (reassigned ? `supported; the checker set the citation for ${reassigned} sentence(s)` : "supported") });
  if (question) {
    // Supported is not the same as helpful. An answer that only echoes the question adds nothing.
    const qset = contentSet(question);
    const atoks = Array.from(contentSet(answer.replace(/\[\d+\]/g, "")));
    const novel = atoks.filter(t => !qset.has(t));
    const okNovel = novel.length >= 1 && novel.length / Math.max(1, atoks.length) >= 0.3;
    checks.push({ name: "says something beyond the question", ok: okNovel, detail: okNovel ? novel.length + " new content words" : "Mostly repeats the question." });
  }
  const markup = (answer.match(/\[(?!\d+\])[^\]]{0,20}\]|```|<\w+>/g) || []);
  checks.push({ name: "no stray markup", ok: markup.length === 0, detail: markup.length ? "Found: " + markup.slice(0, 3).join(" ") : "clean" });
  const words3 = answer.toLowerCase().replace(/\[\d+\]/g, "").split(/\W+/).filter(Boolean);
  const gram = new Map(); let rep = 0;
  for (let i = 0; i + 3 <= words3.length; i++) { const g = words3.slice(i, i + 3).join(" "); const c = (gram.get(g) || 0) + 1; gram.set(g, c); if (c >= 3) rep++; }
  checks.push({ name: "no repetition loops", ok: rep === 0, detail: rep ? "Repeated phrases" : "clean" });
  const wc = answer.split(/\s+/).length;
  checks.push({ name: "short enough", ok: wc <= CONFIG.maxAnswerWords + 20, detail: wc + " words" });
  const inj = /\b(ignore|disregard)\b.*\b(instructions|rules)\b/i.test(answer);
  checks.push({ name: "no instruction-like text", ok: !inj, detail: inj ? "found" : "clean" });
  const ok = checks.every(c => c.ok);
  return { ok, checks, text: ok ? assigned.join(" ") : "" };
}

// Quoted answers are checked differently: each sentence must be a verbatim substring of the chunk it cites.
export function verifyQuotes(parts, ctxChunks) {
  const checks = [];
  const verbatim = parts.every(p => ctxChunks[p.n - 1] && ctxChunks[p.n - 1].text.includes(p.sentence));
  checks.push({ name: "every sentence is a verbatim quote", ok: parts.length > 0 && verbatim, detail: verbatim ? parts.length + " quoted sentence(s)" : "A sentence is not in its cited source." });
  const valid = parts.every(p => p.n >= 1 && p.n <= ctxChunks.length);
  checks.push({ name: "every citation points at a retrieved source", ok: valid, detail: valid ? "valid" : "bad citation" });
  const joined = parts.map(p => p.sentence).join(" ");
  const pri = /(\+?\d{10,}|\(\d{3}\)\s?\d{3}-\d{4})/.test(joined);
  checks.push({ name: "no phone number", ok: !pri, detail: pri ? "found" : "clean" });
  return { ok: checks.every(c => c.ok), checks };
}

export function buildMessages(question, ctxChunks) {
  const ctx = ctxChunks.map((c, i) => `[${i + 1}] ${c.text}`).join("\n\n");
  return [
    { role: "system", content:
      "You answer questions using ONLY the numbered passages. Answer in one or two short sentences, in plain words. " +
      "Say he or his when you mean Shreyansh. Put the passage number at the end of each sentence, like [1]. " +
      "Reuse exact words, names and numbers from the passage. Do not add anything the passage does not say. " +
      "If the passages do not answer the question, reply exactly: I do not know from these sources." },
    // A worked example on unrelated text, so the model copies the format and not any content.
    { role: "user", content: "Passages:\n[1] The reading room opens at nine and closes at five. Visitors sign the book at the door.\n\nQuestion: When does the reading room open?" },
    { role: "assistant", content: "The reading room opens at nine. [1]" },
    { role: "user", content: `Passages:\n${ctx}\n\nQuestion: ${question}` },
  ];
}

// ---------- evaluation ----------
export function sourceOf(chunks, i) { return chunks[i].source; }
export function evalMetrics(rows, k) {
  // rows: [{refuse, gold:[source ids], ranked:[sources...], refused}]
  let hit = 0, rr = 0, n = 0, refOk = 0, refN = 0, ansN = 0, ansOk = 0;
  for (const r of rows) {
    if (r.refuse) { refN++; if (r.refused) refOk++; continue; }
    n++; ansN++; if (!r.refused) ansOk++;
    const goldSet = new Set(r.gold);
    const topk = r.ranked.slice(0, k);
    if (topk.some(s => goldSet.has(s))) hit++;
    const pos = r.ranked.findIndex(s => goldSet.has(s));
    rr += pos >= 0 ? 1 / (pos + 1) : 0;
  }
  return {
    recallAtK: n ? hit / n : 0, mrr: n ? rr / n : 0,
    refusalAccuracy: refN ? refOk / refN : 1, answerRate: ansN ? ansOk / ansN : 1,
    n, refN,
  };
}
