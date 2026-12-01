// One controller for every page variant. Pages render; this file does the work.
//
//   const a = await createAssistant({ base: "../shared", onTier, onProgress });
//   a.state                  -> { smart: "idle"|"loading"|"ready"|"failed", llm: ... }
//   await a.enable("smart")  -> loads the embedding model + reranker (about 46 MB, same origin)
//   await a.enable("llm")    -> optional small language model (about 480 MB, WebGPU only, from huggingface.co)
//   const r = await a.ask("question", { useLLM, onEvent, onToken })
//   a.projection()           -> chunk map for the vector-space view
//   await a.baseline()       -> build-time evaluation results (instant)
//   await a.runEval({ modes, onProgress }) -> live evaluation in this browser
import { Rag, STAGES } from "./engine.js";
import { Ml, capabilities, LLM_INFO } from "./ml.js";
import { CONFIG } from "./core.js";

export { STAGES, CONFIG };

// The optional language-model tier is OFF in this build. In tests, a 0.5B model wrote fluent answers that passed every
// check and were still wrong: it turned a list of his skills into a list of skills he lacks. The checks prove that words
// are supported, not that the meaning is right. Quoted answers are verbatim, so they cannot flip a claim.
// Set to true only to experiment locally.
export const ENABLE_LLM = false;
export const LLM_DISABLED_REASON =
  "A small language model can write fluent answers, but in testing it sometimes reversed the meaning of a source, " +
  "for example turning a list of his skills into a list of skills he lacks. Those answers still passed the word-level checks. " +
  "So this site shows verbatim quotes, which cannot say something the page does not say.";
const LLM_INFO_OUT = { ...LLM_INFO, enabled: ENABLE_LLM, disabledReason: ENABLE_LLM ? "" : LLM_DISABLED_REASON };

export const SAMPLE_QUESTIONS = [
  "What does he do at work?",
  "How does his pipeline avoid paying for the same embedding twice?",
  "What does fail closed mean?",
  "What is code-graph-lab?",
  "Which skills is he not an expert in?",
  "Which certification does he hold?",
  "How does this assistant avoid making things up?",
  "What is his phone number?",
];

export async function createAssistant({ base = "../shared", onTier = () => {}, onProgress = () => {} } = {}) {
  const rag = await Rag.create({ base });
  const files = {};            // per tier: file -> { loaded, total }
  const last = {};
  const state = { smart: "idle", llm: ENABLE_LLM ? "idle" : "disabled", errors: {} };
  const emitTier = (tier) => onTier(tier, state[tier], state.errors[tier]);

  const ml = new Ml({
    base,
    onProgress: (what, p) => {
      const tier = what === "llm" ? "llm" : "smart";
      const f = (files[tier] ||= {});
      const key = what + ":" + p.file;
      if (p.file && p.total) f[key] = { loaded: p.loaded || 0, total: p.total };
      if (p.status === "done" && p.file && f[key]) f[key].loaded = f[key].total;
      let L = 0, T = 0; for (const v of Object.values(f)) { L += v.loaded; T += v.total; }
      const pct = Math.max(last[tier + ":pct"] || 0, T ? Math.min(100, (100 * L) / T) : 0);
      last[tier + ":pct"] = pct;
      const now = performance.now();
      if (!last[tier] || now - last[tier] > 120 || pct >= 99.9) { last[tier] = now; onProgress({ tier, pct, loadedMB: L / 1e6, totalMB: T / 1e6, file: p.file }); }
    },
  });

  async function enable(tier) {
    if (tier === "llm" && !ENABLE_LLM) { state.errors.llm = LLM_DISABLED_REASON; emitTier("llm"); return false; }
    if (state[tier] === "ready") return true;
    if (state[tier] === "loading") return state._p?.[tier];
    state[tier] = "loading"; emitTier(tier);
    state._p = state._p || {};
    state._p[tier] = (async () => {
      let ok = false;
      if (tier === "smart") ok = (await ml.enable("embed", rag)) && (await ml.enable("rerank", rag));
      else if (tier === "llm") ok = await ml.enable("llm", rag);
      if (!ok) state.errors[tier] = ml.errors.embed || ml.errors.rerank || ml.errors.llm || "failed";
      state[tier] = ok ? "ready" : "failed"; emitTier(tier); return ok;
    })();
    return state._p[tier];
  }

  let baselineCache = null;
  return {
    rag, ml, state, caps: capabilities(), stages: STAGES, config: CONFIG, llmInfo: LLM_INFO_OUT,
    enable,
    ask: (q, opts = {}) => rag.ask(q, { ...opts, useLLM: !!opts.useLLM && state.llm === "ready" }),
    chunks: rag.chunks,
    projection() { return { x: rag.pca.x, y: rag.pca.y, z: rag.pca.z, neighbors: rag.neighbors, chunks: rag.chunks.map(c => ({ id: c.id, label: c.label, kind: c.kind, source: c.source, words: c.words })) }; },
    async baseline() { if (!baselineCache) baselineCache = await (await fetch(`${base}/kb/eval-baseline.json`)).json(); return baselineCache; },
    async evalQuestions() { return (await (await fetch(`${base}/kb/eval.json`)).json()); },
    async runEval({ modes, onProgress: onP = () => {} } = {}) {
      const ev = await this.evalQuestions();
      const m = modes || (state.smart === "ready" ? ["lexical", "dense", "hybrid", "rerank"] : ["lexical"]);
      return rag.evaluate(ev.questions, { modes: m, onProgress: onP });
    },
    stopLLM() { ml.abort(); },
  };
}
