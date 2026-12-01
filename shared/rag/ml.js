// Main-thread manager for the ML worker. Pages call enable("embed" | "rerank" | "llm").
// Nothing is downloaded until a page asks for it. Each tier is loaded and attached to the engine separately.
export const LLM_INFO = { id: "Qwen2.5-0.5B-Instruct", approxMB: 480, needs: "WebGPU", host: "huggingface.co" };

export function capabilities() {
  const nav = typeof navigator !== "undefined" ? navigator : {};
  return {
    webgpu: !!nav.gpu,
    worker: typeof Worker !== "undefined",
    memoryGB: nav.deviceMemory || null,
    saveData: !!(nav.connection && nav.connection.saveData),
    reducedMotion: typeof matchMedia !== "undefined" && matchMedia("(prefers-reduced-motion: reduce)").matches,
  };
}

export class Ml {
  constructor({ base = "../shared", onProgress = () => {}, onState = () => {} } = {}) {
    this.base = base; this.onProgress = onProgress; this.onState = onState;
    this.state = { embed: "idle", rerank: "idle", llm: "idle" };
    this.pending = new Map(); this.tokenCbs = new Map(); this.n = 0; this.worker = null;
    this.errors = {};
  }
  _start() {
    if (this.worker) return;
    this.worker = new Worker(new URL("./ml.worker.js", import.meta.url), { type: "module" });
    this.worker.onmessage = (ev) => {
      const m = ev.data;
      if (m.type === "progress") return this.onProgress(m.what, m.p);
      if (m.type === "token") return this.tokenCbs.get(m.id)?.(m.text);
      if (m.type === "ready") return;
      const p = this.pending.get(m.id); if (!p) return;
      this.pending.delete(m.id); this.tokenCbs.delete(m.id);
      m.ok ? p.resolve(m.result) : p.reject(new Error(m.error));
    };
    this.worker.onerror = (e) => { for (const p of this.pending.values()) p.reject(new Error(e.message || "worker error")); this.pending.clear(); };
  }
  _call(op, args, onToken) {
    this._start();
    const id = ++this.n;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      if (onToken) this.tokenCbs.set(id, onToken);
      this.worker.postMessage({ id, op, args });
    });
  }
  _set(what, s) { this.state[what] = s; this.onState(what, s, this.errors[what]); }

  // Load a tier and attach its backend function to the engine. Returns true on success.
  async enable(what, rag) {
    if (this.state[what] === "ready") return true;
    if (this.state[what] === "loading") return this.loading?.[what];
    this._set(what, "loading");
    this.loading = this.loading || {};
    this.loading[what] = (async () => {
      try {
        await this._call("load", { what });
        if (what === "embed") rag.setBackends({ embed: (text) => this._call("embed", { text }) });
        if (what === "rerank") rag.setBackends({ rerank: (q, texts) => this._call("rerank", { q, texts }) });
        if (what === "llm") rag.setBackends({ generate: ({ messages, onToken }) => this._call("generate", { messages }, onToken) });
        this._set(what, "ready"); return true;
      } catch (e) {
        this.errors[what] = String(e.message || e); this._set(what, "failed"); return false;
      }
    })();
    return this.loading[what];
  }
  abort() { if (this.worker) this._call("abort", {}).catch(() => {}); }
}
