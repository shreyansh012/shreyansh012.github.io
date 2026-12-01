// Module worker. Loads transformers.js from our own vendor folder.
// Embedding and reranker models are served from /shared/models (same origin, no third party).
// The optional language model is fetched once from Hugging Face's CDN and cached by the browser.
import { pipeline, env, AutoTokenizer, AutoModelForSequenceClassification, TextStreamer, InterruptableStoppingCriteria }
  from "../vendor/transformers.min.js";

const BASE = new URL("../", import.meta.url).href;
const LLM_ID = "onnx-community/Qwen2.5-0.5B-Instruct";
const wasmSuffix = ".asyncify";
env.backends.onnx.wasm.wasmPaths = {
  mjs: `${BASE}vendor/ort/ort-wasm-simd-threaded${wasmSuffix}.mjs`,
  wasm: `${BASE}vendor/ort/ort-wasm-simd-threaded${wasmSuffix}.wasm`,
};
env.backends.onnx.wasm.numThreads = 1;      // GitHub Pages cannot send the headers threads need

const models = {};
const stopper = new InterruptableStoppingCriteria();
const post = (m) => self.postMessage(m);

// A full http URL here makes the library skip its local-file check, so use a root-relative path.
const MODEL_PATH = new URL("models/", BASE).pathname;
function local() { env.allowLocalModels = true; env.allowRemoteModels = false; env.localModelPath = MODEL_PATH; }
function remote() { env.allowLocalModels = false; env.allowRemoteModels = true; }
const progress = (what) => (p) => post({ type: "progress", what, p });

async function load(what, opts = {}) {
  if (models[what]) return;
  if (what === "embed") {
    local();
    models.embed = await pipeline("feature-extraction", "Xenova/all-MiniLM-L6-v2", { dtype: "q8", progress_callback: progress(what) });
  } else if (what === "rerank") {
    local();
    const id = "Xenova/ms-marco-MiniLM-L-6-v2";
    models.rerankTok = await AutoTokenizer.from_pretrained(id, { progress_callback: progress(what) });
    models.rerank = await AutoModelForSequenceClassification.from_pretrained(id, { dtype: "q8", progress_callback: progress(what) });
  } else if (what === "llm") {
    remote();
    models.llm = await pipeline("text-generation", LLM_ID, { dtype: opts.dtype || "q4f16", device: "webgpu", progress_callback: progress(what) });
    // Self-test before we trust it: some GPUs give corrupt output with 16-bit maths. A check that has never failed has never been shown to work.
    // The first token can be right while later tokens are wrong, so the test needs several tokens in a row.
    const t = await models.llm([{ role: "user", content: "Count from 1 to 6, separated by spaces. Output only the numbers." }], { max_new_tokens: 24, do_sample: false, return_full_text: false });
    const out = (Array.isArray(t[0].generated_text) ? t[0].generated_text.at(-1).content : t[0].generated_text) || "";
    if (!/(^|\D)1\D{1,3}2\D{1,3}3\D{1,3}4\D{1,3}5/.test(out)) { delete models.llm; throw new Error("self-test failed on this device (got: " + JSON.stringify(out.slice(0, 40)) + ")"); }
  }
}

self.onmessage = async (ev) => {
  const { id, op, args = {} } = ev.data;
  try {
    if (op === "load") { await load(args.what, args); post({ id, ok: true }); }
    else if (op === "embed") {
      const o = await models.embed([args.text], { pooling: "mean", normalize: true });
      post({ id, ok: true, result: Float32Array.from(o.data) });
    } else if (op === "rerank") {
      // One pair at a time: no padding to the longest passage, which is much cheaper on a single WASM thread.
      const logits = [];
      for (const t of args.texts) {
        const inp = models.rerankTok(args.q, { text_pair: t, truncation: true, max_length: 256 });
        const lg = await models.rerank(inp);
        logits.push(lg.logits.data[0]);
      }
      post({ id, ok: true, result: logits });
    } else if (op === "generate") {
      stopper.reset();
      const streamer = new TextStreamer(models.llm.tokenizer, { skip_prompt: true, skip_special_tokens: true, callback_function: (t) => post({ id, type: "token", text: t }) });
      const out = await models.llm(args.messages, { max_new_tokens: args.maxNew || 130, do_sample: false, return_full_text: false, streamer, stopping_criteria: stopper });
      const t = out[0].generated_text;
      post({ id, ok: true, result: Array.isArray(t) ? t.at(-1).content : t });
    } else if (op === "abort") { stopper.interrupt(); post({ id, ok: true }); }
    else if (op === "ping") post({ id, ok: true, result: "pong" });
  } catch (e) {
    post({ id, ok: false, error: String(e && e.message || e) });
  }
};
post({ type: "ready" });
