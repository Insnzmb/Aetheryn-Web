// LLM adapter: provider-agnostic chat call.
// Supports:
//  - openai_compat: OpenAI-style /v1/chat/completions (used by many hosted APIs)
//  - ollama:        Ollama /api/chat
//
// Design goal: the game logic must NOT depend on provider-specific features like
// "structured outputs". We always treat the model output as TEXT and parse/validate
// locally.

export function normProvider(p) {
  const t = String(p || "").trim().toLowerCase();
  if (!t) return "openai_compat";
  if (t === "openai" || t === "openai-compat" || t === "openai_compatible" || t === "openai_compat") return "openai_compat";
  if (t === "ollama") return "ollama";
  // Aliases commonly used in configs
  if (t === "grok" || t === "xai") return "openai_compat";
  return t;
}

function withTimeout(ms = 20000) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), Math.max(50, Number(ms) || 20000));
  return { ac, done: () => clearTimeout(timer) };
}

// Rolling/idle timeout: resets every time we observe progress.
// This avoids killing long generations when the model is actively streaming.
function withRollingTimeout(idleMs = 30000) {
  const ac = new AbortController();
  let timer = null;
  const arm = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => ac.abort(), Math.max(50, Number(idleMs) || 30000));
  };
  arm();
  return {
    ac,
    tick: arm,
    done: () => { if (timer) clearTimeout(timer); },
  };
}

function stripTrailingSlash(u) {
  return String(u || "").replace(/\/$/, "");
}

export async function llmChat({
  provider,
  baseUrl,
  apiKey,
  model,
  messages,
  temperature,
  maxTokens,
  timeoutMs,
  // Optional provider-specific extras (still safe; logic never depends on them)
  ollama = {},
  openai = {},
} = {}) {
  const p = normProvider(provider);
  const url = stripTrailingSlash(baseUrl);
  const mm = String(model || "").trim();
  const msgs = Array.isArray(messages) ? messages : [];
  const temp = Number.isFinite(Number(temperature)) ? Number(temperature) : undefined;
  const mt = Number.isFinite(Number(maxTokens)) ? Number(maxTokens) : undefined;

  // NOTE:
  // For Ollama we stream responses and use an *idle* timeout rather than a total timeout.
  // Previously we used stream:false, which meant no bytes arrive until the model fully
  // finishes — making slow-but-working models look like a dead hang.
  const idleTimeoutMs = Number(process.env.LLM_IDLE_TIMEOUT_MS || timeoutMs || 120000);
  const { ac, done, tick } = withRollingTimeout(idleTimeoutMs);
  try {
    if (p === "ollama") {
      const keepAlive = String(ollama.keepAlive || "30m");
      const options = (ollama.options && typeof ollama.options === "object") ? ollama.options : {};
      const body = {
        model: mm,
        keep_alive: keepAlive,
        messages: msgs,
        stream: true,
        options: {
          ...(temp !== undefined ? { temperature: temp } : {}),
          ...(mt !== undefined ? { num_predict: mt } : {}),
          ...options,
        }
      };
      let resp;
      try {
        resp = await fetch(`${url}/api/chat`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: ac.signal,
        });
      } catch (e) {
        // Node fetch throws AbortError (or a DOMException-like error) on timeout.
        const name = String(e?.name || "");
        const msg = String(e?.message || e || "");
        const aborted = name === "AbortError" || /aborted/i.test(msg);
        if (aborted) {
          throw new Error(`LLM request timed out after ${Number(timeoutMs) || 0}ms. Increase LLM_TIMEOUT_MS or use a smaller/faster model.`);
        }
        throw e;
      }
      if (!resp.ok) {
        const t = await resp.text().catch(() => "");
        throw new Error(`LLM(ollama) HTTP ${resp.status}: ${t.slice(0, 500)}`);
      }

      // Streamed NDJSON: each line is a JSON object.
      // We reset the idle timer whenever bytes arrive.
      const reader = resp.body?.getReader?.();
      if (!reader) {
        // Fallback: if streaming isn't available, try non-stream JSON.
        const data = await resp.json().catch(() => ({}));
        return String(data?.message?.content ?? "");
      }

      const dec = new TextDecoder();
      let buf = "";
      let out = "";

      while (true) {
        const { value, done: rdDone } = await reader.read();
        if (value) {
          tick();
          buf += dec.decode(value, { stream: true });
          let idx;
          while ((idx = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (!line) continue;
            let obj = null;
            try { obj = JSON.parse(line); } catch { obj = null; }
            if (!obj) continue;
            const chunk = String(obj?.message?.content ?? "");
            if (chunk) out += chunk;
            if (obj?.done === true) {
              return out;
            }
          }
        }
        if (rdDone) break;
      }
      return out;
    }

    // Default: OpenAI-compatible chat completions.
    // We keep this non-streaming for maximum compatibility.
    const headers = {
      "Content-Type": "application/json",
      ...(apiKey ? { "Authorization": `Bearer ${apiKey}` } : {}),
    };
    const body = {
      model: mm,
      messages: msgs,
      ...(temp !== undefined ? { temperature: temp } : {}),
      ...(mt !== undefined ? { max_tokens: mt } : {}),
      ...(openai && typeof openai === "object" ? openai : {}),
    };

    let resp;
    try {
      resp = await fetch(`${url}/v1/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: ac.signal,
      });
    } catch (e) {
      const name = String(e?.name || "");
      const msg = String(e?.message || e || "");
      const aborted = name === "AbortError" || /aborted/i.test(msg);
      if (aborted) {
        throw new Error(`LLM request timed out after ${Number(timeoutMs) || 0}ms. Increase LLM_TIMEOUT_MS or use a smaller/faster model.`);
      }
      throw e;
    }
    if (!resp.ok) {
      const t = await resp.text().catch(() => "");
      throw new Error(`LLM(openai_compat) HTTP ${resp.status}: ${t.slice(0, 500)}`);
    }
    const data = await resp.json().catch(() => ({}));
    return String(data?.choices?.[0]?.message?.content ?? "");
  } finally {
    done();
  }
}
