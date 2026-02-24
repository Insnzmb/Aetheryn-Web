import express from "express";
import http from "http";
import { Server as SocketIOServer } from "socket.io";
import dotenv from "dotenv";
import path from "path";
import fs from "fs";
import os from "os";
import { fileURLToPath } from "url";
import crypto from "crypto";
import { llmChat, normProvider } from "./llm_adapter.js";
import { probeLLM } from "./llm_probe.js";

dotenv.config();

// -------------------- LLM PROBE (fail-fast UX) --------------------
// Used for UI status and to avoid "Waiting for AI..." hangs when Ollama is down/misconfigured.
let LLM_STATUS = { ok: false, provider: "unknown", detail: "Not probed yet", hint: "" };

async function refreshLLMStatus() {
  try {
    const s = await probeLLM(process.env);
    LLM_STATUS = (s && typeof s === "object")
      ? { ...s }
      : { ok: false, provider: "unknown", detail: "Probe returned invalid status", hint: "" };
  } catch (e) {
    LLM_STATUS = { ok: false, provider: "unknown", detail: `Probe crashed: ${String(e?.message || e)}`, hint: "" };
  }
  return LLM_STATUS;
}
// -------------------- END LLM PROBE --------------------


const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// -------------------- LOCAL SCOPE LOCKDOWN (optional) --------------------
// Purpose: keep the model focused on AETHERYN only. Everything else is refused locally.
// Toggle in server/.env: SCOPE_LOCKDOWN=on|off  (default: on)
const SCOPE_LOCKDOWN = String(process.env.SCOPE_LOCKDOWN || "on").toLowerCase() !== "off";
const SCOPE_STRICTNESS = Number(process.env.SCOPE_STRICTNESS || 2); // 0=off, 1=soft, 2=strict
const META_PREFIX = String(process.env.META_PREFIX || "/");

const SCOPE_KEYWORDS_PATH = path.resolve(__dirname, "scope_blacklist_keywords.json");
let SCOPE_KEYWORDS = null;
try {
  if (fs.existsSync(SCOPE_KEYWORDS_PATH)) {
    SCOPE_KEYWORDS = JSON.parse(fs.readFileSync(SCOPE_KEYWORDS_PATH, "utf8"));
  }
} catch {
  SCOPE_KEYWORDS = null;
}

function normText(s) {
  return String(s || "").toLowerCase();
}

function keywordHit(text, words) {
  const t = normText(text);
  for (const w of (words || [])) {
    const k = normText(w).trim();
    if (!k) continue;
    // basic containment; keep it cheap and predictable
    if (t.includes(k)) return k;
  }
  return "";
}

function detectOutOfScope(text) {
  if (!SCOPE_LOCKDOWN || SCOPE_STRICTNESS <= 0) return { blocked: false };

  const t = String(text || "").trim();
  if (!t) return { blocked: false };

  // Meta commands bypass scope checks (they are handled locally)
  if (t.startsWith(META_PREFIX)) return { blocked: false };

  // Strict mode: block common "pull-out" topics using keyword buckets
  const cats = (SCOPE_KEYWORDS && SCOPE_KEYWORDS.categories) ? SCOPE_KEYWORDS.categories : {};
  const buckets = ["politics", "finance", "medical", "legal", "porn_realworld", "sports", "shopping", "travel"];

  for (const b of buckets) {
    const hit = keywordHit(t, cats[b]);
    if (hit) return { blocked: true, bucket: b, hit };
  }

  // Tech bucket is handled more carefully:
  // - Soft mode: allow (player might be describing an in-world device)
  // - Strict mode: block unless user uses a meta command
  const techHit = keywordHit(t, cats.tech);
  if (techHit && SCOPE_STRICTNESS >= 2) return { blocked: true, bucket: "tech", hit: techHit };

  // High-signal external links: usually out of scope
  if (SCOPE_STRICTNESS >= 2 && /(https?:\/\/|www\.)/i.test(t)) {
    return { blocked: true, bucket: "links", hit: "url" };
  }

  return { blocked: false };
}

function emitLockdownNarration(roomId, reason = "") {
  const st = getRoomState(roomId);
  const why = reason ? ` (${reason})` : "";
  const choices = [
    "Return to the scene (continue play)",
    "Ask about AETHERYN rules/canon (in-world or via /canon <query>)",
    `${META_PREFIX}help (local runtime help)`,
    "Freeform: (an in-world action)"
  ];
  const text =
`AETHERYN LOCKDOWN${why}: This runtime will not answer that topic.\n\nCHOICES:\n- ${choices.join("\n- ")}`;
  io.to(roomId).emit("narration", {
    from: "LOCK",
    text,
    canon_tokens: st.canon.tokens,
    beat_summary: "Out-of-scope request blocked by local lockdown.",
    choices,
    book_meta: st.book?.meta || null
  });
}

function handleMetaCommand(roomId, socket, rawText) {
  const t = String(rawText || "").trim();
  if (!t.startsWith(META_PREFIX)) return false;

  const st = getRoomState(roomId);
  const cmdLine = t.slice(META_PREFIX.length).trim();
  const [cmdRaw, ...rest] = cmdLine.split(/\s+/);
  const cmd = String(cmdRaw || "").toLowerCase();
  const arg = rest.join(" ").trim();

  let outText = "";
  let choices = [
    "Return to the scene (continue play)",
    "Freeform: (in-world action)"
  ];

  if (cmd === "help") {
    outText =
`LOCAL HELP (AETHERYN)\n\nCommands:\n- ${META_PREFIX}help\n- ${META_PREFIX}scope\n- ${META_PREFIX}tokens\n- ${META_PREFIX}canon <query>\n\nLockdown:\n- This runtime only talks AETHERYN. If you need general chat, disable SCOPE_LOCKDOWN in server/.env and restart.`;
  } else if (cmd === "scope") {
    outText =
`SCOPE LOCKDOWN is ${SCOPE_LOCKDOWN ? "ON" : "OFF"} (strictness=${SCOPE_STRICTNESS}).\n\nFull out-of-scope list:\n- server/AETHERYN_SCOPE_DONT_TALK_ABOUT.txt\n\nEdit server/.env to change:\n- SCOPE_LOCKDOWN=on|off\n- SCOPE_STRICTNESS=0|1|2`;
  } else if (cmd === "tokens") {
    outText = `CURRENT_CANON_TOKENS:\n${st.canon.tokens.join("\n")}`;
  } else if (cmd === "canon") {
    const q = arg || "(empty)";
    const chunks = retrieveCanonChunks(q);
    if (!chunks.length) {
      outText = `CANON QUERY: "${q}"\nNo chunks matched. Try different keywords.`;
    } else {
      const preview = chunks.map(c => `\n[CANON_CHUNK ${c.id}]\n${c.text}`).join("\n");
      outText = `CANON QUERY: "${q}"\nTop ${chunks.length} chunks:${preview}`;
    }
  } else if (cmd === "save") {
    try {
      saveRoomStateFile(roomId);
      if (st.book && Array.isArray(st.book.entries)) {
        saveBook(roomId, st.book.entries, st.book.meta || null);
      }
    } catch {}
    const p = statePaths(roomId);
    const rp = (p.json && fs.existsSync(p.json)) ? p.json : (p.fallbackJson || "");
    outText = `Saved.\n\nRoom state: ${rp}\nBook: ${bookPaths(roomId).json}`;
  } else if (cmd === "saves") {
    let rows = [];
    try {
      const idx = (SAVE_INDEX && typeof SAVE_INDEX === "object") ? SAVE_INDEX : loadSaveIndex();
      const keys = Object.keys(idx || {}).slice(0, 30);
      rows = keys.map(k => {
        const ent = idx[k] || {};
        const ch = ent.character ? ` (${ent.character})` : '';
        return `- ${k}${ch}`;
      });
    } catch {}
    outText = rows.length ? `Available saves (characters):
${rows.join('\n')}` : `No saves found in ${CHAR_SAVES_ROOT}`;
  } else {
    outText = `Unknown command: ${META_PREFIX}${cmd}\nUse ${META_PREFIX}help for commands.`;
  }

  const text = `${outText}\n\nCHOICES:\n- ${choices.join("\n- ")}`;
  io.to(roomId).emit("narration", {
    from: "SYSTEM",
    text,
    canon_tokens: st.canon.tokens,
    beat_summary: "Local meta command executed.",
    choices,
    book_meta: st.book?.meta || null
  });
  return true;
}
// -------------------- END LOCAL SCOPE LOCKDOWN --------------------


const app = express();
app.use(express.json());

const server = http.createServer(app);
// Multiplayer can feel "slow" if the server is busy serializing large state blobs.
// Keep transport overhead low: enable compression and keep pings sensible.
const io = new SocketIOServer(server, {
  cors: { origin: "*" },
  perMessageDeflate: {
    threshold: Number(process.env.SOCKET_COMPRESS_THRESHOLD || 1024),
  },
  pingInterval: Number(process.env.SOCKET_PING_INTERVAL_MS || 25000),
  pingTimeout: Number(process.env.SOCKET_PING_TIMEOUT_MS || 20000),
});

const PORT = process.env.PORT || 8080;

// Probe on boot + every 30s (keeps UI honest even if Ollama starts after the server).
refreshLLMStatus().then(() => { try { io.emit("llm:status", LLM_STATUS); } catch {} });
setInterval(async () => {
  try {
    await refreshLLMStatus();
    try { io.emit("llm:status", LLM_STATUS); } catch {}
  } catch {}
}, 30000).unref();


function getLanIps(){
  try {
    const nets = os.networkInterfaces();
    const ips = [];
    for (const name of Object.keys(nets || {})) {
      for (const ni of (nets[name] || [])) {
        if (!ni) continue;
        if (ni.family !== 'IPv4') continue;
        if (ni.internal) continue;
        const addr = String(ni.address || '').trim();
        if (addr && !ips.includes(addr)) ips.push(addr);
      }
    }
    return ips;
  } catch {
    return [];
  }
}

app.get('/api/net/info', (_req, res) => {
  res.json({ ok: true, port: Number(PORT) || 8080, ips: getLanIps() });
});

// -------------------- AI busy/idle signal (UI) --------------------
// Emitted to the whole room whenever an interactive model call starts/ends.
function emitAiWait(roomId, on, phase = "", detail = "") {
  try {
    io.to(roomId).emit("ai_wait", {
      on: !!on,
      phase: String(phase || ""),
      detail: String(detail || ""),
      ts: Date.now(),
    });
  } catch {}


// Optional: explicit AI error event (UI can unstick even if it missed ai_wait=false).
function emitAiError(roomId, err, hint = "") {
  try {
    const message = String(err?.message || err || "Unknown error");
    io.to(roomId).emit("ai:error", {
      provider: String(normProvider(getProviderForRole("narrator")) || "unknown"),
      message,
      hint: String(hint || ""),
      ts: Date.now(),
    });
  } catch {}
}

}

// -------------------- LLM STATUS + AUTO MODEL RESOLUTION --------------------
// Goal: keep the UI simple (no model picker), while still being robust.
// - If OLLAMA_MODEL is set and installed, we use it.
// - If it's missing (or set to "auto"), we pick a sensible installed model.
// - If the configured model is not installed, we fall back to the best installed model.
// This avoids the "it doesn't work unless I edit .env" problem.

const OLLAMA_TAGS_CACHE_MS = Number(process.env.OLLAMA_TAGS_CACHE_MS || 30000);
let OLLAMA_TAGS_CACHE = { at: 0, reachable: null, models: [], lastError: "" };

function getOllamaUrl() {
  return String(process.env.OLLAMA_URL || "http://127.0.0.1:11434").replace(/\/$/, "");
}

// -------------------- LLM PROVIDER (agnostic) --------------------
// Core rule: gameplay logic MUST NOT depend on provider-specific features.
// We treat model output as text and validate/parse locally.
//
// Providers supported by default:
//  - ollama        (local)
//  - openai_compat (OpenAI-style /v1/chat/completions; many APIs support this)
//
// Back-compat:
//  - NARRATOR_PROVIDER=grok still works (mapped to openai_compat using XAI_* env vars)

function getEnvAny(keys, fallback = "") {
  for (const k of (keys || [])) {
    const v = String(process.env[k] || "").trim();
    if (v) return v;
  }
  return String(fallback || "");
}

function getProviderForRole(role) {
  const r = String(role || "").trim().toUpperCase();
  const p = getEnvAny([
    `LLM_PROVIDER_${r}`,
    "LLM_PROVIDER",
    // legacy narrator selector
    ...(role === "narrator" ? ["NARRATOR_PROVIDER"] : []),
  ], "");

  const n = normProvider(p || "");
  // Default behavior: if nothing is set, keep local-first (Ollama) working.
  // But nothing *depends* on Ollama-only features.
  if (!p) return "ollama";
  return n;
}

function getBaseUrlForRole(role, provider) {
  const p = normProvider(provider);
  const r = String(role || "").trim().toUpperCase();
  const legacyGrok = (role === "narrator" && (String(process.env.NARRATOR_PROVIDER || "").toLowerCase() === "grok"));
  const hasNewNarratorOverride = !!String(process.env.LLM_PROVIDER_NARRATOR || process.env.LLM_BASE_URL_NARRATOR || process.env.LLM_MODEL_NARRATOR || "").trim();
  if (legacyGrok && !hasNewNarratorOverride) {
    return getEnvAny(["XAI_BASE_URL"], "https://api.x.ai");
  }
  if (p === "ollama") return getEnvAny([`LLM_BASE_URL_${r}`, "LLM_BASE_URL", "OLLAMA_URL"], "http://127.0.0.1:11434");
  return getEnvAny([`LLM_BASE_URL_${r}`, "LLM_BASE_URL", "OPENAI_BASE_URL", "XAI_BASE_URL"], "");
}

function getApiKeyForRole(role, provider) {
  const p = normProvider(provider);
  const r = String(role || "").trim().toUpperCase();
  const legacyGrok = (role === "narrator" && (String(process.env.NARRATOR_PROVIDER || "").toLowerCase() === "grok"));
  const hasNewNarratorOverride = !!String(process.env.LLM_PROVIDER_NARRATOR || process.env.LLM_BASE_URL_NARRATOR || process.env.LLM_MODEL_NARRATOR || "").trim();
  if (legacyGrok && !hasNewNarratorOverride) {
    return getEnvAny(["XAI_API_KEY", "GROK_API_KEY"], "");
  }
  if (p === "ollama") return "";

  // If both OpenAI and xAI keys exist, pick the one that matches the selected base URL.
  // This matters because both providers are "openai_compat".
  try {
    if (role === "narrator") {
      const bu = String(getBaseUrlForRole(role, provider) || "").toLowerCase();
      if (bu.includes("api.x.ai")) {
        const k = getEnvAny(["XAI_API_KEY", "GROK_API_KEY"], "");
        if (k) return k;
      }
      if (bu.includes("api.openai.com")) {
        const k = getEnvAny(["OPENAI_API_KEY"], "");
        if (k) return k;
      }
    }
  } catch {}

  return getEnvAny([
    `LLM_API_KEY_${r}`,
    "LLM_API_KEY",
    "OPENAI_API_KEY",
    "XAI_API_KEY",
    "GROK_API_KEY",
  ], "");
}

async function getModelForRole(role, provider) {
  const p = normProvider(provider);
  const r = String(role || "").trim().toUpperCase();

  // Legacy Grok envs.
  const legacyGrok = (role === "narrator" && (String(process.env.NARRATOR_PROVIDER || "").toLowerCase() === "grok"));
  const hasNewNarratorOverride = !!String(process.env.LLM_PROVIDER_NARRATOR || process.env.LLM_BASE_URL_NARRATOR || process.env.LLM_MODEL_NARRATOR || "").trim();
  if (legacyGrok && !hasNewNarratorOverride) {
    return String(process.env.GROK_MODEL || "grok-4-1-fast-reasoning").trim();
  }

  if (p === "ollama") {
    // Preserve existing "auto model resolution" for local use.
    if (role === "book" || role === "summary" || role === "title") return getOllamaModel("book");
    if (role === "narrator") return getOllamaModel("narration");
    return getOllamaModel("rules");
  }

  // OpenAI-compatible: caller sets model explicitly.
  const m = getEnvAny([
    `LLM_MODEL_${r}`,
    `LLM_${r}_MODEL`,
    "LLM_MODEL",
    // legacy
    ...(role === "narrator" ? ["GROK_MODEL"] : []),
  ], "");
  return String(m || "").trim();
}

async function callLLMRole(role, { messages, temperature, maxTokens, timeoutMs, openaiExtra, ollamaOptions, keepAlive } = {}) {
  const provider = getProviderForRole(role);
  const baseUrl = getBaseUrlForRole(role, provider);
  const apiKey = getApiKeyForRole(role, provider);
  const model = await getModelForRole(role, provider);

  if (!baseUrl) throw new Error(`LLM base URL missing for provider=${provider}. Set LLM_BASE_URL (or role-specific).`);
  if (!model) throw new Error(`LLM model missing for provider=${provider}. Set LLM_MODEL (or role-specific).`);
  if (normProvider(provider) === "openai_compat" && !apiKey) {
    // Some self-hosted APIs don't require a key; allow blank if explicitly requested.
    const allowBlank = String(process.env.LLM_ALLOW_BLANK_KEY || "").toLowerCase() === "on";
    if (!allowBlank) throw new Error(`LLM API key missing for openai_compat. Set LLM_API_KEY or enable LLM_ALLOW_BLANK_KEY=on.`);
  }

  

// Fail-fast for local Ollama: give a clear error instead of a long silent wait.
if (normProvider(provider) === "ollama") {
  const url = getOllamaUrl();
  const tags = await fetchOllamaTagsCached();
  if (!tags?.reachable) {
    const extra = tags?.lastError ? ` (${tags.lastError})` : "";
    throw new Error(`Ollama is not reachable at ${url}${extra}. Start Ollama or set OLLAMA_URL.`);
  }
  const installed = Array.isArray(tags?.models) ? tags.models : [];
  if (installed.length) {
    const want = String(model || "").trim().toLowerCase();
    const found = installed.some(n => String(n || "").trim().toLowerCase() === want || String(n || "").trim().toLowerCase().startsWith(want + ":"));
    if (!found && want) {
      throw new Error(`Ollama model "${model}" is not installed. Install it (ollama pull ${model}) or change OLLAMA_MODEL / LLM_MODEL.`);
    }
  }
}

  return llmChat({
    provider,
    baseUrl,
    apiKey,
    model,
    messages,
    temperature,
    maxTokens,
    // Local models (and some hosted endpoints) can take longer than 20s.
    // Prefer a generous default and let users tighten it if they want.
    timeoutMs: timeoutMs || Number(process.env.LLM_TIMEOUT_MS || 120000),
    ollama: {
      keepAlive: keepAlive || String(process.env.OLLAMA_KEEP_ALIVE || "30m"),
      options: (ollamaOptions && typeof ollamaOptions === "object") ? ollamaOptions : {},
    },
    openai: (openaiExtra && typeof openaiExtra === "object") ? openaiExtra : {},
  });
}


function normModelName(s) {
  return String(s || "").trim().toLowerCase();
}

function isAutoModel(s) {
  const t = normModelName(s);
  return !t || t === "auto";
}

async function fetchOllamaTagsCached() {
  const now = Date.now();
  if (OLLAMA_TAGS_CACHE.at && (now - OLLAMA_TAGS_CACHE.at) < OLLAMA_TAGS_CACHE_MS) {
    return OLLAMA_TAGS_CACHE;
  }

  const url = getOllamaUrl();
  const ac = new AbortController();
  // Tags lookup is non-critical and should be tolerant on slower machines.
  const timer = setTimeout(() => ac.abort(), Number(process.env.OLLAMA_TAGS_TIMEOUT_MS || 5000));

  try {
    const resp = await fetch(`${url}/api/tags`, { signal: ac.signal });
    if (!resp.ok) {
      const t = await resp.text().catch(() => "");
      OLLAMA_TAGS_CACHE = { at: now, reachable: false, models: [], lastError: `HTTP ${resp.status}: ${t.slice(0, 200)}` };
      return OLLAMA_TAGS_CACHE;
    }
    const data = await resp.json();
    const models = Array.isArray(data?.models) ? data.models.map(m => String(m?.name || "").trim()).filter(Boolean) : [];
    OLLAMA_TAGS_CACHE = { at: now, reachable: true, models, lastError: "" };
    return OLLAMA_TAGS_CACHE;
  } catch (e) {
    const msg = String(e?.name === "AbortError" ? "timeout" : (e?.message || e));
    OLLAMA_TAGS_CACHE = { at: now, reachable: false, models: [], lastError: msg };
    return OLLAMA_TAGS_CACHE;
  } finally {
    clearTimeout(timer);
  }
}

function pickPreferredOllamaModel(installedNames) {
  const names = (installedNames || []).filter(Boolean);
  if (!names.length) return "";

  const n = names.map(x => ({ raw: x, norm: normModelName(x) }));

  const paramSizeB = (norm) => {
    const m = String(norm || "").match(/\b(\d+(?:\.\d+)?)\s*b\b/i);
    if (!m) return null;
    const v = Number(m[1]);
    return Number.isFinite(v) ? v : null;
  };

  // Prefer an AETHERYN-tuned model if present.
  // If multiple exist, prefer the smallest (fastest) by rough parameter size.
  const aethAll = n.filter(x => x.norm.includes("aetheryn"));
  if (aethAll.length) {
    aethAll.sort((a, b) => (paramSizeB(a.norm) ?? 999) - (paramSizeB(b.norm) ?? 999));
    return aethAll[0].raw;
  }

  // Heuristic: prefer models that are likely to run well on consumer hardware.
  // Picking a 27B+ model by default can create multi-minute stalls and timeouts.
  const prefs = [
    // Fast + capable (good defaults)
    "gemma3:4b",
    "llama3.1:8b",
    "llama3:8b",
    "qwen2.5:7b",
    "mistral:7b",
    "gemma2:9b",

    // Medium tier
    "gemma3:12b",
    "qwen2.5:14b",
    "gemma2:27b",

    // Large / last resort
    "gemma3:27b",
    "llama3.1",
    "llama3",
    "qwen2.5",
    "mistral",
    "gemma3",
    "gemma2",
  ];

  const findPref = (p) =>
    n.find(x => x.norm === p)
    || n.find(x => x.norm.startsWith(p + "-"))
    || n.find(x => x.norm.startsWith(p + ":"));

  for (const p of prefs) {
    const hit = findPref(p);
    if (hit) return hit.raw;
  }

  // Otherwise, prefer the smallest parameter size if we can detect it.
  const sized = n
    .map(x => ({ ...x, size: paramSizeB(x.norm) }))
    .filter(x => x.size !== null);
  if (sized.length) {
    sized.sort((a, b) => a.size - b.size);
    return sized[0].raw;
  }

  // Otherwise, first installed model.
  return names[0];
}

async function resolveOllamaModel(envValue, hardFallback = "llama3.1:8b") {
  const configured = String(envValue || "").trim();
  const tags = await fetchOllamaTagsCached();
  const installed = tags?.models || [];

  // If we can't reach Ollama, just use configured (or fallback). We'll error later if it's wrong.
  if (!tags?.reachable) return isAutoModel(configured) ? hardFallback : configured;

  // If auto (or empty), pick from installed.
  if (isAutoModel(configured)) {
    return pickPreferredOllamaModel(installed) || hardFallback;
  }

  // If configured is installed, use it.
  const cfgNorm = normModelName(configured);
  const match = installed.find(m => normModelName(m) === cfgNorm);
  if (match) return match;

  // Allow prefix match for common Ollama naming patterns.
  // Examples:
  // - configured: "gemma3:4b" matches installed: "gemma3:4b-it-q4_K_M"
  // - configured: "gemma3" matches installed: "gemma3:latest" or "gemma3:4b"
  const prefixHit = installed.find(m => normModelName(m).startsWith(cfgNorm));
  if (prefixHit) return prefixHit;

  // If user provided a family name with no tag, prefer family-tag matches ("name:").
  if (!cfgNorm.includes(":")) {
    const famHit = installed.find(m => normModelName(m).startsWith(cfgNorm + ":"));
    if (famHit) return famHit;
  }

  // Configured isn't installed: pick best installed.
  return pickPreferredOllamaModel(installed) || configured;
}

async function getOllamaModel(role = "main") {
  if (role === "book") {
    const bookEnv = process.env.OLLAMA_BOOK_MODEL || "";
    if (!isAutoModel(bookEnv)) {
      // Book model explicitly set: still validate vs installed if possible.
      return resolveOllamaModel(bookEnv, process.env.OLLAMA_MODEL || "llama3.1:8b");
    }
  }
  return resolveOllamaModel(process.env.OLLAMA_MODEL || "llama3.1:8b", "llama3.1:8b");
}

function effectiveNarratorProvider() {
  // Back-compat: older builds used NARRATOR_PROVIDER=grok|ollama.
  // New builds use LLM_PROVIDER_*.
  return getProviderForRole("narrator");
}

// -------------------- BOOK / TRANSCRIPT PERSISTENCE --------------------
// Stores a clean, player-facing "book" transcript on disk inside the game folder.
// Location: aetheryn-web/server/books/
const BOOKS_DIR = path.resolve(__dirname, "books");
if (!fs.existsSync(BOOKS_DIR)) {
  fs.mkdirSync(BOOKS_DIR, { recursive: true });
}


// -------------------- Room state persistence (tokens + summaries) --------------------
// Location: aetheryn-web/server/saves/
// Purpose: keep canonical tokens + compact summaries across server restarts, without printing save blobs.
// Back-compat: we still read from server/state/ if present.
const SAVES_DIR = path.resolve(__dirname, "saves");
const LEGACY_STATE_DIR = path.resolve(__dirname, "state");
if (!fs.existsSync(SAVES_DIR)) fs.mkdirSync(SAVES_DIR, { recursive: true });
if (!fs.existsSync(LEGACY_STATE_DIR)) fs.mkdirSync(LEGACY_STATE_DIR, { recursive: true });

// NEW: Character-scoped saves (server-owned).
// Saves are stored under: server/saves/characters/<CHAR_FOLDER>/<ROOM>.state.json
// The player never manages save files manually.
const CHAR_SAVES_ROOT = path.join(SAVES_DIR, "characters");
if (!fs.existsSync(CHAR_SAVES_ROOT)) fs.mkdirSync(CHAR_SAVES_ROOT, { recursive: true });

const SAVE_INDEX_PATH = path.join(CHAR_SAVES_ROOT, "_index.json");
// roomBase -> { folder, character, updatedAt }
let SAVE_INDEX = loadSaveIndex();

function loadSaveIndex() {
  try {
    if (!fs.existsSync(SAVE_INDEX_PATH)) return {};
    const raw = fs.readFileSync(SAVE_INDEX_PATH, "utf8");
    const parsed = JSON.parse(raw);
    return (parsed && typeof parsed === "object") ? parsed : {};
  } catch {
    return {};
  }
}

function persistSaveIndex() {
  try {
    fs.writeFileSync(SAVE_INDEX_PATH, JSON.stringify(SAVE_INDEX || {}, null, 2), "utf8");
  } catch {}
}

function indexGet(roomBase) {
  try {
    const k = safeFileBase(roomBase);
    const v = (SAVE_INDEX && SAVE_INDEX[k]) ? SAVE_INDEX[k] : null;
    if (v && typeof v === "object") return v;
  } catch {}
  return null;
}

function indexSet(roomBase, entry) {
  try {
    const k = safeFileBase(roomBase);
    if (!SAVE_INDEX || typeof SAVE_INDEX !== "object") SAVE_INDEX = {};
    SAVE_INDEX[k] = entry;
    persistSaveIndex();
  } catch {}
}

function inferPrimaryCharacterNameFromTokens(tokens) {
  try {
    // Prefer explicit pc: tokens
    for (const t of (tokens || [])) {
      const s = String(t || "").trim();
      if (!s.toLowerCase().startsWith("pc:")) continue;
      const nm = s.slice(3).split("|")[0].trim();
      if (nm) return nm;
    }
    // Fallback: first party: token
    for (const t of (tokens || [])) {
      const s = String(t || "").trim();
      if (!s.toLowerCase().startsWith("party:")) continue;
      const nm = s.slice(6).split("/")[0].trim();
      if (nm) return nm;
    }
  } catch {}
  return "";
}

function getPrimaryCharacterName(roomId) {
  try {
    const st = getRoomState(roomId);
    const roster = Array.isArray(st?.playerCharNames) ? st.playerCharNames : [];
    const nm = String(roster[0] || "").trim();
    if (nm) return nm;
    return inferPrimaryCharacterNameFromTokens(st?.canon?.tokens || []);
  } catch {
    return "";
  }
}

function statePaths(roomId) {
  const base = safeFileBase(roomId);

  // Prefer character-scoped path if indexed.
  let charJson = null;
  try {
    const ent = indexGet(base);
    if (ent && ent.folder) {
      const folder = safeFileBase(ent.folder);
      charJson = path.join(CHAR_SAVES_ROOT, folder, `${base}.state.json`);
    }
  } catch {}

  return {
    json: charJson, // may be null
    fallbackJson: path.join(SAVES_DIR, `${base}.state.json`),
    legacyJson: path.join(LEGACY_STATE_DIR, `${base}.state.json`),
  };
}

function loadRoomStateFile(roomId) {
  const { json, fallbackJson, legacyJson } = statePaths(roomId);
  let pathToUse =
    (json && fs.existsSync(json)) ? json :
    (fs.existsSync(fallbackJson) ? fallbackJson :
     (fs.existsSync(legacyJson) ? legacyJson : null));

  // Self-heal: if index is missing but a character-scoped save exists, discover it.
  if (!pathToUse) {
    try {
      const base = safeFileBase(roomId);
      const dirs = fs.readdirSync(CHAR_SAVES_ROOT, { withFileTypes: true })
        .filter(d => d.isDirectory())
        .map(d => d.name)
        .slice(0, 500);
      for (const folder of dirs) {
        const full = path.join(CHAR_SAVES_ROOT, folder, `${base}.state.json`);
        if (fs.existsSync(full)) {
          pathToUse = full;
          indexSet(base, { folder, character: folder, updatedAt: new Date().toISOString() });
          break;
        }
      }
    } catch {}
  }

  if (!pathToUse) return null;

  try {
    const raw = fs.readFileSync(pathToUse, "utf8");
    const parsed = JSON.parse(raw);
    const canon_tokens = Array.isArray(parsed?.canon_tokens) ? parsed.canon_tokens : null;
    const memory = (parsed?.memory && typeof parsed.memory === "object") ? parsed.memory : null;
    const lastChoices = Array.isArray(parsed?.lastChoices) ? parsed.lastChoices : null;
    const pendingPurchases = Array.isArray(parsed?.pendingPurchases) ? parsed.pendingPurchases : null;
    const pendingLoot = Array.isArray(parsed?.pendingLoot) ? parsed.pendingLoot : null;
    const ooc = Array.isArray(parsed?.ooc) ? parsed.ooc : null;
    const intakeGlobal = (parsed?.intakeGlobal && typeof parsed.intakeGlobal === "object") ? parsed.intakeGlobal : null;
    const intakeCompleted = !!parsed?.intakeCompleted;
    const playerCharNames = Array.isArray(parsed?.playerCharNames) ? parsed.playerCharNames : null;
    const statsLocks = (parsed?.statsLocks && typeof parsed.statsLocks === "object") ? parsed.statsLocks : null;
    const statsPending = (parsed?.statsPending && typeof parsed.statsPending === "object") ? parsed.statsPending : null;
    const deliveries = Array.isArray(parsed?.deliveries) ? parsed.deliveries : null;
    const prologueDelivered = !!parsed?.prologueDelivered;
    const runId = Number(parsed?.runId || 0) || 0;
    return { canon_tokens, memory, lastChoices, pendingPurchases, pendingLoot, ooc, intakeGlobal, intakeCompleted, playerCharNames, statsLocks, statsPending, deliveries, prologueDelivered, runId };
  } catch {
    return null;
  }
}

// Disk writes are a common source of "multiplayer feels slow" (sync fs blocks the event loop).
// Debounce state saves to coalesce bursts (still preserves correctness; last write wins).
const SAVE_DEBOUNCE_MS = Math.max(0, Number(process.env.SAVE_DEBOUNCE_MS || 250));
const _saveTimersByRoom = new Map();

function writeRoomStateFileNow(roomId) {
  try {
    const st = getRoomState(roomId);
    const base = safeFileBase(roomId);

    // Choose character folder deterministically from current state.
    const primaryName = sanitizeTokenField(getPrimaryCharacterName(roomId), 80) || "Unknown";
    const charFolder = safeFileBase(primaryName);

    const dir = path.join(CHAR_SAVES_ROOT, charFolder);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    const jsonPath = path.join(dir, `${base}.state.json`);

    const out = {
      roomId: base,
      updated_at: new Date().toISOString(),
      character: primaryName,
      runId: Number(st?.runId || 0) || 0,
      canon_tokens: Array.isArray(st?.canon?.tokens) ? st.canon.tokens : [],
      memory: st?.memory || null,
      lastChoices: Array.isArray(st?.lastChoices) ? st.lastChoices : [],
      ooc: Array.isArray(st?.ooc) ? st.ooc : [],
      intakeGlobal: st?.intakeGlobal || null,
      intakeCompleted: !!st?.intakeCompleted,
      playerCharNames: Array.isArray(st?.playerCharNames) ? st.playerCharNames : [],
      deliveries: Array.isArray(st?.deliveries) ? st.deliveries : [],
      statsLocks: st?._statsLocks || null,
      statsPending: st?._statsPending || null,
      prologueDelivered: !!st?._prologueDelivered,
    };

    // Async write to avoid blocking gameplay/network.
    fs.writeFile(jsonPath, JSON.stringify(out, null, 2), "utf8", () => {
      try {
        // Update index so loads can locate this file by roomId.
        indexSet(base, { folder: charFolder, character: primaryName, updatedAt: out.updated_at });
      } catch {}
    });
  } catch {}
}

function saveRoomStateFile(roomId) {
  try {
    if (SAVE_DEBOUNCE_MS <= 0) return writeRoomStateFileNow(roomId);
    const rid = String(roomId || '').trim();
    if (!rid) return;
    const prev = _saveTimersByRoom.get(rid);
    if (prev) clearTimeout(prev);
    const t = setTimeout(() => {
      _saveTimersByRoom.delete(rid);
      writeRoomStateFileNow(rid);
    }, SAVE_DEBOUNCE_MS);
    _saveTimersByRoom.set(rid, t);
  } catch {}
}

function safeFileBase(roomId) {
  return String(roomId || "room")
    .replace(/[^a-z0-9_-]/gi, "_")
    .slice(0, 80);
}

function bookPaths(roomId) {
  const base = safeFileBase(roomId);
  return {
    json: path.join(BOOKS_DIR, `${base}.book.json`),
    txt: path.join(BOOKS_DIR, `${base}.book.txt`),
  };
}

function splitNarrationFromChoices(text) {
  const s = String(text || "");
  const idx = s.indexOf("CHOICES:");
  if (idx === -1) return { narration: s.trim(), choicesText: "" };
  return {
    narration: s.slice(0, idx).trim(),
    choicesText: s.slice(idx + "CHOICES:".length).trim(),
  };
}

function ensureSentencePunct(s) {
  const t = String(s || "").trim();
  if (!t) return "";
  return /[.!?]\s*$/.test(t) ? t : (t + ".");
}

// Book should read like a book: strip the narrator's interactive prompts (not dialogue).
function bookStripInteractivePrompts(text) {
  let s = String(text || '').trim();
  if (!s) return '';

  // Remove common trailing prompt lines.
  const lines = s.split(/\r?\n/);

  // Strip mechanical scaffolding that can leak into narration (book mode should be prose).
  const isMechanicsLine = (ln) => {
    const t = String(ln || '').trim();
    if (!t) return false;
    return (
      /^\[ROLL\b/i.test(t) ||
      /^\[ACTION_CHECK\b/i.test(t) ||
      /^\*\*\s*\[Margin:\s*[+-]?\d+\s*\]\s*\*\*$/i.test(t)
    );
  };
  while (lines.length && isMechanicsLine(lines[0])) lines.shift();
  while (lines.length && !String(lines[0] || '').trim()) lines.shift();

  const isPromptLine = (ln) => {
    const t = String(ln || '').trim();
    if (!t) return false;
    const low = t.toLowerCase();
    return (
      /^what\s+do\s+you\s+do\??$/.test(low) ||
      /^how\s+do\s+you\s+(respond|proceed|act)\??$/.test(low) ||
      /^choose\b/.test(low) ||
      /^pick\b/.test(low) ||
      /^select\b/.test(low) ||
      /^which\b/.test(low) ||
      /^tell\s+me\b/.test(low) ||
      /^confirm\b/.test(low) ||
      /^answer\b/.test(low)
    );
  };
  while (lines.length && isPromptLine(lines[lines.length - 1])) lines.pop();

  // Also strip a final dangling prompt sentence (very common):
  // "... The air goes still. What do you do?"
  s = lines.join('\n').trim();
  s = s.replace(/\s*(What do you do|How do you respond|How do you proceed|Choose[^\n\r]{0,120}|Pick[^\n\r]{0,120}|Which[^\n\r]{0,120})\?\s*$/i, '').trim();

  return s;
}

function renderBookText(entries) {
  const parts = [];
  for (const e of (entries || [])) {
    const body = String(e?.text || "").trim();
    if (!body) continue;
    parts.push(body);
  }
  return parts.join("\n\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

function tailChars(s, maxChars) {
  const t = String(s || "");
  if (!maxChars || maxChars <= 0) return "";
  return t.length <= maxChars ? t : t.slice(t.length - maxChars);
}

function getBookTail(roomId, maxChars = 7000) {
  try {
    const st = getRoomState(roomId);
    const txt = renderBookText(st.book?.entries || []);
    return tailChars(txt, maxChars).trim();
  } catch {
    return "";
  }
}

function getLastNarrationSnippet(roomId, maxChars = 1200) {
  try {
    const st = getRoomState(roomId);
    const entries = st.book?.entries || [];
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i]?.kind === "narration" && entries[i]?.text) {
        return tailChars(entries[i].text, maxChars).trim();
      }
    }
  } catch {}
  return "";
}


function loadBookData(roomId) {
  const { json } = bookPaths(roomId);
  if (!fs.existsSync(json)) return { entries: [], meta: null };
  try {
    const raw = fs.readFileSync(json, "utf8");
    const parsed = JSON.parse(raw);
    const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];
    const meta = (parsed?.meta && typeof parsed.meta === "object") ? parsed.meta : null;
    return { entries, meta };
  } catch {
    return { entries: [], meta: null };
  }
}

function saveBook(roomId, entries, meta = null) {
  const { json, txt } = bookPaths(roomId);
  try {
    fs.writeFileSync(
      json,
      JSON.stringify({ roomId, updated_at: new Date().toISOString(), meta, entries }, null, 2),
      "utf8"
    );
  } catch {}
  try {
    fs.writeFileSync(txt, renderBookText(entries), "utf8");
  } catch {}
}

// -------------------- CANON: INDEX + CHUNK RETRIEVAL --------------------
const INDEX_FIRST_PATH = path.resolve(__dirname, "CANON_INDEX_FIRST.txt");
const CHUNKS_DIR = path.resolve(__dirname, "canon_chunks");
const INV_INDEX_PATH = path.resolve(__dirname, "canon_inv_index.json");

const INDEX_FIRST = fs.existsSync(INDEX_FIRST_PATH) ? fs.readFileSync(INDEX_FIRST_PATH, "utf8") : "";
const INV = fs.existsSync(INV_INDEX_PATH) ? JSON.parse(fs.readFileSync(INV_INDEX_PATH, "utf8")) : {};
const LOCKED_PROLOGUE_TEXT = "Aetheryn did not begin as a story. It began as pressure.\n\nBefore banners, before calendars, before anyone had names for the bright and the terrible, the world was already arranging itself into laws: water always sought the low ground, winter always returned, and every living thing borrowed its moment from the same patient soil. Then came residue \u2014 not a substance you can hold, but a wake the world leaves behind when too much happens in one place. It clings to battlefields. It stains old vows. It gathers in the seams between \u201cshould\u201d and \u201cis.\u201d\n\nAcross the Ironfall Range, stone rose like a spine that refused to bow. Along the diagonal river corridor, the continent learned the habit of travel: herds moving with the seasons, caravans following bloom-cycles, boats chasing the same currents their grandparents trusted. Life formed its quiet agreements \u2014 pollinators keeping orchards breathing, decomposers making endings useful, predators shaping the courage of the herd \u2014 and for a time the world was simply busy being alive.\n\nBut people arrived with a different kind of motion.\n\nThey built rules. Then they built institutions to enforce the rules. Then they built stories to justify the institutions. The first cities were not miracles of stone; they were bargains made permanent. Safety for obedience. Bread for tax. Order for silence. Where those bargains held, roads stayed clear and markets flourished. Where they cracked, the cracks learned to widen.\n\nTouched and Untouched were never separate species \u2014 only separate relationships to the unseen. Some learned to speak to fire as if it were a language. Some learned to reach for soul as if identity were clay. Some learned to read the pattern behind the moment. Some learned to pull aether into lattices and wards, shaping residue like a craftsman shapes wire. None of it was free. The world does not give power without also giving consequence.\n\nAs ages turned, the great mistake repeated itself in a thousand local dialects: believing that stability was the same as health. An institution that never bends becomes a cage. A culture that never questions becomes a script. A border that never moves becomes a wound. When pressure has nowhere to go, it does what pressure always does.\n\nIt manifests.\n\nIn Aetheryn, monsters are not \u201canimals with bigger teeth.\u201d They are crisis made flesh \u2014 battle-ready, non-ecological things that arrive when structural stress becomes too concentrated to stay invisible. They do not breed. They do not belong to the food web. They are the world\u2019s alarm bell, and sometimes its punishment. Their forms change with meaning; their mechanics do not.\n\nYet Aetheryn is not a machine built to end you. It is a finite world that refuses to stay still. When a place suffers, it scars. When a scar persists, it becomes history. When history piles high enough, it becomes gravity \u2014 drawing new choices into old consequences.\n\nAnd now \u2014 after all that accumulated motion, after all those bargains and fractures, after all those seasons and scars \u2014 there is a small, living fact the world has not yet decided:\n\nYou.\n\nThis world is yours now.\nWhat you do, and what you refuse to do, will echo.\nWhat you preserve, what you fracture, what you build, and what you abandon \u2014 that is yours to decide.";

const RETRIEVE_K = Number(process.env.RETRIEVE_K || 6);
const RETRIEVE_K_INTAKE = Number(process.env.RETRIEVE_K_INTAKE || Math.min(3, RETRIEVE_K));
const MAX_CHUNK_CHARS = Number(process.env.RETRIEVED_CHUNK_MAX_CHARS || 2600);

function tokenize(text) {
  return (text || "")
    .toLowerCase()
    .match(/[a-z0-9_:\/\-]{2,}/g) || [];
}


// -------------------- BOOK LOOKUP (anti-assumption) --------------------
// Goal: When details matter, prefer checking the saved Book transcript over guessing.
// This is a cheap local search; it does NOT call the model.
// It keeps prompts small (max chars) and avoids "I think/maybe" drift.
const BOOK_LOOKUP_DEFAULT_ON = String(process.env.BOOK_LOOKUP || "on").toLowerCase() !== "off";

const BOOK_LOOKUP_STOPWORDS = new Set([
  "the","and","or","but","if","then","else","so","to","of","in","on","at","for","from","with","without","into","onto","upon","over","under",
  "a","an","as","is","are","was","were","be","been","being","do","does","did","done","have","has","had","having",
  "i","me","my","mine","you","your","yours","we","our","ours","they","them","their","theirs","he","him","his","she","her","hers","it","its",
  "this","that","these","those","here","there","where","when","what","which","who","whom","why","how",
  "not","no","yes","ok","okay","maybe","might","can","could","would","should","will","shall",
  "up","down","left","right","back","again","still","just","very","more","most","less","least",
  "one","two","three","four","five","six","seven","eight","nine","ten"
]);

function buildBookEvidence(roomId, queryText, opts = {}) {
  const enabled = (typeof opts.enabled === "boolean") ? opts.enabled : BOOK_LOOKUP_DEFAULT_ON;
  if (!enabled) return "";

  const maxHits = Number(opts.maxHits || process.env.BOOK_LOOKUP_MAX_HITS || 3);
  const maxChars = Number(opts.maxChars || process.env.BOOK_LOOKUP_MAX_CHARS || 1400);
  const lastN = Number(opts.lastNEntries || process.env.BOOK_LOOKUP_LAST_N_ENTRIES || 140);
  const maxSnippetChars = Number(opts.maxSnippetChars || process.env.BOOK_LOOKUP_MAX_SNIPPET_CHARS || 520);

  const q = String(queryText || "").trim();
  if (!q) return "";

  // Extract a small set of meaningful query terms.
  const rawTerms = tokenize(q)
    .map(t => String(t || "").toLowerCase().trim())
    .filter(t => t.length >= 3)
    .filter(t => !BOOK_LOOKUP_STOPWORDS.has(t))
    .slice(0, 18);

  // De-dupe while preserving order
  const seen = new Set();
  const terms = [];
  for (const t of rawTerms) {
    if (seen.has(t)) continue;
    seen.add(t);
    terms.push(t);
    if (terms.length >= 12) break;
  }
  if (!terms.length) return "";

  const st = getRoomState(roomId);
  const entries = Array.isArray(st?.book?.entries) ? st.book.entries : [];
  if (!entries.length) return "";

  const startIdx = Math.max(0, entries.length - Math.max(20, lastN));
  const window = entries.slice(startIdx);

  const hits = [];

  function scan(win, baseIdx) {
    for (let i = 0; i < win.length; i++) {
      const e = win[i];
      const txt = String(e?.text || "").trim();
      if (!txt) continue;
      const low = txt.toLowerCase();

      let score = 0;
      let firstPos = -1;
      for (const t of terms) {
        const p = low.indexOf(t);
        if (p !== -1) {
          score += 1;
          if (firstPos === -1 || p < firstPos) firstPos = p;
        }
      }
      if (score <= 0) continue;

      // Prefer more recent entries slightly.
      const globalIdx = baseIdx + i;
      const recencyBoost = (globalIdx / Math.max(1, entries.length)) * 0.25;
      hits.push({
        globalIdx,
        kind: String(e?.kind || ""),
        score: score + recencyBoost,
        firstPos,
        text: txt
      });
    }
  }

  // Fast path: scan only recent book entries.
  scan(window, startIdx);

  // Fallback: if the relevant detail is older, scan the full book.
  if (!hits.length && startIdx > 0) {
    scan(entries, 0);
  }

  if (!hits.length) return "";

  hits.sort((a, b) => (b.score - a.score) || (b.globalIdx - a.globalIdx));
  const top = hits.slice(0, Math.max(1, maxHits));

  const parts = [];
  let budget = Math.max(200, maxChars);
  for (let i = 0; i < top.length; i++) {
    const h = top[i];
    const t = h.text;
    const low = t.toLowerCase();

    // Find the earliest matched term (for centering)
    let p = h.firstPos;
    if (p < 0) {
      for (const term of terms) {
        const pp = low.indexOf(term);
        if (pp !== -1) { p = pp; break; }
      }
    }
    if (p < 0) p = Math.max(0, t.length - Math.min(400, t.length));

    const left = Math.max(0, p - Math.floor(maxSnippetChars * 0.55));
    const right = Math.min(t.length, left + maxSnippetChars);
    let snippet = t.slice(left, right).trim();
    if (left > 0) snippet = "…" + snippet;
    if (right < t.length) snippet = snippet + "…";

    const header = `[BOOK HIT ${i + 1} | entry=${h.globalIdx + 1}${h.kind ? ` | kind=${h.kind}` : ""}]`;
    const block = `${header}\n${snippet}`;

    if (block.length > budget) break;
    parts.push(block);
    budget -= block.length + 2;
  }

  if (!parts.length) return "";
  return parts.join("\n\n").slice(0, maxChars).trim();
}
// -------------------- END BOOK LOOKUP --------------------


function extractFirstJsonObject(text) {
  // Recover the first JSON object in a messy response.
  // This is a fallback; primary enforcement is Ollama structured output.
  if (!text) return null;
  const start = text.indexOf("{");
  if (start === -1) return null;
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (ch === "{") depth++;
    else if (ch === "}") depth--;
    if (depth === 0) {
      const candidate = text.slice(start, i + 1);
      try { return JSON.parse(candidate); } catch { return null; }
    }
  }
  return null;
}

function readChunk(chunkId) {
  const fp = path.join(CHUNKS_DIR, `${chunkId}.txt`);
  if (!fs.existsSync(fp)) return "";
  const raw = fs.readFileSync(fp, "utf8");
  return raw.slice(0, MAX_CHUNK_CHARS);
}

// Simple lexical retrieval: score chunks by token overlap via inverted index
function retrieveCanonChunks(queryText) {
  const toks = tokenize(queryText);
  const scores = new Map(); // chunkId -> score

  for (const t of toks) {
    const hits = INV[t];
    if (!hits) continue;
    for (const cid of hits) {
      scores.set(cid, (scores.get(cid) || 0) + 1);
    }
  }

  const ranked = [...scores.entries()]
    .sort((a,b)=>b[1]-a[1])
    .slice(0, RETRIEVE_K)
    .map(([cid,_score])=>cid);

  const chunks = ranked.map(cid => ({ id: cid, text: readChunk(cid) })).filter(x => x.text);
  return chunks;
}


// Variant: retrieval with an explicit K (used to reduce prompt load in "unified" pipeline)
function retrieveCanonChunksWithK(queryText, k = RETRIEVE_K) {
  const kk = Math.max(0, Math.min(40, Number(k) || 0));
  if (kk <= 0) return [];
  const toks = tokenize(queryText);
  const scores = new Map(); // chunkId -> score

  for (const t of toks) {
    const hits = INV[t];
    if (!hits) continue;
    for (const cid of hits) {
      scores.set(cid, (scores.get(cid) || 0) + 1);
    }
  }

  const ranked = [...scores.entries()]
    .sort((a,b)=>b[1]-a[1])
    .slice(0, kk)
    .map(([cid,_score])=>cid);

  return ranked.map(cid => ({ id: cid, text: readChunk(cid) })).filter(x => x.text);
}

app.get("/canon", (_req, res) => {
  res.json({
    index_first_chars: INDEX_FIRST.length,
    chunks_dir: "server/canon_chunks",
    retrieve_k: RETRIEVE_K,
    hint: "The ruleskeeper always reads CANON_INDEX_FIRST.txt then retrieves relevant chunks per turn."
  });
});

app.post("/canon/query", (req, res) => {
  const q = String(req.body?.q || "");
  const chunks = retrieveCanonChunks(q);
  res.json({ q, chunks });
});

// -------------------- BOOK API --------------------
// Returns the saved book transcript (plain text) for a room.
// This is what the "Book" tab/new window reads.
app.get("/api/book", (req, res) => {
  const roomId = String(req.query?.roomId || "").trim();
  if (!roomId) return res.status(400).send("Missing roomId");
  const st = getRoomState(roomId);
  const text = renderBookText(st.book?.entries || []);
  res.setHeader("Content-Type", "text/plain; charset=utf-8");
  res.send(text);
});

// -------------------- Saves API --------------------
// Lists room state files on disk so the UI can offer a simple "Load" menu.
app.get("/api/saves/list", (req, res) => {
  const out = [];
  const seen = new Set();

  const pushOne = (roomId, fullPath, sourceLabel, primaryCharacter = "") => {
    try {
      if (!roomId || seen.has(roomId)) return;
      let st = null;
      try { st = fs.statSync(fullPath); } catch { st = null; }
      const { json: bookJson, txt: bookTxt } = bookPaths(roomId);
      const hasBook = fs.existsSync(bookJson) || fs.existsSync(bookTxt);
      const updatedAt = st?.mtime ? st.mtime.toISOString() : null;

      // Try to surface character names (helps the UI pick the right PC after Load).
      let characters = [];
      let metaExtra = "";
      try {
        const raw = fs.readFileSync(fullPath, "utf8");
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed?.playerCharNames)) characters = parsed.playerCharNames.filter(Boolean).map(String);
        if (parsed?.character) metaExtra = ` | primary ${String(parsed.character).trim()}`;
      } catch {}

      const meta = `${sourceLabel}${updatedAt ? ` | updated ${updatedAt}` : ""}${hasBook ? " | book" : ""}${primaryCharacter ? ` | ${primaryCharacter}` : ""}${characters.length ? ` | chars ${characters.join(", ")}` : ""}${metaExtra ? metaExtra : ""}`;
      out.push({ roomId, updatedAt, hasBook, source: sourceLabel, meta, characters, primaryCharacter });
      seen.add(roomId);
    } catch {}
  };

  // 1) Character-scoped saves (preferred)
  try {
    const idx = (SAVE_INDEX && typeof SAVE_INDEX === "object") ? SAVE_INDEX : loadSaveIndex();
    for (const [roomId, ent] of Object.entries(idx || {})) {
      const folder = safeFileBase(ent?.folder || "");
      if (!folder) continue;
      const full = path.join(CHAR_SAVES_ROOT, folder, `${safeFileBase(roomId)}.state.json`);
      if (fs.existsSync(full)) {
        pushOne(safeFileBase(roomId), full, "characters", String(ent?.character || ""));
      }
    }
  } catch {}

  // 2) Fallback: any loose files in legacy dirs
  const addDir = (dir, sourceLabel) => {
    let files = [];
    try { files = fs.readdirSync(dir); } catch { files = []; }
    for (const f of files) {
      if (!f.endsWith(".state.json")) continue;
      const base = f.replace(/\.state\.json$/i, "");
      if (seen.has(base)) continue;
      const full = path.join(dir, f);
      pushOne(base, full, sourceLabel, "");
    }
  };

  addDir(SAVES_DIR, "saves");
  addDir(LEGACY_STATE_DIR, "state");

  out.sort((a, b) => {
    const ta = a.updatedAt ? Date.parse(a.updatedAt) : 0;
    const tb = b.updatedAt ? Date.parse(b.updatedAt) : 0;
    return tb - ta;
  });

  res.json({ saves: out });
});


// Force-save the active in-memory room to disk (useful for debugging + manual control).
// Note: autosave is already on; this is just an explicit "Save Now".
app.post("/api/saves/save", async (req, res) => {
  try {
    const roomId = String(req.body?.roomId || "").trim();
    if (!roomId) return res.status(400).json({ ok: false, error: "Missing roomId" });

    // Write immediately (not debounced) so the UI can confirm a save happened.
    try { writeRoomStateFileNow(roomId); } catch {}
    try {
      const st = getRoomState(roomId);
      if (st?.book && Array.isArray(st.book.entries)) {
        saveBook(roomId, st.book.entries, st.book.meta || null);
      }
    } catch {}

    const p = statePaths(roomId);
    const filePath =
      (p.json && fs.existsSync(p.json)) ? p.json :
      (fs.existsSync(p.fallbackJson) ? p.fallbackJson :
       (fs.existsSync(p.legacyJson) ? p.legacyJson : ""));

    res.json({ ok: true, roomId: safeFileBase(roomId), path: filePath || null });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

// Export a save bundle as a single JSON file (state + book) for backup/sharing.
app.get("/api/saves/export", (req, res) => {
  try {
    const roomIdRaw = String(req.query?.roomId || "").trim();
    if (!roomIdRaw) return res.status(400).send("Missing roomId");
    const roomId = safeFileBase(roomIdRaw);

    const p = statePaths(roomId);
    const statePath =
      (p.json && fs.existsSync(p.json)) ? p.json :
      (fs.existsSync(p.fallbackJson) ? p.fallbackJson :
       (fs.existsSync(p.legacyJson) ? p.legacyJson : ""));

    let stateObj = null;
    if (statePath) {
      try { stateObj = JSON.parse(fs.readFileSync(statePath, "utf8")); } catch { stateObj = null; }
    } else {
      // No state file yet — export the in-memory state if present.
      try {
        const st = getRoomState(roomId);
        stateObj = {
          roomId: safeFileBase(roomId),
          updated_at: new Date().toISOString(),
          character: getPrimaryCharacterName(roomId) || "",
          runId: Number(st?.runId || 0) || 0,
          canon_tokens: Array.isArray(st?.canon?.tokens) ? st.canon.tokens : [],
          memory: st?.memory || null,
          lastChoices: Array.isArray(st?.lastChoices) ? st.lastChoices : [],
          ooc: Array.isArray(st?.ooc) ? st.ooc : [],
          intakeGlobal: st?.intakeGlobal || null,
          intakeCompleted: !!st?.intakeCompleted,
          playerCharNames: Array.isArray(st?.playerCharNames) ? st.playerCharNames : [],
          deliveries: Array.isArray(st?.deliveries) ? st.deliveries : [],
        };
      } catch {}
    }

    const bp = bookPaths(roomId);
    let bookObj = null;
    if (fs.existsSync(bp.json)) {
      try { bookObj = JSON.parse(fs.readFileSync(bp.json, "utf8")); } catch { bookObj = null; }
    } else {
      try {
        const st = getRoomState(roomId);
        bookObj = { entries: st?.book?.entries || [], meta: st?.book?.meta || null };
      } catch {}
    }

    const bundle = { roomId, exported_at: new Date().toISOString(), state: stateObj, book: bookObj };
    const filename = `aetheryn_save_${roomId}.json`;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
    res.send(JSON.stringify(bundle, null, 2));
  } catch (e) {
    res.status(500).send(String(e?.message || e));
  }
});

// Return the most recent save (helps Resume work even if localStorage was cleared).
app.get("/api/saves/latest", (req, res) => {
  try {
    let best = null;
    const idx = (SAVE_INDEX && typeof SAVE_INDEX === "object") ? SAVE_INDEX : loadSaveIndex();
    for (const [roomId, ent] of Object.entries(idx || {})) {
      const updatedAt = String(ent?.updatedAt || ent?.updated_at || "").trim();
      const t = updatedAt ? Date.parse(updatedAt) : 0;
      if (!t) continue;
      if (!best || t > best.t) {
        best = { roomId: safeFileBase(roomId), t, updatedAt, character: String(ent?.character || ent?.folder || "").trim() };
      }
    }

    // Fallback: scan loose files if index is empty.
    if (!best) {
      const dirs = [SAVES_DIR, LEGACY_STATE_DIR];
      for (const d of dirs) {
        let files = [];
        try { files = fs.readdirSync(d); } catch { files = []; }
        for (const f of files) {
          if (!f.endsWith(".state.json")) continue;
          const full = path.join(d, f);
          let st = null;
          try { st = fs.statSync(full); } catch { st = null; }
          const t = st?.mtime ? st.mtime.getTime() : 0;
          if (!t) continue;
          if (!best || t > best.t) {
            best = { roomId: safeFileBase(f.replace(/\.state\.json$/i, "")), t, updatedAt: st.mtime.toISOString(), character: "" };
          }
        }
      }
    }

    if (!best) return res.json({ ok: true, save: null });
    res.json({ ok: true, save: { roomId: best.roomId, updatedAt: best.updatedAt, character: best.character || "" } });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e?.message || e) });
  }
});

app.post("/api/book/save", (req, res) => {
  const roomId = String(req.body?.roomId || "").trim();
  if (!roomId) return res.status(400).json({ ok: false, error: "Missing roomId" });
  const st = getRoomState(roomId);
  saveBook(roomId, st.book?.entries || [], st.book?.meta || null);
  res.json({ ok: true });
});

// -------------------- AI STATUS (for UI / debugging) --------------------
// Returns what provider/model the server is actually using.
app.get("/api/ai/status", async (_req, res) => {
  try {
    const rulesProvider = getProviderForRole("rules");
    const narratorProvider = getProviderForRole("narrator");
    const bookProvider = getProviderForRole("book");
    const summaryProvider = getProviderForRole("summary");
    const titleProvider = getProviderForRole("title");

    const rulesBaseUrl = getBaseUrlForRole("rules", rulesProvider);
    const narratorBaseUrl = getBaseUrlForRole("narrator", narratorProvider);
    const bookBaseUrl = getBaseUrlForRole("book", bookProvider);

    const rulesModel = await getModelForRole("rules", rulesProvider);
    const narratorModel = await getModelForRole("narrator", narratorProvider);
    const bookModel = await getModelForRole("book", bookProvider);

    const usesOllama = [rulesProvider, narratorProvider, bookProvider, summaryProvider, titleProvider].some(p => normProvider(p) === "ollama");
    const tags = usesOllama ? await fetchOllamaTagsCached() : null;

    res.json({
      ok: true,
      effective: {
        rules_provider: normProvider(rulesProvider),
        rules_model: rulesModel,
        rules_base_url: rulesBaseUrl,
        narrator_provider: normProvider(narratorProvider),
        narrator_model: narratorModel,
        narrator_base_url: narratorBaseUrl,
        book_provider: normProvider(bookProvider),
        book_model: bookModel,
        book_base_url: bookBaseUrl,
      },
      configured: {
        llm_provider: String(process.env.LLM_PROVIDER || "").trim(),
        llm_base_url: String(process.env.LLM_BASE_URL || "").trim(),
        llm_model: String(process.env.LLM_MODEL || "").trim(),
        llm_provider_rules: String(process.env.LLM_PROVIDER_RULES || "").trim(),
        llm_provider_narrator: String(process.env.LLM_PROVIDER_NARRATOR || "").trim(),
        llm_provider_book: String(process.env.LLM_PROVIDER_BOOK || "").trim(),
        llm_model_rules: String(process.env.LLM_MODEL_RULES || process.env.LLM_RULES_MODEL || "").trim(),
        llm_model_narrator: String(process.env.LLM_MODEL_NARRATOR || process.env.LLM_NARRATOR_MODEL || "").trim(),
        llm_model_book: String(process.env.LLM_MODEL_BOOK || process.env.LLM_BOOK_MODEL || "").trim(),
        // legacy (still supported)
        narrator_provider_legacy: String(process.env.NARRATOR_PROVIDER || "").trim(),
        grok_model_legacy: String(process.env.GROK_MODEL || "").trim(),
        ollama_model_legacy: String(process.env.OLLAMA_MODEL || "").trim(),
        ollama_book_model_legacy: String(process.env.OLLAMA_BOOK_MODEL || "").trim(),
      },
      ollama: usesOllama ? {
        url: getOllamaUrl(),
        reachable: tags?.reachable === true,
        models: tags?.models || [],
        lastError: tags?.lastError || "",
      } : null
    });
  } catch (e) {
    res.json({ ok: false, error: String(e?.message || e || "unknown") });
  }
});

// -------------------- AI CAPABILITIES (keys present) --------------------
// Returns booleans only (never returns secrets) so the UI can show enabled/disabled options.
app.get("/api/ai/caps", (_req, res) => {
  const hasOpenAI = !!String(process.env.OPENAI_API_KEY || "").trim();
  const hasXai = !!String(process.env.XAI_API_KEY || process.env.GROK_API_KEY || "").trim();
  const hasGeneric = !!String(process.env.LLM_API_KEY || "").trim();
  res.json({
    ok: true,
    keys: {
      openai: hasOpenAI,
      xai: hasXai,
      generic: hasGeneric,
    },
    defaults: {
      openai_base_url: String(process.env.OPENAI_BASE_URL || "https://api.openai.com").trim(),
      xai_base_url: String(process.env.XAI_BASE_URL || "https://api.x.ai").trim(),
    }
  });
});

// -------------------- AI MODEL SETTER (simple dropdown UX) --------------------
// Allows the local UI to switch Ollama models without editing .env.
// Notes:
// - This updates process.env in-memory for this running server.
// - To make it persistent, the user can still edit server/.env (optional).
// - In multiplayer, the host machine/server is authoritative.
app.post("/api/ai/model", async (req, res) => {
  try {
    // Model picker is only meaningful for Ollama (it can list installed local models).
    // For hosted APIs, choose the model in server/.env.
    const rulesProvider = getProviderForRole("rules");
    if (normProvider(rulesProvider) !== "ollama") {
      return res.status(400).json({ ok: false, error: "Model switching is only supported when LLM_PROVIDER is ollama." });
    }

    const rawModel = String(req.body?.model || "").trim();
    const applyTo = String(req.body?.applyTo || "both").toLowerCase(); // main | book | both
    if (!rawModel) return res.status(400).json({ ok: false, error: "Missing model" });

    const tags = await fetchOllamaTagsCached();
    const installed = tags?.models || [];

    let chosen = rawModel;
    if (isAutoModel(rawModel)) {
      chosen = "auto";
    } else if (tags?.reachable) {
      // If reachable, resolve to an installed name when possible.
      const cfgNorm = normModelName(rawModel);
      const exact = installed.find(m => normModelName(m) === cfgNorm);
      const prefix = installed.find(m => normModelName(m).startsWith(cfgNorm));
      const fam = (!cfgNorm.includes(":")) ? installed.find(m => normModelName(m).startsWith(cfgNorm + ":")) : "";
      chosen = exact || prefix || fam || rawModel;
    }

    if (applyTo === "main" || applyTo === "both") process.env.OLLAMA_MODEL = chosen;
    if (applyTo === "book" || applyTo === "both") process.env.OLLAMA_BOOK_MODEL = chosen;

    // Persist to server/.env so the selection survives restarts.
    try {
      const envPath = path.resolve(__dirname, ".env");
      const existing = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";
      const lines = existing.split(/\r?\n/);
      const setLine = (key, val) => {
        const re = new RegExp(`^${key}=.*$`);
        const idx = lines.findIndex(l => re.test(l));
        const out = `${key}=${val}`;
        if (idx >= 0) lines[idx] = out;
        else lines.push(out);
      };
      if (applyTo === "main" || applyTo === "both") setLine("OLLAMA_MODEL", chosen);
      if (applyTo === "book" || applyTo === "both") setLine("OLLAMA_BOOK_MODEL", chosen);
      const cleaned = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
      fs.writeFileSync(envPath, cleaned, "utf8");
    } catch {}

    // Bust tags cache so status updates feel instant.
    OLLAMA_TAGS_CACHE.at = 0;

    res.json({ ok: true, applied: { model: chosen, applyTo } });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e?.message || e || "unknown") });
  }
});

// -------------------- NARRATOR PROVIDER SETTER (OpenAI / Grok / Ollama) --------------------
// Lets the web UI switch narrator backend without hand-editing server/.env.
// This only affects the NARRATOR role by design (ruleskeeper remains stable by default).
function persistEnvKeys(keyVals = {}) {
  try {
    const envPath = path.resolve(__dirname, ".env");
    const existing = fs.existsSync(envPath) ? fs.readFileSync(envPath, "utf8") : "";
    const lines = existing.split(/\r?\n/);
    const setLine = (key, val) => {
      const re = new RegExp(`^${key}=.*$`);
      const idx = lines.findIndex(l => re.test(l));
      const out = `${key}=${val ?? ""}`;
      if (idx >= 0) lines[idx] = out;
      else lines.push(out);
    };
    for (const [k, v] of Object.entries(keyVals || {})) setLine(String(k), String(v ?? ""));
    const cleaned = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
    fs.writeFileSync(envPath, cleaned, "utf8");
  } catch {}
}


// -------------------- Hosted model auto-selection --------------------
// When switching narrator provider in the UI, auto-pick a valid model from /v1/models
// so users don't accidentally send Ollama-style tags (e.g. gemma3:4b) to hosted APIs.
const MODELS_CACHE = new Map(); // key: `${baseUrl}|${hash(key)}`

function cacheKeyForModels(baseUrl, apiKey) {
  const u = String(baseUrl || "").toLowerCase();
  const k = String(apiKey || "");
  const h = crypto.createHash("sha256").update(k).digest("hex").slice(0, 16);
  return `${u}|${h}`;
}

async function fetchOpenAICompatModels(baseUrl, apiKey) {
  const url = String(baseUrl || "").replace(/\/$/, "");
  if (!url) return { ids: [], error: "missing baseUrl" };
  if (!apiKey) return { ids: [], error: "missing apiKey" };

  const key = cacheKeyForModels(url, apiKey);
  const now = Date.now();
  const hit = MODELS_CACHE.get(key);
  if (hit && (now - hit.at) < 5 * 60 * 1000) {
    return { ids: hit.ids || [], error: "" };
  }

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 12000);

  try {
    const resp = await fetch(`${url}/v1/models`, {
      method: "GET",
      headers: { "Authorization": `Bearer ${apiKey}` },
      signal: ac.signal,
    });
    const raw = await resp.text().catch(() => "");
    if (!resp.ok) return { ids: [], error: `HTTP ${resp.status}: ${raw.slice(0, 220)}` };

    let data = null;
    try { data = JSON.parse(raw); } catch { data = null; }
    const ids = Array.isArray(data?.data) ? data.data.map(m => String(m?.id || "").trim()).filter(Boolean) : [];

    MODELS_CACHE.set(key, { at: now, ids });
    return { ids, error: "" };
  } catch (e) {
    return { ids: [], error: String(e?.message || e || "unknown") };
  } finally {
    clearTimeout(timer);
  }
}

function looksLikeOllamaTag(model) {
  const m = String(model || "").trim();
  if (!m) return false;
  // Ollama tags almost always include a colon (family:tag or family:quant).
  if (m.includes(":")) return true;
  // Cheap heuristic: common local families.
  if (/^(gemma|llama|mistral|qwen|phi|deepseek|mixtral|yi|codellama)/i.test(m)) return true;
  return false;
}

function pickBestModel(ids, kind) {
  const arr = Array.isArray(ids) ? ids.filter(Boolean) : [];
  if (!arr.length) return "";

  const score = (id) => {
    const s = String(id || "").toLowerCase();
    let n = 0;

    if (kind === "xai") {
      if (s.includes("latest")) n += 100;
      if (s.includes("grok-2")) n += 80;
      if (s.startsWith("grok")) n += 40;
      if (s.includes("vision")) n -= 20;
      if (s.includes("audio")) n -= 30;
      if (s.includes("beta")) n -= 5;
      return n;
    }

    // OpenAI (best effort; models list is large and mixed-purpose)
    if (s.includes("gpt-4o-mini")) n += 120;
    else if (s.includes("gpt-4.1-mini")) n += 115;
    else if (s.includes("gpt-4o")) n += 110;
    else if (s.includes("gpt-4.1")) n += 105;
    else if (s.startsWith("gpt-4")) n += 95;
    else if (s.startsWith("gpt-3.5")) n += 50;

    if (/(whisper|tts|dall-e|embedding|realtime|audio|transcribe)/.test(s)) n -= 80;
    if (s.includes("vision")) n -= 20;

    return n;
  };

  let best = arr[0];
  let bestScore = score(best);

  for (const id of arr.slice(1)) {
    const sc = score(id);
    if (sc > bestScore) {
      best = id;
      bestScore = sc;
    }
  }

  return best;
}

// -------------------- End hosted model auto-selection --------------------

app.post("/api/ai/narrator", async (req, res) => {
  try {
    const choiceRaw = String(req.body?.provider || "").trim().toLowerCase();
    const modelRaw = String(req.body?.model || "").trim();

    const baseOpenAI = String(process.env.OPENAI_BASE_URL || "https://api.openai.com").trim() || "https://api.openai.com";
    const baseXai = String(process.env.XAI_BASE_URL || "https://api.x.ai").trim() || "https://api.x.ai";

    let provider = "ollama";
    let baseUrl = "";
    let model = modelRaw;

    if (!choiceRaw || choiceRaw === "ollama" || choiceRaw === "local") {
      provider = "ollama";
      baseUrl = "";
      // Model is handled by Ollama auto selection; leave role model blank.
      model = "";
      process.env.LLM_PROVIDER_NARRATOR = "ollama";
      process.env.LLM_BASE_URL_NARRATOR = "";
      process.env.LLM_MODEL_NARRATOR = "";
    } else if (choiceRaw === "openai") {
      provider = "openai_compat";
      baseUrl = baseOpenAI;

      // Let the UI omit the model: we auto-pick from /v1/models when possible.
      if (!model) model = String(process.env.LLM_MODEL_NARRATOR || process.env.LLM_MODEL || "").trim();

      const apiKey = getEnvAny(["OPENAI_API_KEY", "LLM_API_KEY"], "");
      const list = await fetchOpenAICompatModels(baseUrl, apiKey);

      // Replace Ollama tags (gemma3:4b) or unknown hosted models with a valid hosted model.
      if (!model || looksLikeOllamaTag(model) || (list.ids.length && !list.ids.includes(model))) {
        model = pickBestModel(list.ids, "openai") || "gpt-4o-mini";
      }

      if (!model) {
        return res.status(400).json({ ok: false, error: "Missing model and could not auto-detect one. Set LLM_MODEL_NARRATOR in server/.env." });
      }

      process.env.LLM_PROVIDER_NARRATOR = "openai_compat";
      process.env.LLM_BASE_URL_NARRATOR = baseUrl;
      process.env.LLM_MODEL_NARRATOR = model;
    } else if (choiceRaw === "grok" || choiceRaw === "xai") {
      provider = "openai_compat";
      baseUrl = baseXai;

      // Let the UI omit the model: we auto-pick from /v1/models when possible.
      if (!model) model = String(process.env.LLM_MODEL_NARRATOR || process.env.GROK_MODEL || "").trim();

      const apiKey = getEnvAny(["XAI_API_KEY", "GROK_API_KEY", "LLM_API_KEY"], "");
      const list = await fetchOpenAICompatModels(baseUrl, apiKey);

      // Replace Ollama tags (gemma3:4b) or unknown hosted models with a valid hosted model.
      if (!model || looksLikeOllamaTag(model) || (list.ids.length && !list.ids.includes(model))) {
        model = pickBestModel(list.ids, "xai") || "grok-2-latest";
      }

      if (!model) {
        return res.status(400).json({ ok: false, error: "Missing model and could not auto-detect one. Set LLM_MODEL_NARRATOR (or GROK_MODEL) in server/.env." });
      }

      process.env.LLM_PROVIDER_NARRATOR = "openai_compat";
      process.env.LLM_BASE_URL_NARRATOR = baseUrl;
      process.env.LLM_MODEL_NARRATOR = model;
    } else {
      return res.status(400).json({ ok: false, error: `Unknown provider: ${choiceRaw}` });
    }

    // Persist to server/.env so it survives restarts.
    persistEnvKeys({
      LLM_PROVIDER_NARRATOR: process.env.LLM_PROVIDER_NARRATOR,
      LLM_BASE_URL_NARRATOR: process.env.LLM_BASE_URL_NARRATOR,
      LLM_MODEL_NARRATOR: process.env.LLM_MODEL_NARRATOR,
    });

    res.json({
      ok: true,
      applied: {
        narrator_provider: normProvider(getProviderForRole("narrator")),
        narrator_base_url: getBaseUrlForRole("narrator", provider),
        narrator_model: await getModelForRole("narrator", provider),
      }
    });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e?.message || e || "unknown") });
  }
});

// -------------------- In-memory room state --------------------
const stateByRoom = Object.create(null);

const MIN_BEATS_PER_SCENE = Number(process.env.MIN_BEATS_PER_SCENE || 10);
const MIN_SCENES_PER_SESSION = Number(process.env.MIN_SCENES_PER_SESSION || 10);

// -------------------- Canon Map (continuous travel) --------------------
// Canon map image in web/assets/aetheryn_canon_map.png is 2048x1365 => aspect H/W ~ 0.6665
const CANON_MAP_ASPECT_HW = 1365 / 2048;
const MAP_WIDTH_MILES_DEFAULT = Number(process.env.MAP_WIDTH_MILES || 3000);


function extractTokenValue(tokens, prefix) {
  for (const t of (tokens || [])) {
    if (typeof t !== "string") continue;
    if (t.startsWith(prefix)) return t.slice(prefix.length);
  }
  return "";
}

function extractLoc(tokens) {
  const v = extractTokenValue(tokens, "loc:");
  return (v || "START").trim() || "START";
}


// -------------------- Compact prompt helpers (speed + memory) --------------------
function startsWithAnyPrefix(s, prefixes) {
  const t = String(s || "").toLowerCase();
  for (const p of (prefixes || [])) {
    const k = String(p || "").toLowerCase();
    if (k && t.startsWith(k)) return true;
  }
  return false;
}

function limitLines(lines, maxLines = 120) {
  const arr = Array.isArray(lines) ? lines.filter(Boolean) : [];
  if (!maxLines || maxLines <= 0) return arr;
  return arr.length <= maxLines ? arr : arr.slice(0, maxLines);
}

function filterTokensForSnapshot(tokens, { loc = "", actor = "", maxLines = 120 } = {}) {
  const tks = Array.isArray(tokens) ? tokens.map(t => String(t || "").trim()).filter(Boolean) : [];
  const L = String(loc || "").trim();
  const A = String(actor || "").trim();

  const always = ["mode:", "loc:", "time:", "clock:", "day:", "season:", "weather:", "flag:"];
  const partyish = ["party:", "hp:", "mp:", "stamina:", "stat:", "stats:", "eq:", "equip:", "rel:", "res:"];
  const invish = ["inv:"];
  const assetish = ["asset:", "stash:"];

  const picked = [];

  // Always-important tokens first
  for (const x of tks) {
    if (startsWithAnyPrefix(x, always) || startsWithAnyPrefix(x, partyish)) picked.push(x);
  }

  // Inventory (cap aggressively)
  const inv = tks.filter(x => startsWithAnyPrefix(x, invish));
  picked.push(...inv.slice(0, 24));

  // Assets: prefer assets at current location or owned by actor/party; else cap
  const assets = tks.filter(x => startsWithAnyPrefix(x, assetish));
  const atLoc = [];
  const owned = [];
  const other = [];
  for (const a of assets) {
    const low = a.toLowerCase();
    const hasLoc = L && low.includes(`|loc=${L.toLowerCase()}`);
    const hasOwner = A && low.includes(`|owner=${A.toLowerCase()}`);
    const isParty = low.includes("|owner=party");
    if (hasLoc) atLoc.push(a);
    else if (hasOwner || isParty) owned.push(a);
    else other.push(a);
  }
  picked.push(...atLoc.slice(0, 16));
  picked.push(...owned.slice(0, 16));
  picked.push(...other.slice(0, 12));

  // De-dupe (keep first occurrence)
  const seen = new Set();
  const dedup = [];
  for (const p of picked) {
    const k = p.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    dedup.push(p);
  }

  return limitLines(dedup, maxLines);
}

function getCompactContinuity(roomId, { actor = "" } = {}) {
  const st = getRoomState(roomId);
  const tokens = Array.isArray(st?.canon?.tokens) ? st.canon.tokens : [];
  const loc = extractLoc(tokens);
  const mem = st?.memory || {};
  const lastNarr = getLastNarrationSnippet(roomId, Number(process.env.NARR_LAST_CHARS || 900));
  const snapshotTokens = filterTokensForSnapshot(tokens, { loc, actor, maxLines: Number(process.env.SNAPSHOT_MAX_LINES || 120) });

  return {
    loc,
    snapshotTokens,
    scene_summary: String(mem.scene_summary || "").trim(),
    session_summary: String(mem.session_summary || "").trim(),
    recent_beat_summaries: Array.isArray(mem.beat_summaries) ? mem.beat_summaries.slice(-Number(process.env.RECENT_BEATS_K || 8)) : [],
    last_narration_snippet: String(lastNarr || "").trim()
  };
}

// -------------------- Summary memory (fast continuity, optional LLM compression) --------------------
function ensureMemory(st) {
  if (!st.memory || typeof st.memory !== "object") {
    st.memory = {
      scene_summary: "",
      session_summary: "",
      beat_summaries: [],
      beats_since_summary: 0,
      summarizing: false,
      last_sceneNo: 0,
      last_chapterNo: 0,
    };
  }
  if (!Array.isArray(st.memory.beat_summaries)) st.memory.beat_summaries = [];
  if (!Number.isFinite(Number(st.memory.beats_since_summary))) st.memory.beats_since_summary = 0;
  return st.memory;
}

function pushBeatSummary(roomId, beatSummary) {
  const st = getRoomState(roomId);
  const mem = ensureMemory(st);
  const bs = String(beatSummary || "").trim();
  if (!bs) return;

  mem.beat_summaries.push(bs);
  if (mem.beat_summaries.length > 40) mem.beat_summaries = mem.beat_summaries.slice(-40);
  mem.beats_since_summary = Number(mem.beats_since_summary || 0) + 1;

  // Cheap rolling continuity (no extra model calls)
  if (!mem.scene_summary) mem.scene_summary = bs;
  else {
    const joined = (mem.scene_summary + " " + bs).trim();
    mem.scene_summary = joined.length > 2200 ? joined.slice(joined.length - 2200) : joined;
  }

  saveRoomStateFile(roomId);
}

function rollupSceneOnSceneAdvance(roomId) {
  const st = getRoomState(roomId);
  const mem = ensureMemory(st);
  const meta = st.book?.meta || {};
  const sceneNo = Number(meta.sceneNo || 0);
  const chapNo = Number(meta.chapterNo || 0);

  // Detect scene/chapter change and roll current scene summary into session summary
  const changed = (sceneNo && mem.last_sceneNo && sceneNo !== mem.last_sceneNo) || (chapNo && mem.last_chapterNo && chapNo !== mem.last_chapterNo);
  if (!changed) {
    mem.last_sceneNo = sceneNo || mem.last_sceneNo;
    mem.last_chapterNo = chapNo || mem.last_chapterNo;
    return;
  }

  const label = mem.last_sceneNo ? `Scene ${mem.last_sceneNo}` : "Previous scene";
  const s = String(mem.scene_summary || "").trim();
  if (s) {
    const chunk = `${label}: ${s}`;
    mem.session_summary = (mem.session_summary ? (mem.session_summary + "\n\n" + chunk) : chunk).trim();
    if (mem.session_summary.length > 5000) mem.session_summary = mem.session_summary.slice(mem.session_summary.length - 5000);
  }

  // Reset scene summary window
  mem.scene_summary = "";
  mem.beat_summaries = [];
  mem.beats_since_summary = 0;
  mem.last_sceneNo = sceneNo || mem.last_sceneNo;
  mem.last_chapterNo = chapNo || mem.last_chapterNo;

  saveRoomStateFile(roomId);
}

async function callOllamaForSceneSummary({ roomId, continuity, beatWindow }) {

  const system = `
You are AETHERYN_SUMMARY_SCRIBE.
Write a compact, factual continuity summary for the CURRENT SCENE only.

RULES:
- Facts only. Do not invent items, characters, locations, or outcomes.
- 120–220 words.
- Use in-world language. No UI talk. No "choices".
- If details are missing, be conservative and general.
- Output plain text only.
`.trim();

  const user = `
STATE_SNAPSHOT_TOKENS:
${(continuity?.snapshotTokens || []).join("\n")}

EXISTING_SCENE_SUMMARY (may be empty):
${continuity?.scene_summary || "(empty)"}

RECENT_BEAT_SUMMARIES:
${(beatWindow || []).map((b, i) => `${i + 1}) ${b}`).join("\n")}
`.trim();

  const out = await callLLMRole("summary", {
    messages: [
      { role: "system", content: system },
      { role: "user", content: user }
    ],
    temperature: Number(process.env.SUMMARY_TEMPERATURE || 0.2),
    maxTokens: Number(process.env.SUMMARY_MAX_TOKENS || 260),
    ollamaOptions: {
      num_ctx: Number(process.env.SUMMARY_NUM_CTX || 4096),
      top_k: Number(process.env.OLLAMA_TOP_K || 40),
      top_p: Number(process.env.OLLAMA_TOP_P || 0.9),
      repeat_last_n: Number(process.env.OLLAMA_REPEAT_LAST_N || 128),
      repeat_penalty: Number(process.env.OLLAMA_REPEAT_PENALTY || 1.12),
    }
  });

  return String(out || "").trim();
}

function maybeSummarizeSceneAsync(roomId) {
  const st = getRoomState(roomId);
  const mem = ensureMemory(st);

  const enabled = String(process.env.ENABLE_SUMMARY_COMPRESSION || "on").toLowerCase() !== "off";
  const every = Number(process.env.SUMMARY_EVERY_BEATS || 10);
  const windowN = Number(process.env.SUMMARY_WINDOW_BEATS || 12);

  if (!enabled) return;
  if (mem.summarizing) return;
  if (Number(mem.beats_since_summary || 0) < every) return;

  const beatWindow = Array.isArray(mem.beat_summaries) ? mem.beat_summaries.slice(-windowN) : [];
  if (beatWindow.length < Math.min(6, windowN)) return;

  mem.summarizing = true;
  mem.beats_since_summary = 0;

  const continuity = getCompactContinuity(roomId, { actor: actorName || '' });

  // Run asynchronously so it doesn't slow the player's turn.
  (async () => {
    try {
      const out = await callOllamaForSceneSummary({ roomId, continuity, beatWindow });
      if (out) {
        mem.scene_summary = out;
        // Keep beat window for short-term recall, but don't let it balloon
        mem.beat_summaries = beatWindow.slice(-windowN);
      }
    } catch {
      // If it fails, keep cheap rolling summary.
    } finally {
      mem.summarizing = false;
      saveRoomStateFile(roomId);
    }
  })();
}


function normalizeBookMeta(meta, entries) {
  const m = (meta && typeof meta === "object") ? meta : {};
  const chapterNo = Number(m.chapterNo || 0);
  const chapterOpen = (typeof m.chapterOpen === "boolean") ? m.chapterOpen : ((entries && entries.length > 0) ? true : false);

  const chapterStartIndex = Number.isFinite(Number(m.chapterStartIndex)) ? Number(m.chapterStartIndex) : 0;
  const sceneNo = Number(m.sceneNo || (chapterOpen ? 1 : 0));
  const beatsInScene = Number(m.beatsInScene || 0);
  const scenesInSession = Number(m.scenesInSession || (chapterOpen ? 1 : 0));
  const sceneBreakRequested = !!m.sceneBreakRequested;
  const lastLoc = String(m.lastLoc || "START");

  return {
    chapterNo,
    chapterOpen,
    chapterStartIndex,
    sceneNo,
    beatsInScene,
    scenesInSession,
    sceneBreakRequested,
    lastLoc,
  };
}

function emitBookMeta(roomId) {
  try {
    const st = getRoomState(roomId);
    io.to(roomId).emit("book_meta", { roomId, meta: st.book?.meta || null });
  } catch {}
}

function ensureChapterOpen(roomId) {
  const st = getRoomState(roomId);
  if (!st.book) st.book = { entries: [], meta: normalizeBookMeta(null, []) };
  if (!st.book.meta) st.book.meta = normalizeBookMeta(null, st.book.entries);

  if (st.book.meta.chapterOpen) return;

  const nextChapter = Number(st.book.meta.chapterNo || 0) + 1;
  st.book.meta.chapterNo = nextChapter;
  st.book.meta.chapterOpen = true;
  st.book.meta.sceneNo = 1;
  st.book.meta.beatsInScene = 0;
  st.book.meta.scenesInSession = 1;
  st.book.meta.sceneBreakRequested = false;
  st.book.meta.lastLoc = extractLoc(st.canon.tokens);
  st.book.meta.chapterStartIndex = st.book.entries.length;

  appendBookEntry(roomId, { kind: "chapter_start", text: `Chapter ${nextChapter}` });
  appendBookEntry(roomId, { kind: "scene_header", text: `— Scene 1 —` });

  saveBook(roomId, st.book.entries, st.book.meta);
  emitBookMeta(roomId);
}

function requestSceneBreak(roomId) {
  const st = getRoomState(roomId);
  ensureChapterOpen(roomId);
  st.book.meta.sceneBreakRequested = true;
  tryAdvanceScene(roomId);
  saveBook(roomId, st.book.entries, st.book.meta);
  emitBookMeta(roomId);
}

function autosaveFlagOn(tokens) {
  const low = (tokens || []).map(t => String(t || '').trim().toLowerCase());
  return low.includes('flag:autosave=on') || low.includes('flag:autosave=1') || low.includes('flag:autosave=true');
}

function autosaveMaybe(roomId, why = "") {
  try {
    const st = getRoomState(roomId);
    if (!autosaveFlagOn(st.canon.tokens)) return;
    const sceneNo = Number(st.book?.meta?.sceneNo || 0);
    if (!sceneNo) return;

    // Canon: autosave at the end of every even-numbered scene.
    if (sceneNo % 2 !== 0) return;

    saveRoomStateFile(roomId);
    try { saveBook(roomId, st.book?.entries || [], st.book?.meta || null); } catch {}
    // Low-noise UX: one line, no spam.
    try { io.to(roomId).emit("system", `Autosaved (Scene ${sceneNo}${why ? `: ${why}` : ""}).`); } catch {}
  } catch {}
}


function tryAdvanceScene(roomId) {
  const st = getRoomState(roomId);
  if (!st.book?.meta?.chapterOpen) return;
  const meta = st.book.meta;

  if (meta.sceneBreakRequested && meta.beatsInScene >= MIN_BEATS_PER_SCENE) {
    meta.sceneNo = Number(meta.sceneNo || 1) + 1;
    meta.scenesInSession = Number(meta.scenesInSession || 1) + 1;
    meta.beatsInScene = 0;
    meta.sceneBreakRequested = false;
    appendBookEntry(roomId, { kind: "scene_header", text: `— Scene ${meta.sceneNo} —` });
    autosaveMaybe(roomId, "scene transition");
  }
}

function onBeatComplete(roomId, canonTokens) {
  const st = getRoomState(roomId);
  if (!st.book?.meta?.chapterOpen) return;

  const meta = st.book.meta;
  meta.beatsInScene = Number(meta.beatsInScene || 0) + 1;

  const newLoc = extractLoc(canonTokens || st.canon.tokens);
  if (newLoc && newLoc !== meta.lastLoc) {
    meta.sceneBreakRequested = true;
    meta.lastLoc = newLoc;
  }

  tryAdvanceScene(roomId);

  saveBook(roomId, st.book.entries, meta);
  emitBookMeta(roomId);
}

function getChapterTextExcerpt(roomId, maxChars = 18000) {
  const st = getRoomState(roomId);
  const meta = st.book?.meta || {};
  const startIdx = Number.isFinite(Number(meta.chapterStartIndex)) ? Number(meta.chapterStartIndex) : 0;
  const entries = (st.book?.entries || []).slice(startIdx);
  const txt = renderBookText(entries);

  if (txt.length <= maxChars) return txt.trim();

  const head = txt.slice(0, Math.min(4000, txt.length));
  const tail = txt.slice(Math.max(0, txt.length - (maxChars - 500)));
  return (head + "\n\n…\n\n" + tail).trim();
}

async function callOllamaForChapterTitle({ roomId, chapterNo, chapterText }) {

  const system = `
You are AETHERYN_CHAPTER_TITLER.
Generate a short, evocative chapter title based ONLY on what happened.
RULES:
- Output ONLY the title text. No quotes. No numbering. No punctuation required.
- 2–8 words. Dark-fantasy tone. Specific > vague.
- Do not invent new events. Do not spoil beyond what is included.
`;

  const user = `
CHAPTER_NUMBER: ${chapterNo}
CHAPTER_TEXT (excerpt):
${chapterText}
`;

  const outRaw = await callLLMRole("title", {
    messages: [
      { role: "system", content: system },
      { role: "user", content: user }
    ],
    temperature: Number(process.env.BOOK_TITLE_TEMPERATURE || 0.7),
    maxTokens: 40,
    ollamaOptions: {
      num_ctx: Number(process.env.OLLAMA_NUM_CTX_TITLE || process.env.OLLAMA_NUM_CTX || 4096),
      repeat_last_n: Number(process.env.OLLAMA_REPEAT_LAST_N || 256),
      repeat_penalty: Number(process.env.OLLAMA_REPEAT_PENALTY || 1.15),
      top_k: Number(process.env.OLLAMA_TOP_K || 40),
      top_p: Number(process.env.OLLAMA_TOP_P || 0.9),
    }
  });

  const out = String(outRaw ?? "").trim().replace(/\s+/g, " ");
  return out.slice(0, 80);
}

async function endSessionAndTitleChapter(roomId) {
  const st = getRoomState(roomId);
  ensureChapterOpen(roomId);

  const meta = st.book.meta;
  const chapterNo = Number(meta.chapterNo || 1);

  if (meta.scenesInSession < MIN_SCENES_PER_SESSION) {
    throw new Error(`Session is too short: need at least ${MIN_SCENES_PER_SESSION} scenes before ending (currently ${meta.scenesInSession}).`);
  }
  if (meta.beatsInScene < MIN_BEATS_PER_SCENE) {
    throw new Error(`Current scene is too short: need at least ${MIN_BEATS_PER_SCENE} beats in the final scene before ending (currently ${meta.beatsInScene}).`);
  }

  const excerpt = getChapterTextExcerpt(roomId, 18000);
  let title = "";
  try {
    title = await callOllamaForChapterTitle({ roomId, chapterNo, chapterText: excerpt });
  } catch {
    title = "Untitled";
  }

  appendBookEntry(roomId, { kind: "chapter_title", text: `Chapter ${chapterNo}: ${title}` });

  meta.chapterOpen = false;
  meta.sceneBreakRequested = false;
  saveBook(roomId, st.book.entries, meta);
  emitBookMeta(roomId);

  return { chapterNo, title };
}

function getRoomState(roomId) {
  if (!stateByRoom[roomId]) {
    const loaded = loadBookData(roomId);
    const entries = loaded?.entries || [];
    const meta = normalizeBookMeta(loaded?.meta, entries);
    stateByRoom[roomId] = {
      // Multiplayer quality-of-life: rooms begin in a neutral lobby state.
      // Host starts the actual game when everyone is connected.
      // (Solo rooms are forced into INTAKE on join.)
      canon: { tokens: ["loc:START", "flag:autosave=on", "mode:LOBBY"] },
      lastChoices: [],
      ooc: [],
      pendingPurchases: [],
      pendingLoot: [],
      deliveries: [],
      hostSocketId: null,
      // Incremented each time a room goes LOBBY -> INTAKE.
      // Used by clients to avoid stale "I already submitted intake" state when reusing a room code.
      runId: 0,
      intakeGlobal: null,
      intakePlayers: Object.create(null),
      intakeCompleted: false,
      memory: {
        // Compact continuity memory (keeps prompts small)
        scene_summary: "",
        session_summary: "",
        beat_summaries: [],
        beats_since_summary: 0,
        summarizing: false,
        last_sceneNo: Number(meta?.sceneNo || 0),
        last_chapterNo: Number(meta?.chapterNo || 0),
      },
      book: {
        entries,
        meta
      }
    };
// Load persisted tokens/summaries across restarts (if present).
const persisted = loadRoomStateFile(roomId);
if (persisted) {
  if (Array.isArray(persisted.canon_tokens) && persisted.canon_tokens.length) {
    stateByRoom[roomId].canon.tokens = persisted.canon_tokens;
  }
  if (persisted.memory && typeof persisted.memory === "object") {
    stateByRoom[roomId].memory = { ...stateByRoom[roomId].memory, ...persisted.memory };
  }
  if (Array.isArray(persisted.lastChoices)) stateByRoom[roomId].lastChoices = persisted.lastChoices;
  if (Array.isArray(persisted.pendingPurchases)) stateByRoom[roomId].pendingPurchases = persisted.pendingPurchases;
  if (Array.isArray(persisted.pendingLoot)) stateByRoom[roomId].pendingLoot = persisted.pendingLoot;
  if (Array.isArray(persisted.ooc)) stateByRoom[roomId].ooc = persisted.ooc;
  if (persisted.intakeGlobal) stateByRoom[roomId].intakeGlobal = persisted.intakeGlobal;
  if (persisted.intakeCompleted) stateByRoom[roomId].intakeCompleted = true;
  if (Number.isFinite(persisted.runId) && Number(persisted.runId) > 0) stateByRoom[roomId].runId = Number(persisted.runId) || 0;
  if (Array.isArray(persisted.playerCharNames) && persisted.playerCharNames.length) stateByRoom[roomId].playerCharNames = persisted.playerCharNames;
  if (persisted.statsLocks && typeof persisted.statsLocks === "object") stateByRoom[roomId]._statsLocks = persisted.statsLocks;
  if (persisted.statsPending && typeof persisted.statsPending === "object") stateByRoom[roomId]._statsPending = persisted.statsPending;
  if (Array.isArray(persisted.deliveries)) stateByRoom[roomId].deliveries = persisted.deliveries;
  if (persisted.prologueDelivered) stateByRoom[roomId]._prologueDelivered = true;
}


// Normalize any legacy/packed tokens for HUD reliability (especially vitals).
try {
  const before = stateByRoom[roomId].canon.tokens;
  const after0 = normalizeCanonTokensForCompat(before);
  const after = ensureWorldClock(ensureXY(after0), roomId);
  stateByRoom[roomId].canon.tokens = after;
  // Persist the normalized form so future restarts are clean.
  if (JSON.stringify(before) !== JSON.stringify(after)) {
    try { saveRoomStateFile(roomId); } catch {}
  }
} catch {}


  }
  return stateByRoom[roomId];
}

// -------------------- Token helpers (server-side authority) --------------------

// Back-compat + safety: some older saves (or buggy dumps) may pack multiple protected tokens
// into one comma-separated line, e.g. "hp:cur=8, mp:cur=0, stamina:cur=0".
// We normalize those into separate tokens and standardize meters where possible.
function normalizeCanonTokensForCompat(tokens) {
  const arr = Array.isArray(tokens) ? tokens : [];

  const allowSplit = new Set([
    'loc','time','clock','day','pos','year','doy','season','weather','region','wxday','wxreg',
    'hp','health','mp','mana','aether','stamina','stam',
    'party','res','inv','eq','equip','stash','asset','pc','cfg','mode','flag'
  ]);

  const splitIfPacked = (line) => {
    const s = String(line || '').trim();
    if (!s || !s.includes(',')) return [s];

    const matches = Array.from(s.matchAll(/(?:^|,)\s*([A-Za-z][A-Za-z0-9_-]*)\s*[:=]/g));
    if (matches.length <= 1) return [s];

    const keys = matches.map(m => String(m[1] || '').toLowerCase());
    if (!keys.every(k => allowSplit.has(k))) return [s];

    const parts = s.split(',').map(p => p.trim()).filter(Boolean);
    return parts.length ? parts : [s];
  };

  const normalizeMeter = (line) => {
    const s = String(line || '').trim();
    const m = s.match(/^\s*(hp|mp|stamina|stam)\s*[:=]\s*(.+)$/i);
    if (!m) return s;

    const rawKey = String(m[1] || '').toLowerCase();
    const key = rawKey === 'stam' ? 'stamina' : rawKey;
    const body = String(m[2] || '').trim();

    // Already canonical ratio.
    const rm = body.match(/^(\d+)\s*\/\s*(\d+)$/);
    if (rm) return `${key}:${rm[1]}/${rm[2]}`;

    // cur/max forms.
    const curM = body.match(/cur\s*=\s*(\d+)/i);
    const maxM = body.match(/max\s*=\s*(\d+)/i);
    if (curM && maxM) return `${key}:${curM[1]}/${maxM[1]}`;
    if (curM) return `${key}:${curM[1]}`;

    // Plain number.
    const nm = body.match(/^(\d+)$/);
    if (nm) return `${key}:${nm[1]}`;

    return `${key}:${body}`;
  };

  const out = [];
  for (const t of arr) {
    for (const part of splitIfPacked(t)) {
      out.push(normalizeMeter(part));
    }
  }
  return out;
}

function tokenStartsWithAny(t, prefixes) {
  const s = String(t || "").toLowerCase();
  for (const p of (prefixes || [])) {
    const k = String(p || "").toLowerCase();
    if (k && s.startsWith(k)) return true;
  }
  return false;
}

function preserveProtectedTokens(prevTokens, nextTokens, protectedPrefixes) {
  const prev = Array.isArray(prevTokens) ? prevTokens : [];
  const next = Array.isArray(nextTokens) ? nextTokens : [];
  const prot = prev.filter(t => tokenStartsWithAny(t, protectedPrefixes));
  const stripped = next.filter(t => !tokenStartsWithAny(t, protectedPrefixes));

  // De-dupe protected tokens (keep last occurrence from prev)
  const seen = new Set();
  const protDedup = [];
  for (let i = prot.length - 1; i >= 0; i--) {
    const k = String(prot[i] || "").trim();
    if (!k) continue;
    const low = k.toLowerCase();
    if (seen.has(low)) continue;
    seen.add(low);
    protDedup.push(k);
  }
  protDedup.reverse();

  return stripped.concat(protDedup);
}


// -------------------- Anti-cheat delta guards (code-authoritative gains) --------------------
// Principle: Players may NOT create value from text.
// Non-host turns are allowed to spend/consume/equip, but any *gains* (new items, increased quantities,
// increased currency) must come from host approval or explicit server-side systems.
function parseResMap(tokens) {
  const out = new Map();
  for (const t of (tokens || [])) {
    const s = String(t || "").trim();
    if (!s.toLowerCase().startsWith("res:")) continue;
    const body = s.slice(4).trim();
    const m = body.match(/^([^=]+)=(\d+)$/);
    if (!m) continue;
    out.set(String(m[1] || "").trim().toLowerCase(), Number(m[2]) || 0);
  }
  return out;
}

function parseInvMap(tokens) {
  const out = new Map();
  for (const t of (tokens || [])) {
    const s = String(t || "").trim();
    if (!s.toLowerCase().startsWith("inv:")) continue;
    // inv:Item=Qty
    const body = s.slice(4).trim();
    const m = body.match(/^([^=]+)=(\d+)$/);
    if (!m) continue;
    out.set(String(m[1] || "").trim().toLowerCase(), Number(m[2]) || 0);
  }
  return out;
}


// --- Additional code-authoritative trackers: stash + equipment ---
// Stash is attached to a specific house asset.
// Canon token format (preferred):
//   stash:<ASSET_ID>:Item=Qty;Other=Qty
// Legacy tolerance:
//   stash:Item=Qty  (treated as assetId="__legacy")
function parseStashByAsset(tokens) {
  const by = new Map(); // assetIdRaw (case preserved) -> Map(itemKey -> { name, qty })

  const findAssetKey = (assetIdRaw) => {
    const want = String(assetIdRaw || "").trim();
    if (!want) return "";
    const low = want.toLowerCase();
    for (const k of by.keys()) {
      if (String(k).toLowerCase() === low) return k;
    }
    return want;
  };

  const ensure = (assetIdRaw) => {
    const key = findAssetKey(assetIdRaw);
    if (!key) return null;
    if (!by.has(key)) by.set(key, new Map());
    return by.get(key);
  };

  for (const t of (tokens || [])) {
    const s = String(t || "").trim();
    const low = s.toLowerCase();
    if (!(low.startsWith("stash:") || low.startsWith("stash="))) continue;

    // split prefix, keep rest verbatim
    const body = s.split(/[:=]/).slice(1).join(":").trim();
    if (!body) continue;

    // Preferred: <assetId>:<items...>
    const mm = body.match(/^([^:|]+)\s*[:|]\s*(.+)$/);
    if (mm) {
      const assetId = String(mm[1] || "").trim();
      const rest = String(mm[2] || "").trim();
      if (!assetId || !rest) continue;
      const amap = ensure(assetId);
      if (!amap) continue;

      const parts = rest
        .replace(/^\[|\]$/g, "")
        .split(/\s*[;|,]+\s*/)
        .map(x => String(x || "").trim())
        .filter(Boolean);

      for (const p of parts) {
        const m = p.match(/^(.+?)\s*=\s*(\d+)$/);
        const nm = String((m ? m[1] : p) || "").trim();
        const qty = m ? (Number(m[2]) || 0) : 1;
        if (!nm) continue;
        const key = nm.toLowerCase();
        const prev = amap.get(key);
        amap.set(key, { name: prev?.name || nm, qty: (prev?.qty || 0) + Math.max(0, Math.floor(qty)) });
      }
      continue;
    }

    // Legacy: Item=Qty
    const m = body.match(/^([^=]+)=(\d+)$/);
    if (!m) continue;
    const nm = String(m[1] || "").trim();
    const qty = Number(m[2]) || 0;
    if (!nm) continue;
    const amap = ensure("__legacy");
    if (!amap) continue;
    const key = nm.toLowerCase();
    const prev = amap.get(key);
    amap.set(key, { name: prev?.name || nm, qty: (prev?.qty || 0) + Math.max(0, Math.floor(qty)) });
  }

  return by;
}

function stashTotalsFromByAsset(byAsset) {
  const totals = new Map(); // itemKey -> qtyTotal
  for (const amap of (byAsset?.values?.() || [])) {
    for (const [k, v] of amap.entries()) {
      const qty = Math.max(0, Math.floor(Number(v?.qty) || 0));
      if (qty <= 0) continue;
      totals.set(k, (totals.get(k) || 0) + qty);
    }
  }
  return totals;
}

function removeStashItemEverywhere(byAsset, itemKeyLower) {
  for (const amap of (byAsset?.values?.() || [])) {
    amap.delete(itemKeyLower);
  }
}

function reduceStashItem(byAsset, itemKeyLower, amount) {
  let remaining = Math.max(0, Math.floor(Number(amount) || 0));
  if (remaining <= 0) return 0;

  // deterministic order
  const assetIds = Array.from(byAsset.keys()).sort((a, b) => String(a).toLowerCase().localeCompare(String(b).toLowerCase()));
  for (const aid of assetIds) {
    const amap = byAsset.get(aid);
    if (!amap) continue;
    const cur = Math.max(0, Math.floor(Number(amap.get(itemKeyLower)?.qty) || 0));
    if (cur <= 0) continue;
    const take = Math.min(remaining, cur);
    const next = cur - take;
    if (next <= 0) amap.delete(itemKeyLower);
    else amap.set(itemKeyLower, { name: amap.get(itemKeyLower)?.name || itemKeyLower, qty: next });
    remaining -= take;
    if (remaining <= 0) break;
  }

  return remaining;
}

function rebuildStashTokens(tokens, stashByAsset) {
  const out = [];
  // Remove any existing stash tokens
  for (const t of (tokens || [])) {
    const s = String(t || "").trim();
    const low = s.toLowerCase();
    if (low.startsWith("stash:") || low.startsWith("stash=")) continue;
    out.push(s);
  }

  const by = stashByAsset instanceof Map ? stashByAsset : new Map();
  for (const [assetIdRaw, amap] of by.entries()) {
    const items = [];
    for (const [k, v] of amap.entries()) {
      const qty = Math.max(0, Math.floor(Number(v?.qty) || 0));
      if (qty <= 0) continue;
      const nm = String(v?.name || k || "").trim() || k;
      items.push({ k, nm, qty });
    }
    if (!items.length) continue;

    items.sort((a, b) => String(a.nm).localeCompare(String(b.nm)));
    const list = items.map(it => `${it.nm}=${it.qty}`).join(";");

    if (String(assetIdRaw) === "__legacy") {
      // legacy storage
      for (const it of items) out.push(`stash:${it.nm}=${it.qty}`);
    } else {
      out.push(`stash:${assetIdRaw}:${list}`);
    }
  }

  return out;
}

function parseEqMap(tokens) {
  const out = new Map();
  for (const t of (tokens || [])) {
    const s = String(t || "").trim();
    const low = s.toLowerCase();
    let body = "";
    if (low.startsWith("eq:")) body = s.slice(3).trim();
    else if (low.startsWith("equip:")) body = s.slice(6).trim();
    else continue;
    const m = body.match(/^([^=]+)=(.+)$/);
    if (!m) continue;
    const slot = String(m[1] || "").trim().toLowerCase();
    const item = String(m[2] || "").trim();
    if (!slot) continue;
    out.set(slot, item);
  }
  return out;
}

function rebuildEqTokens(tokens, eqMap) {
  const out = [];
  for (const t of (tokens || [])) {
    const s = String(t || "").trim();
    const low = s.toLowerCase();
    if (low.startsWith("eq:") || low.startsWith("equip:")) continue;
    out.push(s);
  }
  for (const [slot, item] of eqMap.entries()) {
    const v = String(item || "").trim();
    if (!v) continue;
    out.push(`eq:${slot}=${v}`);
  }
  return out;
}


// -------------------- Code-authoritative mechanics ops --------------------
// The rulekeeper may propose ops[], but only the server applies them.

function _toInt(v, fallback = 0) {
  const n = Number.parseInt(String(v ?? '').trim(), 10);
  return Number.isFinite(n) ? n : fallback;
}

function _findTokenIndex(tokens, key) {
  const k = String(key || '').toLowerCase();
  for (let i = 0; i < (tokens || []).length; i++) {
    const s = String(tokens[i] || '').trim();
    const low = s.toLowerCase();
    if (low.startsWith(k + ':') || low.startsWith(k + '=')) return i;
  }
  return -1;
}

function _removeTokenFamily(tokens, key) {
  const k = String(key || '').toLowerCase();
  const out = [];
  for (const t of (tokens || [])) {
    const s = String(t || '').trim();
    const low = s.toLowerCase();
    if (low.startsWith(k + ':') || low.startsWith(k + '=')) continue;
    out.push(s);
  }
  return out;
}

function _upsertToken(tokens, key, value) {
  const out = Array.isArray(tokens) ? [...tokens] : [];
  const idx = _findTokenIndex(out, key);
  const v = String(value ?? '').trim();
  const tok = `${key}:${v}`;
  if (idx >= 0) out[idx] = tok;
  else out.push(tok);
  return out;
}

function setLoc(tokens, locRaw) {
  const loc = sanitizeTokenField(locRaw, 80) || 'START';
  let out = _removeTokenFamily(tokens, 'loc');
  out.push(`loc:${loc}`);
  return out;
}

function clamp01(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.min(1, Math.max(0, n));
}

function parseXY(tokens) {
  const idx = _findTokenIndex(tokens, "xy");
  if (idx < 0) return null;
  const raw = String((tokens || [])[idx] || "");
  const s = raw.includes(":") ? raw.split(":", 2)[1] : (raw.includes("=") ? raw.split("=", 2)[1] : "");
  const parts = String(s || "").split(",").map(x => x.trim()).filter(Boolean);
  if (parts.length < 2) return null;
  const x = clamp01(parseFloat(parts[0]));
  const y = clamp01(parseFloat(parts[1]));
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

function setXY(tokens, x, y) {
  const xx = clamp01(x);
  const yy = clamp01(y);
  let out = _removeTokenFamily(tokens, "xy");
  out.push(`xy:${xx.toFixed(4)},${yy.toFixed(4)}`);
  return out;
}

function ensureXY(tokens) {
  let out = Array.isArray(tokens) ? [...tokens] : [];
  const cur = parseXY(out);
  if (!cur) out = setXY(out, 0.5, 0.5);
  return out;
}

function mapDistanceMilesServer(from, to, mapWidthMiles) {
  const f = from || { x: 0.5, y: 0.5 };
  const t = to || { x: 0.5, y: 0.5 };
  const w = Number(mapWidthMiles || MAP_WIDTH_MILES_DEFAULT || 3000);
  const dx = (t.x - f.x) * w;
  const dy = (t.y - f.y) * w * CANON_MAP_ASPECT_HW;
  const d = Math.hypot(dx, dy);
  return Number.isFinite(d) ? d : 0;
}

function parseClock(tokens) {
  const idx = _findTokenIndex(tokens, 'clock');
  if (idx < 0) return null;
  const raw = String(tokens[idx] || '').split(/[:=]/).slice(1).join(':').trim();
  const m = raw.match(/^(\d{1,2})\s*:\s*(\d{1,2})$/);
  if (!m) return null;
  const hh = Math.max(0, Math.min(23, _toInt(m[1], 0)));
  const mm = Math.max(0, Math.min(59, _toInt(m[2], 0)));
  return { hh, mm };
}

function parseDay(tokens) {
  const idx = _findTokenIndex(tokens, 'day');
  if (idx < 0) return null;
  const raw = String(tokens[idx] || '').split(/[:=]/).slice(1).join(':').trim();
  const n = _toInt(raw, NaN);
  return Number.isFinite(n) ? Math.max(1, n) : null;
}

function setClock(tokens, hh, mm) {
  const H = Math.max(0, Math.min(23, _toInt(hh, 0)));
  const M = Math.max(0, Math.min(59, _toInt(mm, 0)));
  const val = `${String(H).padStart(2, '0')}:${String(M).padStart(2, '0')}`;
  let out = _removeTokenFamily(tokens, 'clock');
  out.push(`clock:${val}`);
  return out;
}

function setDay(tokens, day) {
  const d = Math.max(1, _toInt(day, 1));
  let out = _removeTokenFamily(tokens, 'day');
  out.push(`day:${d}`);
  return out;
}

function ensureTime(tokens) {
  let out = Array.isArray(tokens) ? [...tokens] : [];
  const d = parseDay(out);
  const c = parseClock(out);
  if (!d) out = setDay(out, 1);
  if (!c) out = setClock(out, 8, 0);
  return out;
}

function advanceTime(tokens, minutes) {
  let out = ensureTime(tokens);
  const c = parseClock(out) || { hh: 8, mm: 0 };
  const d = parseDay(out) || 1;
  const add = Math.max(0, Math.floor(Number(minutes) || 0));
  if (!add) return out;
  const total = c.hh * 60 + c.mm + add;
  const dayInc = Math.floor(total / 1440);
  const rem = total % 1440;
  const hh = Math.floor(rem / 60);
  const mm = rem % 60;
  out = setClock(out, hh, mm);
  if (dayInc) out = setDay(out, d + dayInc);
  return out;
}

// -------------------- World Clock (calendar + season + weather) --------------------
// Canonical calendar (simple, deterministic, code-authoritative).
// We store only day + clock as the primary truth; year/season/weather are derived and upserted for UI.
// Year length is intentionally simple (360 days) for stable seasons and easy math.
const CAL_YEAR_DAYS = 360;
const CAL_SEASON_DAYS = 90;
const CAL_MONTH_DAYS = 30;
const SEASON_NAMES = ["Winter", "Spring", "Summer", "Autumn"];


function worldMinutesFromTokens(tokens) {
  const d = parseDay(tokens) || 1;
  const c = parseClock(tokens) || { hh: 8, mm: 0 };
  return (d - 1) * 1440 + (c.hh * 60 + c.mm);
}

function computeCalendarFromDay(day) {
  const d = Math.max(1, Math.floor(Number(day) || 1));
  const doy0 = (d - 1) % CAL_YEAR_DAYS;
  const year = 1 + Math.floor((doy0 + (d - 1 - doy0)) / CAL_YEAR_DAYS);
  const doy = 1 + doy0;

  const seasonIdx = Math.floor((doy0) / CAL_SEASON_DAYS) % 4;
  const season = SEASON_NAMES[seasonIdx] || "Spring";

  const month = 1 + Math.floor(doy0 / CAL_MONTH_DAYS);
  const dom = 1 + (doy0 % CAL_MONTH_DAYS);

  // A small flavor tag for UI ("Early/Mid/Late").
  const partIdx = Math.floor((doy0 % CAL_SEASON_DAYS) / (CAL_SEASON_DAYS / 3));
  const part = ["Early", "Mid", "Late"][clampInt(partIdx, 0, 2)] || "Mid";

  return { year, doy, season, seasonIdx, month, dom, part };
}

function normPlaceKey(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[_\-]+/g, " ")
    .replace(/[^\p{L}\p{N}\s]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

// Region/biome inference is intentionally conservative:
// - It never changes the atlas.
// - It's used only for weather bias + future travel rules.
// - Unknown places default to the current region token (if present), else Eryndor (heartland baseline).
const REGION_BY_PLACE = (() => {
  const m = new Map();

  // Regions (broad)
  for (const x of ["frostveil", "northern expanse", "glacerwall range", "glacierwall range"]) m.set(x, "Frostveil");
  for (const x of ["ebonreach", "the shadowlands"]) m.set(x, "Ebonreach");
  for (const x of ["eryndor", "the heartlands"]) m.set(x, "Eryndor");
  for (const x of ["verdantis", "wildwood east", "verdant bay"]) m.set(x, "Verdantis");
  for (const x of ["emberlands", "eastern highlands", "amberdeep", "sulur gulf"]) m.set(x, "Emberlands");
  for (const x of ["cindralith"]) m.set(x, "Cindralith");

  // Named places seen on the canon map (non-exhaustive; safe to extend without changing the atlas)
  // Frostveil
  for (const x of ["icewatch hold", "ashwind pass"]) m.set(x, "Frostveil");

  // Ebonreach
  for (const x of ["hollow grave", "soulmarsh", "wraithwater delta", "dusken coast"]) m.set(x, "Ebonreach");

  // Eryndor
  for (const x of ["valemarch", "goldenroad", "oldenmoor", "tharwick", "whisper hills", "highfields", "grapevine forest", "sunfall lakes"]) m.set(x, "Eryndor");

  // Verdantis
  for (const x of ["greencoast", "heartwood spire", "glimmering glades", "silverlow river", "green coast"]) m.set(x, "Verdantis");

  // Emberlands
  for (const x of ["amberdeep"]) m.set(x, "Emberlands");

  // Cindralith
  for (const x of ["lachurn", "whitewater echoes", "ruins of stormhold", "stormhold"]) m.set(x, "Cindralith");

  return m;
})();

function inferRegionBiome(tokensOrLoc) {
  const loc = Array.isArray(tokensOrLoc) ? extractLoc(tokensOrLoc) : String(tokensOrLoc || '').trim();
  const key = normPlaceKey(loc);
  const fallbackRegion = Array.isArray(tokensOrLoc) ? (String(getTokenValue(tokensOrLoc, 'region') || '').trim() || '') : '';
  let region = REGION_BY_PLACE.get(key) || REGION_BY_PLACE.get(normPlaceKey(key.split(' ').slice(0, 2).join(' '))) || '';
  if (!region && key === 'wilderness') region = fallbackRegion || 'Eryndor';
  if (!region) region = fallbackRegion || 'Eryndor';

  let biome = "temperate";
  const r = region.toLowerCase();
  if (r.includes("frost")) biome = "tundra";
  else if (r.includes("ebon")) biome = "marsh";
  else if (r.includes("verd")) biome = "forest";
  else if (r.includes("ember")) biome = "desert";
  else if (r.includes("cind")) biome = "coast";
  else biome = "plains";

  return { region, biome };
}

// Simple deterministic hash (FNV-1a 32-bit) to keep weather stable across reloads/saves.
function hash32(str) {
  const s = String(str || "");
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function pickWeighted(r01, weighted) {
  const items = Array.isArray(weighted) ? weighted : [];
  const total = items.reduce((a, b) => a + (Number(b?.w) || 0), 0);
  if (total <= 0) return items[0]?.v || "Clear";
  let x = r01 * total;
  for (const it of items) {
    const w = Number(it?.w) || 0;
    if (w <= 0) continue;
    if (x < w) return it.v;
    x -= w;
  }
  return items[items.length - 1]?.v || "Clear";
}

function generateWeather({ roomId, day, season, region, biome }) {
  const rid = String(roomId || "room");
  const d = Math.max(1, Math.floor(Number(day) || 1));
  const reg = String(region || "Eryndor");
  const bio = String(biome || "plains");
  const sea = String(season || "Spring");

  const h = hash32(`${rid}|${d}|${reg}|${bio}|${sea}|wx`);
  const r01 = (h % 10000) / 10000;

  const s = sea.toLowerCase();
  const b = bio.toLowerCase();

  // Bias tables (low-noise, high meaning).
  // These are intentionally small vocab so the UI stays readable.
  let table = [
    { v: "Clear", w: 40 },
    { v: "Overcast", w: 25 },
    { v: "Rain", w: 20 },
    { v: "Storm", w: 15 },
  ];

  if (b === "tundra") {
    table = [
      { v: "Clear", w: s === "winter" ? 15 : 35 },
      { v: "Overcast", w: 25 },
      { v: "Snow", w: s === "winter" ? 40 : 15 },
      { v: "Blizzard", w: s === "winter" ? 20 : 5 },
      { v: "Storm", w: 5 },
    ];
  } else if (b === "marsh") {
    table = [
      { v: "Fog", w: 25 },
      { v: "Overcast", w: 25 },
      { v: "Rain", w: 30 },
      { v: "Storm", w: 15 },
      { v: "Clear", w: 5 },
    ];
  } else if (b === "forest") {
    table = [
      { v: "Clear", w: 30 },
      { v: "Overcast", w: 25 },
      { v: "Rain", w: 25 },
      { v: "Storm", w: 15 },
      { v: "Fog", w: 5 },
    ];
  } else if (b === "desert") {
    table = [
      { v: "Clear", w: 55 },
      { v: "Heat Haze", w: s === "summer" ? 30 : 15 },
      { v: "Duststorm", w: 15 },
      { v: "Overcast", w: 5 },
    ];
  } else if (b === "coast") {
    table = [
      { v: "Clear", w: 30 },
      { v: "Overcast", w: 25 },
      { v: "Rain", w: 25 },
      { v: "Storm", w: 15 },
      { v: "Fog", w: 5 },
    ];
  } else {
    // plains / temperate
    table = [
      { v: "Clear", w: 35 },
      { v: "Overcast", w: 25 },
      { v: "Rain", w: 25 },
      { v: "Storm", w: 10 },
      { v: "Fog", w: 5 },
    ];
    if (s === "winter") {
      table = [
        { v: "Clear", w: 25 },
        { v: "Overcast", w: 30 },
        { v: "Snow", w: 25 },
        { v: "Storm", w: 10 },
        { v: "Fog", w: 10 },
      ];
    }
  }

  return pickWeighted(r01, table);
}

function ensureWorldClock(tokens, roomId) {
  let out = ensureTime(tokens);

  const day = parseDay(out) || 1;
  const cal = computeCalendarFromDay(day);

  out = _upsertToken(out, "year", String(cal.year));
  out = _upsertToken(out, "doy", String(cal.doy));
  out = _upsertToken(out, "season", `${cal.part} ${cal.season}`);

  const loc = extractLoc(out);
  const { region, biome } = inferRegionBiome(out);
  out = _upsertToken(out, "region", region);

  const wx = String(getTokenValue(out, "weather") || "").trim();
  const wxDay = clampInt(getTokenValue(out, "wxday"), 0, 9999999);
  const wxReg = String(getTokenValue(out, "wxreg") || "").trim();

  if (!wx || wxDay !== day || wxReg !== region) {
    const seasonKey = String(cal.season || "Spring");
    const nextWx = generateWeather({ roomId, day, season: seasonKey, region, biome });
    out = _upsertToken(out, "weather", nextWx);
    out = _upsertToken(out, "wxday", String(day));
    out = _upsertToken(out, "wxreg", region);
  }

  return out;
}

function formatTimeDelta(minutes) {
  const m = Math.max(0, Math.floor(Number(minutes) || 0));
  const days = Math.floor(m / 1440);
  const rem = m % 1440;
  const hh = Math.floor(rem / 60);
  const mm = rem % 60;
  const parts = [];
  if (days) parts.push(`${days}d`);
  if (hh) parts.push(`${hh}h`);
  if (mm || !parts.length) parts.push(`${mm}m`);
  return parts.join(" ");
}

function emitTimeNotice(roomId, { beforeTokens, afterTokens, minutes, reason }) {
  try {
    const mode = String(getTokenValue(afterTokens, "mode") || "").trim().toUpperCase();
    if (mode && mode !== "PLAY") return;

    const add = Math.max(0, Math.floor(Number(minutes) || 0));
    if (!add) return;

    const beforeMin = worldMinutesFromTokens(beforeTokens);
    const afterMin = worldMinutesFromTokens(afterTokens);
    const dayChanged = Math.floor(afterMin / 1440) !== Math.floor(beforeMin / 1440);

    // Low-noise: only announce if >= 60 minutes OR the day flips.
    if (!dayChanged && add < 60) return;

    const day = parseDay(afterTokens) || 1;
    const clock = String(getTokenValue(afterTokens, "clock") || "").trim() || "—";
    const season = String(getTokenValue(afterTokens, "season") || "").trim();
    const weather = String(getTokenValue(afterTokens, "weather") || "").trim();

    const why = String(reason || "").trim();
    const suffix = [season, weather].filter(Boolean).join(" • ");
    const msg = `Time passes: +${formatTimeDelta(add)}${why ? ` (${why})` : ""} → Day ${day} ${clock}${suffix ? ` • ${suffix}` : ""}`;
    io.to(roomId).emit("system", msg);
  } catch {}
}

// -------------------- Communication delays (mail/rumor queue) --------------------
function ensureDeliveries(st) {
  if (!st) return;
  if (!Array.isArray(st.deliveries)) st.deliveries = [];
}

function scheduleDelivery(roomId, payload = {}) {
  const st = getRoomState(roomId);
  ensureDeliveries(st);

  const kind = String(payload?.kind || payload?.type || "news").trim().slice(0, 20) || "news";
  const text = String(payload?.text || payload?.message || "").trim().slice(0, 800);
  if (!text) return null;

  const delayDays = Number(payload?.delay_days);
  const delayHours = Number(payload?.delay_hours);
  const delayMinutes = Number(payload?.delay_minutes);

  let mins = 0;
  if (Number.isFinite(delayMinutes)) mins = Math.max(mins, Math.floor(delayMinutes));
  if (Number.isFinite(delayHours)) mins = Math.max(mins, Math.floor(delayHours * 60));
  if (Number.isFinite(delayDays)) mins = Math.max(mins, Math.floor(delayDays * 1440));
  if (!mins) mins = 1440; // default: 1 day

  // Hard bounds: keep it sane.
  mins = clampInt(mins, 60, 60 * 24 * 60); // 1h .. 60 days

  const nowMin = worldMinutesFromTokens(st.canon.tokens);
  const deliverAt = nowMin + mins;

  const id = `D${String(Date.now())}${Math.floor(Math.random() * 1e6)}`;
  const item = {
    id,
    kind,
    text,
    created_at: new Date().toISOString(),
    deliver_at_min: deliverAt,
    // Optional metadata
    from: String(payload?.from || "").trim().slice(0, 80) || null,
  };

  st.deliveries.push(item);
  if (st.deliveries.length > 200) st.deliveries = st.deliveries.slice(-200);
  try { saveRoomStateFile(roomId); } catch {}
  return item;
}

function processDeliveriesDue(roomId, tokens) {
  const st = getRoomState(roomId);
  ensureDeliveries(st);

  const nowMin = worldMinutesFromTokens(tokens);
  const due = [];
  const keep = [];

  for (const d of st.deliveries) {
    const at = Number(d?.deliver_at_min);
    if (Number.isFinite(at) && at <= nowMin) due.push(d);
    else keep.push(d);
  }

  st.deliveries = keep;
  if (due.length) {
    try { saveRoomStateFile(roomId); } catch {}
  }

  return due;
}

function deliverDueMessages(roomId, tokens) {
  const due = processDeliveriesDue(roomId, tokens);
  if (!due.length) return;

  for (const d of due) {
    const kind = String(d?.kind || "news").trim().toUpperCase();
    const text = String(d?.text || "").trim();
    if (!text) continue;

    // Single low-noise system line + a book entry.
    try { io.to(roomId).emit("system", `[${kind}] ${text}`); } catch {}
    try { appendBookEntry(roomId, { kind: "news", text: `[${kind}] ${text}` }); } catch {}
  }
}

function advanceTimeWorld(roomId, tokens, minutes, reason = "") {
  const before = ensureWorldClock(tokens, roomId);
  const add = Math.max(0, Math.floor(Number(minutes) || 0));
  if (!add) return before;
  let after = advanceTime(before, add);
  after = ensureWorldClock(after, roomId);

  emitTimeNotice(roomId, { beforeTokens: before, afterTokens: after, minutes: add, reason });
  // Deliver queued messages if time advanced past their deadlines.
  deliverDueMessages(roomId, after);

  return after;
}


function parsePartyToken(s) {
  // Formats (all optional after name):
  //  - party:Name
  //  - party:Name/<hpCur>[/<hpMax>[/<status...>]]
  //  - party:Name/<hpCur>/<hpMax>/<mpCur>/<mpMax>/<stCur>/<stMax>[/<status...>]
  // Back-compat: party:Name/<hpCur>/<status...>  (if 3rd segment is non-numeric)
  const raw = String(s || '').trim();
  const low = raw.toLowerCase();
  if (!(low.startsWith('party:') || low.startsWith('party='))) return null;

  const body = raw.split(/[:=]/).slice(1).join(':').trim();
  const parts = body.split('/').map(x => String(x || '').trim());
  if (!parts.length) return null;

  const name = parts[0] || '';

  const nOrNaN = (v) => {
    const n = _toInt(v, NaN);
    return Number.isFinite(n) ? n : NaN;
  };

  let i = 1;
  const hpCur = parts.length > i ? nOrNaN(parts[i++]) : NaN;

  // If the next segment is non-numeric, treat it as a status-only party token.
  if (!Number.isFinite(hpCur)) {
    const status = parts.slice(1).join('/') || '';
    return { name, hpCur: NaN, hpMax: NaN, mpCur: NaN, mpMax: NaN, stCur: NaN, stMax: NaN, status };
  }

  let hpMax = NaN;
  let mpCur = NaN, mpMax = NaN;
  let stCur = NaN, stMax = NaN;
  let status = '';

  if (parts.length > i) {
    const maybe = nOrNaN(parts[i]);
    if (Number.isFinite(maybe)) {
      hpMax = maybe; i++;

      // Extended fields (only if they look numeric)
      if (parts.length > i && Number.isFinite(nOrNaN(parts[i]))) { mpCur = nOrNaN(parts[i]); i++; }
      if (parts.length > i && Number.isFinite(nOrNaN(parts[i]))) { mpMax = nOrNaN(parts[i]); i++; }
      if (parts.length > i && Number.isFinite(nOrNaN(parts[i]))) { stCur = nOrNaN(parts[i]); i++; }
      if (parts.length > i && Number.isFinite(nOrNaN(parts[i]))) { stMax = nOrNaN(parts[i]); i++; }

      status = parts.slice(i).join('/') || '';
    } else {
      // party:Name/hpCur/<status...>
      status = parts.slice(i).join('/') || '';
    }
  }

  return { name, hpCur, hpMax, mpCur, mpMax, stCur, stMax, status };
}

function rebuildPartyToken(name, hpCur, hpMax, status, mpCur, mpMax, stCur, stMax) {
  const nm = sanitizeTokenField(name, 80) || 'Unknown';

  const cur = Number.isFinite(hpCur) ? Math.max(0, Math.floor(hpCur)) : null;
  const max = Number.isFinite(hpMax) ? Math.max(0, Math.floor(hpMax)) : null;

  const mcur = Number.isFinite(mpCur) ? Math.max(0, Math.floor(mpCur)) : null;
  const mmax = Number.isFinite(mpMax) ? Math.max(0, Math.floor(mpMax)) : null;

  const scur = Number.isFinite(stCur) ? Math.max(0, Math.floor(stCur)) : null;
  const smax = Number.isFinite(stMax) ? Math.max(0, Math.floor(stMax)) : null;

  const st = sanitizeTokenField(status, 120);

  // Build segments conservatively to preserve back-compat.
  const segs = [nm];

  // No numeric hp: keep classic "party:Name[/Status]"
  if (cur == null) {
    if (st) segs.push(st);
    return `party:${segs.join('/')}`;
  }

  // hpCur present
  segs.push(String(cur));

  // hpMax absent: "party:Name/hpCur[/Status]"
  if (max == null) {
    if (st) segs.push(st);
    return `party:${segs.join('/')}`;
  }

  // hpCur + hpMax present
  segs.push(String(max));

  // If any of mp/st is present, emit the extended block (fill missing with 0).
  const haveAnyExtra = (mcur != null || mmax != null || scur != null || smax != null);
  if (haveAnyExtra) {
    segs.push(String(mcur ?? 0));
    segs.push(String(mmax ?? 0));
    segs.push(String(scur ?? 0));
    segs.push(String(smax ?? 0));
  }

  if (st) segs.push(st);
  return `party:${segs.join('/')}`;
}

function applyPartyHpDelta(tokens, targetName, delta) {
  const tgt = String(targetName || '').trim();
  if (!tgt) return tokens;
  const tgtLow = tgt.toLowerCase();
  const out = Array.isArray(tokens) ? [...tokens] : [];

  for (let i = 0; i < out.length; i++) {
    const parsed = parsePartyToken(out[i]);
    if (!parsed) continue;
    if (String(parsed.name || '').trim().toLowerCase() !== tgtLow) continue;
    if (!Number.isFinite(parsed.hpCur)) return tokens;
    const next = Math.max(0, Math.floor(parsed.hpCur + delta));
    const capped = Number.isFinite(parsed.hpMax) ? Math.min(next, parsed.hpMax) : next;
    out[i] = rebuildPartyToken(parsed.name, capped, parsed.hpMax, parsed.status, parsed.mpCur, parsed.mpMax, parsed.stCur, parsed.stMax);
    return out;
  }

  return tokens;
}

function applyPartyStatus(tokens, targetName, status) {
  const tgt = String(targetName || '').trim();
  if (!tgt) return tokens;
  const tgtLow = tgt.toLowerCase();
  const out = Array.isArray(tokens) ? [...tokens] : [];

  for (let i = 0; i < out.length; i++) {
    const parsed = parsePartyToken(out[i]);
    if (!parsed) continue;
    if (String(parsed.name || '').trim().toLowerCase() !== tgtLow) continue;
    out[i] = rebuildPartyToken(parsed.name, parsed.hpCur, parsed.hpMax, status, parsed.mpCur, parsed.mpMax, parsed.stCur, parsed.stMax);
    return out;
  }

  return tokens;
}


function applyPartyMeterDelta(tokens, targetName, meter, delta) {
  const tgt = String(targetName || '').trim();
  if (!tgt) return tokens;
  const tgtLow = tgt.toLowerCase();
  const m = String(meter || '').trim().toLowerCase();
  if (!['hp','mp','stamina','stam'].includes(m)) return tokens;

  const out = Array.isArray(tokens) ? [...tokens] : [];

  for (let i = 0; i < out.length; i++) {
    const parsed = parsePartyToken(out[i]);
    if (!parsed) continue;
    if (String(parsed.name || '').trim().toLowerCase() !== tgtLow) continue;

    const d = Math.floor(Number(delta) || 0);
    if (!d) return tokens;

    if (m === 'hp') {
      if (!Number.isFinite(parsed.hpCur)) return tokens;
      const next = Math.max(0, Math.floor(parsed.hpCur + d));
      const capped = Number.isFinite(parsed.hpMax) ? Math.min(next, parsed.hpMax) : next;
      out[i] = rebuildPartyToken(parsed.name, capped, parsed.hpMax, parsed.status, parsed.mpCur, parsed.mpMax, parsed.stCur, parsed.stMax);
      return out;
    }

    if (m === 'mp') {
      if (!Number.isFinite(parsed.mpCur) || !Number.isFinite(parsed.mpMax)) return tokens;
      const next = Math.max(0, Math.min(parsed.mpMax, Math.floor(parsed.mpCur + d)));
      out[i] = rebuildPartyToken(parsed.name, parsed.hpCur, parsed.hpMax, parsed.status, next, parsed.mpMax, parsed.stCur, parsed.stMax);
      return out;
    }

    // stamina / stam
    if (!Number.isFinite(parsed.stCur) || !Number.isFinite(parsed.stMax)) return tokens;
    const next = Math.max(0, Math.min(parsed.stMax, Math.floor(parsed.stCur + d)));
    out[i] = rebuildPartyToken(parsed.name, parsed.hpCur, parsed.hpMax, parsed.status, parsed.mpCur, parsed.mpMax, next, parsed.stMax);
    return out;
  }

  return tokens;
}


function parseMeterToken(tokens, key) {
  const idx = _findTokenIndex(tokens, key);
  if (idx < 0) return null;
  const raw = String(tokens[idx] || '').split(/[:=]/).slice(1).join(':').trim();
  const m = raw.match(/^(\d+)\s*\/\s*(\d+)$/);
  if (!m) return { idx, cur: NaN, max: NaN };
  return { idx, cur: _toInt(m[1], 0), max: _toInt(m[2], 0) };
}

function applyMeterDelta(tokens, key, delta) {
  const out = Array.isArray(tokens) ? [...tokens] : [];
  const info = parseMeterToken(out, key);
  if (!info || info.idx < 0) return out; // do not invent meters
  if (!Number.isFinite(info.cur) || !Number.isFinite(info.max)) return out;
  const next = Math.max(0, Math.min(info.max, Math.floor(info.cur + delta)));
  out[info.idx] = `${key}:${next}/${info.max}`;
  return out;
}

// -------------------- Purchases / World Assets (Pricing, code-authoritative) --------------------
// Prices are code-authoritative. Assets enter state only by in-world buying or finding.
// No "request/approval" queues exist (anti-cheat).
const ASSET_PRICES = {
  house: 2000,
  horse: 250,
  carriage: 600,
  boat: 1200,
};
const ASSET_CURRENCY = String(process.env.ASSET_CURRENCY || "Coin_Aurum").trim() || "Coin_Aurum";


function applyOpsToTokens(roomId, prevTokens, tokens, ops, ctx = {}) {
  let out = Array.isArray(tokens) ? [...tokens] : [];
  const actor = sanitizeTokenField(ctx?.actorName || '', 80) || '';

  // Hard anti-cheat: block "inventory conjuring" attempts.
  // We still allow gains when the player is clearly buying, looting, searching, crafting, earning, etc.
  const pt = String(ctx?.playerText || '').toLowerCase();
  const looksCheaty = (() => {
    if (!pt) return false;
    const cheat = /(spawn|conjure|generate|add\s+to\s+inventory|give\s+myself|grant\s+me|free\s+item|request\s+loot|request\s+purchase|set\s+inventory)/i;
    const legit = /(buy|purchase|pay|trade|barter|loot|search|scavenge|find|take|pick\s*up|steal|craft|harvest|earn|reward|salvage|claim|tame|capture)/i;
    return cheat.test(pt) && !legit.test(pt);
  })();
  let notifiedCheat = false;

  for (const raw of (ops || [])) {
    const op = String(raw?.op || '').trim().toLowerCase();
    if (!op) continue;

    if (op === 'advance_time') {
      const mins = Number.isFinite(Number(raw?.minutes)) ? Number(raw.minutes) : (Number(raw?.hours) * 60);
      const why = String(raw?.reason || '').trim();
      out = advanceTimeWorld(roomId, out, mins, why);
      continue;
    }

    if (op === 'set_loc') {
      const loc = String(raw?.loc || raw?.location || '').trim();
      if (loc) out = setLoc(out, loc);
      continue;
    }

    if (op === 'apply_damage' || op === 'apply_heal') {
      const meter = String(raw?.meter || 'hp').trim().toLowerCase();
      const amt = Math.max(0, Math.floor(Number(raw?.amount || raw?.qty || 0) || 0));
      if (!amt) continue;
      const sign = (op === 'apply_damage') ? -1 : 1;
      const tgt = String(raw?.target || raw?.who || 'self').trim();
      const targetName = (!tgt || tgt.toLowerCase() === 'self') ? actor : tgt;

      if (meter === 'hp') {
        const maybeParty = applyPartyHpDelta(out, targetName, sign * amt);
        if (maybeParty !== out) {
          out = maybeParty;
        } else {
          out = applyMeterDelta(out, 'hp', sign * amt);
        }
      } else if (meter === 'mp' || meter === 'mana' || meter === 'aether') {
        const maybeParty = applyPartyMeterDelta(out, targetName, 'mp', sign * amt);
        if (maybeParty !== out) out = maybeParty;
        else out = applyMeterDelta(out, 'mp', sign * amt);
      } else if (meter === 'stamina' || meter === 'stam') {
        const maybeParty = applyPartyMeterDelta(out, targetName, 'stamina', sign * amt);
        if (maybeParty !== out) out = maybeParty;
        else out = applyMeterDelta(out, 'stamina', sign * amt);
      }
      continue;
    }

    if (op === 'set_party_status') {
      const tgt = String(raw?.target || raw?.who || 'self').trim();
      const targetName = (!tgt || tgt.toLowerCase() === 'self') ? actor : tgt;
      const status = String(raw?.status || '').trim();
      if (status) out = applyPartyStatus(out, targetName, status);
      continue;
    }

    if (op === 'spend_res') {
      const key = String(raw?.key || raw?.res || raw?.resource || '').trim();
      const amt = Math.max(0, Math.floor(Number(raw?.amount || 0) || 0));
      if (!key || !amt) continue;
      const cur = getRes(out, key);
      out = setRes(out, key, Math.max(0, cur - amt));
      continue;
    }

    if (op === 'consume_item') {
      const item = String(raw?.item || raw?.name || '').trim();
      const qty = Math.max(0, Math.floor(Number(raw?.qty || raw?.amount || 0) || 0));
      if (!item || !qty) continue;
      const inv = parseInvMap(out);
      const k = item.toLowerCase();
      const cur = inv.get(k) || 0;
      inv.set(k, Math.max(0, cur - qty));
      out = rebuildInvTokens(out, inv);
      continue;
    }

    if (op === 'queue_delivery') {
      // Communication delay queue: a rumor/letter/news arrives later (days–weeks).
      // Does not modify canon tokens; it schedules a future system/book notice.
      scheduleDelivery(roomId, raw);
      continue;
    }

    if (op === 'adjust_pressure' || op === 'adjust_residue') {
      const amt = Math.floor(Number(raw?.amount ?? raw?.delta ?? raw?.value ?? 0) || 0);
      if (!amt) continue;
      const key = (op === 'adjust_pressure') ? 'pressure' : 'residue';
      out = adjustScalarToken(out, key, amt, 0, 9999);
      continue;
    }


    // Deprecated: request ops are not allowed. Ignore if encountered from an old model/snapshot.
    if (op === 'request_loot' || op === 'request_purchase') {
      try { io.to(roomId).emit('system', 'Deprecated request op ignored (use buy/find in-world).'); } catch {}
      continue;
    }

    if (op === 'gain_item') {
      if (looksCheaty) {
        if (!notifiedCheat) {
          notifiedCheat = true;
          try { io.to(roomId).emit('system', 'Anti-cheat: item creation blocked. Items can only be bought or found in play.'); } catch {}
        }
        continue;
      }
      const item = String(raw?.item || raw?.name || '').trim();
      const qty = Math.max(1, Math.floor(Number(raw?.qty || raw?.amount || 1) || 1));
      if (!item) continue;
      const inv = parseInvMap(out);
      inv.set(item.toLowerCase(), (inv.get(item.toLowerCase()) || 0) + qty);
      out = rebuildInvTokens(out, inv);
      continue;
    }

    if (op === 'buy_asset') {
      if (looksCheaty) {
        if (!notifiedCheat) {
          notifiedCheat = true;
          try { io.to(roomId).emit('system', 'Anti-cheat: asset creation blocked. Assets can only be bought or found in play.'); } catch {}
        }
        continue;
      }
      const typeRaw = String(raw?.type || raw?.asset || '').trim().toLowerCase();
      const type = sanitizeTokenField(typeRaw, 40).toLowerCase();
      const aname = sanitizeTokenField(String(raw?.name || raw?.label || '').trim(), 80);
      if (!type || !ASSET_PRICES[type]) continue;

      const loc = extractLoc(out);
      const owner = actor || 'party';
      const cost = Number(ASSET_PRICES[type] || 0) || 0;
      const funds = getRes(out, ASSET_CURRENCY);
      if (funds < cost) {
        try { io.to(roomId).emit('system', `Purchase blocked: ${owner} cannot afford ${type} (needs ${cost} ${ASSET_CURRENCY}, has ${funds}).`); } catch {}
        continue;
      }
      out = setRes(out, ASSET_CURRENCY, funds - cost);

      const aid = makeId(type.slice(0, 1).toUpperCase());
      const defaultName = type === 'house' ? `${loc} House` : (type === 'horse' ? 'Horse' : type);
      const finalName = aname || defaultName;
      out = addAssetToken(out, { type, id: aid, name: finalName, loc, owner, cost });
      continue;
    }

    if (op === 'gain_asset') {
      if (looksCheaty) {
        if (!notifiedCheat) {
          notifiedCheat = true;
          try { io.to(roomId).emit('system', 'Anti-cheat: asset creation blocked. Assets can only be bought or found in play.'); } catch {}
        }
        continue;
      }
      const typeRaw = String(raw?.type || raw?.asset || '').trim().toLowerCase();
      const type = sanitizeTokenField(typeRaw, 40).toLowerCase();
      if (!type) continue;
      // Restrict to known safe asset types.
      const allowed = new Set(['house','horse','carriage','boat']);
      if (!allowed.has(type)) continue;

      const loc = extractLoc(out);
      const owner = sanitizeTokenField(String(raw?.owner || raw?.who || actor || 'party').trim(), 80) || 'party';
      const aname = sanitizeTokenField(String(raw?.name || raw?.label || '').trim(), 80);
      const aid = makeId(type.slice(0, 1).toUpperCase());
      const defaultName = type === 'house' ? `${loc} House` : (type === 'horse' ? 'Horse' : type);
      const finalName = aname || defaultName;
      out = addAssetToken(out, { type, id: aid, name: finalName, loc, owner, cost: 0 });
      continue;
    }
  }

  return out;
}


function parseTravelUiMessage(text) {
  const s = String(text || '').trim();
  if (!s.startsWith('TRAVEL (UI-click):')) return null;

  // Pinned destination: "Depart from A → B."
  let dest = '';
  let destType = 'pin';
  let x = null, y = null;

  const mPin = s.match(/→\s*([^\.]+)\./);
  if (mPin) dest = String(mPin[1] || '').trim();

  // Wilderness destination: "toward (12%, 34%)."
  const mWild = s.match(/toward\s*\((\d{1,3})%\s*,\s*(\d{1,3})%\)/i);
  if (mWild) {
    destType = 'wilderness';
    x = Math.max(0, Math.min(100, _toInt(mWild[1], 0)));
    y = Math.max(0, Math.min(100, _toInt(mWild[2], 0)));
  }

  // Time passes: "Time passes: ~2.5 hr." | "~15 min." | "~1.2 days." | "~0."
  let minutes = 0;
  const mTime = s.match(/Time\s+passes\s*:\s*~?\s*([0-9]+(?:\.[0-9]+)?)\s*(min|mins|minute|minutes|hr|hrs|hour|hours|day|days)\b/i);
  if (mTime) {
    const val = Number(mTime[1]);
    const unit = String(mTime[2] || '').toLowerCase();
    if (Number.isFinite(val) && val > 0) {
      if (unit.startsWith('min')) minutes = Math.round(val);
      else if (unit.startsWith('hr') || unit.startsWith('hour')) minutes = Math.round(val * 60);
      else if (unit.startsWith('day')) minutes = Math.round(val * 24 * 60);
    }
  }

  return { dest, destType, x, y, minutes };
}

function applyTravelUiTokens(roomId, tokens, tr) {
  let out = Array.isArray(tokens) ? [...tokens] : [];
  const tt = tr || {};

  if (tt.destType === 'pin' && tt.dest) {
    out = setLoc(out, tt.dest);
  } else {
    // Wilderness placeholder. The rulekeeper should name it via ops:set_loc.
    out = setLoc(out, 'WILDERNESS');
    if (tt.x != null && tt.y != null) {
      out = _upsertToken(out, 'pos', `x=${tt.x};y=${tt.y}`);
    }
  }

  if (tt.minutes) out = advanceTimeWorld(roomId, out, tt.minutes, "Travel");
  // Ensure season/weather are always current after any movement.
  out = ensureWorldClock(out, roomId);
  return out;
}


function mergeNewPartyMembers(prevTokens, currentTokens, candidatePartyTokens) {
  const prev = Array.isArray(prevTokens) ? prevTokens : [];
  const cur = Array.isArray(currentTokens) ? [...currentTokens] : [];
  const cand = Array.isArray(candidatePartyTokens) ? candidatePartyTokens : [];

  const prevNames = new Set();
  for (const t of prev) {
    const parsed = parsePartyToken(t);
    if (parsed && parsed.name) prevNames.add(String(parsed.name).trim().toLowerCase());
  }

  for (const t of cand) {
    const parsed = parsePartyToken(t);
    if (!parsed || !parsed.name) continue;
    const nmLow = String(parsed.name).trim().toLowerCase();
    if (!nmLow || prevNames.has(nmLow)) continue;
    // Sanitize by rebuilding (prevents weird slashes / pipes).
    cur.push(rebuildPartyToken(parsed.name, parsed.hpCur, parsed.hpMax, parsed.status, parsed.mpCur, parsed.mpMax, parsed.stCur, parsed.stMax));
    prevNames.add(nmLow);
  }

  return cur;
}
// -------------------- End code-authoritative mechanics ops --------------------

// Extended anti-cheat:
// - Prevent non-host from increasing combined (inv+stash) counts per item.
// - Prevent equipping items you do not possess (inv+stash <= 0).
function enforceNoFreeGainsWithStashAndEq(prevTokens, nextTokens) {
  const prevRes = parseResMap(prevTokens);
  const nextRes = parseResMap(nextTokens);
  const prevInv = parseInvMap(prevTokens);
  const nextInv = parseInvMap(nextTokens);
  const prevStashBy = parseStashByAsset(prevTokens);
  const nextStashBy = parseStashByAsset(nextTokens);
  const prevStash = stashTotalsFromByAsset(prevStashBy);
  const nextStash = stashTotalsFromByAsset(nextStashBy);
  const prevEq = parseEqMap(prevTokens);
  const nextEq = parseEqMap(nextTokens);

  let changed = false;

  // --- resources ---
  for (const [k, nextV] of nextRes.entries()) {
    const prevV = prevRes.get(k) ?? 0;
    if (nextV > prevV) {
      nextRes.set(k, prevV);
      changed = true;
    }
  }
  for (const [k, prevV] of prevRes.entries()) {
    if (!nextRes.has(k)) {
      nextRes.set(k, prevV);
      changed = true;
    }
  }

  // --- inventory + stash conservation ---
  const allKeys = new Set([
    ...prevInv.keys(), ...nextInv.keys(),
    ...prevStash.keys(), ...nextStash.keys()
  ]);

  for (const k of allKeys) {
    const pInv = prevInv.get(k) ?? 0;
    const pSt = prevStash.get(k) ?? 0;
    const nInv = nextInv.get(k) ?? 0;
    const nSt = nextStash.get(k) ?? 0;

    const prevTotal = pInv + pSt;
    const nextTotal = nInv + nSt;

    // block creating new items or increasing totals
    if (nextTotal > prevTotal) {
      // clamp by pulling excess from stash (across all assets) first, then inv
      let excess = nextTotal - prevTotal;

      const remainingAfterStash = reduceStashItem(nextStashBy, k, excess);
      const takenFromStash = excess - remainingAfterStash;
      const newStTotal = Math.max(0, Math.floor(nSt - takenFromStash));
      nextStash.set(k, newStTotal);
      excess = remainingAfterStash;

      if (excess > 0) {
        const newInv = Math.max(0, Math.floor(nInv - Math.min(excess, nInv)));
        nextInv.set(k, newInv);
      }
      changed = true;
    }

    // prevent introducing a brand new item in either inv/stash
    if (prevTotal <= 0 && (nInv > 0 || nSt > 0)) {
      nextInv.set(k, 0);
      removeStashItemEverywhere(nextStashBy, k);
      nextStash.set(k, 0);
      changed = true;
    }
  }

  // --- equipment ownership ---
  for (const [slot, itemRaw] of nextEq.entries()) {
    const itemKey = String(itemRaw || "").trim().toLowerCase();
    if (!itemKey) continue;
    const have = (nextInv.get(itemKey) ?? 0) + (nextStash.get(itemKey) ?? 0);
    if (have <= 0) {
      // revert to previous slot value (or remove)
      if (prevEq.has(slot)) nextEq.set(slot, prevEq.get(slot));
      else nextEq.delete(slot);
      changed = true;
    }
  }

  if (!changed) return nextTokens;

  let out = nextTokens;
  out = rebuildResTokens(out, nextRes);
  out = rebuildInvTokens(out, nextInv);
  out = rebuildStashTokens(out, nextStashBy);
  out = rebuildEqTokens(out, nextEq);
  return out;
}
// --- End stash + equipment trackers ---

function rebuildInvTokens(tokens, invMap) {
  const out = [];
  for (const t of (tokens || [])) {
    const s = String(t || "").trim();
    if (s.toLowerCase().startsWith("inv:")) continue;
    out.push(s);
  }
  for (const [k, v] of invMap.entries()) {
    out.push(`inv:${k}=${Math.max(0, Math.floor(Number(v) || 0))}`);
  }
  return out;
}

function rebuildResTokens(tokens, resMap) {
  const out = [];
  for (const t of (tokens || [])) {
    const s = String(t || "").trim();
    if (s.toLowerCase().startsWith("res:")) continue;
    out.push(s);
  }
  for (const [k, v] of resMap.entries()) {
    out.push(`res:${k}=${Math.max(0, Math.floor(Number(v) || 0))}`);
  }
  return out;
}

function enforceNoFreeGains(prevTokens, nextTokens) {
  const prevRes = parseResMap(prevTokens);
  const nextRes = parseResMap(nextTokens);
  let changed = false;

  // Block currency/resource increases (allow decreases).
  for (const [k, nextV] of nextRes.entries()) {
    const prevV = prevRes.get(k) ?? 0;
    if (nextV > prevV) {
      nextRes.set(k, prevV);
      changed = true;
    }
  }
  // Prevent creation of new resource keys on non-host turns.
  for (const [k, prevV] of prevRes.entries()) {
    if (!nextRes.has(k)) {
      nextRes.set(k, prevV);
      changed = true;
    }
  }

  const prevInv = parseInvMap(prevTokens);
  const nextInv = parseInvMap(nextTokens);

  // Block inventory increases/new items (allow decreases and removals).
  for (const [k, nextV] of nextInv.entries()) {
    const prevV = prevInv.get(k) ?? 0;
    if (nextV > prevV) {
      nextInv.set(k, prevV);
      changed = true;
    }
    // New item attempt
    if (!prevInv.has(k) && nextV > 0) {
      nextInv.set(k, 0);
      changed = true;
    }
  }

  if (!changed) return nextTokens;

  let out = nextTokens;
  out = rebuildResTokens(out, nextRes);
  out = rebuildInvTokens(out, nextInv);
  return out;
}
// -------------------- End anti-cheat delta guards --------------------

function getTokenValue(tokens, key) {
  const k = String(key || "").toLowerCase();
  for (const t of (tokens || [])) {
    const s = String(t || "");
    const low = s.toLowerCase();
    if (low.startsWith(k + ":") || low.startsWith(k + "=")) {
      return s.slice(k.length + 1).trim();
    }
  }
  return "";
}



function getIntToken(tokens, key, defVal = 0) {
  const v = getTokenValue(tokens, key);
  const n = Math.floor(Number(v));
  return Number.isFinite(n) ? n : defVal;
}

function upsertScalarToken(tokens, key, val) {
  const out = [];
  const k = String(key || "").trim();
  const lowk = k.toLowerCase();
  let wrote = false;
  for (const t of (tokens || [])) {
    const s = String(t || "").trim();
    const low = s.toLowerCase();
    if (low.startsWith(lowk + ":") || low.startsWith(lowk + "=")) {
      if (!wrote) {
        out.push(`${k}:${Math.floor(Number(val) || 0)}`);
        wrote = true;
      }
    } else {
      out.push(s);
    }
  }
  if (!wrote) out.push(`${k}:${Math.floor(Number(val) || 0)}`);
  return out;
}

function adjustScalarToken(tokens, key, delta, minVal = 0, maxVal = 9999) {
  const cur = getIntToken(tokens, key, 0);
  const next = Math.max(minVal, Math.min(maxVal, cur + Math.floor(Number(delta) || 0)));
  return upsertScalarToken(tokens, key, next);
}
function hasModeToken(tokens, mode){
  const want = String(mode || "").trim().toLowerCase();
  if (!want) return false;
  for (const t of (tokens || [])) {
    const s = String(t || "").trim().toLowerCase();
    if (s === `mode:${want}` || s === `mode=${want}`) return true;
  }
  return false;
}

function setModeToken(tokens, mode){
  const m = String(mode || "").trim();
  if (!m) return Array.isArray(tokens) ? [...tokens] : [];
  const out = [];
  for (const t of (tokens || [])) {
    const s = String(t || "").trim();
    const low = s.toLowerCase();
    if (low.startsWith("mode:") || low.startsWith("mode=")) continue;
    out.push(s);
  }
  out.push(`mode:${m}`);
  return out;
}

function sanitizeTokenField(s, maxLen = 60){
  return String(s || "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[|]+/g, " ")
    .replace(/[:]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}



function sanitizeKVValue(s, maxLen = 80){
  return String(s || "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[|:;]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

// Compact, non-mechanical character bio token.
// This is for continuity/context only; mechanics remain code-authoritative.
function buildPcBioToken(charName, answers){
  const nm = sanitizeTokenField(charName, 80) || "Anonymous";
  const a = (answers && typeof answers === "object") ? answers : {};

  const age = sanitizeKVValue(a.q10, 10);
  const touch = sanitizeKVValue(a.q11, 30);
  const magic = sanitizeKVValue(a.q12, 30);
  const cls = sanitizeKVValue(a.q13, 40);
  const job = sanitizeKVValue(a.q14, 80);

  const eyes = sanitizeKVValue(a.app_eye, 30);
  const hair = sanitizeKVValue(a.app_hair, 30);
  const body = sanitizeKVValue(a.app_body, 30);
  const height = sanitizeKVValue(a.app_height, 20);
  const marks = sanitizeKVValue(a.app_marks, 80);

  const parts = [];
  if (age) parts.push(`age=${age}`);
  if (touch) parts.push(`touch=${touch}`);
  if (magic && String(touch || "").toLowerCase().startsWith("touched")) parts.push(`magic=${magic}`);
  if (cls) parts.push(`class=${cls}`);
  if (job) parts.push(`job=${job}`);

  const app = [];
  if (eyes) app.push(`eyes=${eyes}`);
  if (hair) app.push(`hair=${hair}`);
  if (body) app.push(`body=${body}`);
  if (height) app.push(`height=${height}`);
  if (marks) app.push(`marks=${marks}`);
  if (app.length) parts.push(`appearance=${app.join(",")}`);

  const bodyStr = parts.join(";");
  return bodyStr ? `pcbio:${nm}|${bodyStr}` : `pcbio:${nm}|`;
}

function stripTokensByPrefixes(tokens, prefixes){
  const out = [];
  const pre = (prefixes || []).map(p => String(p || "").toLowerCase()).filter(Boolean);
  for (const t of (tokens || [])) {
    const s = String(t || "").trim();
    if (!s) continue;
    const low = s.toLowerCase();
    let keep = true;
    for (const p of pre) {
      if (low.startsWith(p)) { keep = false; break; }
    }
    if (keep) out.push(s);
  }
  return out;
}

function buildCfgTokens(intakeGlobal){
  const g = (intakeGlobal && typeof intakeGlobal === "object") ? intakeGlobal : {};
  const cfg = [];
  const add = (k, v, maxLen = 80) => {
    const val = sanitizeKVValue(v, maxLen);
    if (!val) return;
    cfg.push(`cfg:${k}=${val}`);
  };

  add("dice_player_rolled", g.q0, 20);
  add("players", g.q1, 4);
  add("npcs", g.q2, 4);
  add("start_together", g.q3, 40);
  add("campaign_length", g.q4, 40);
  add("pacing", g.q5, 20);
  add("difficulty", g.q6, 20);
  add("realism", g.q7, 20);
  add("adult_intensity", g.q8, 20);

  return cfg;
}

// Intake completion is code-authoritative.
// We do NOT call the LLM here (fast, reliable, no JSON parsing hazards).
function applyIntakeToTokens(tokens, roomState, playerSockets){
  let out = Array.isArray(tokens) ? [...tokens] : [];

  // Re-submits should not duplicate bios/party/cfg.
  out = stripTokensByPrefixes(out, ["party:", "party=", "pcbio:", "pcbio=", "cfg:", "cfg="]);

  try {
    if (roomState?.intakeGlobal) out.push(...buildCfgTokens(roomState.intakeGlobal));
  } catch {}

  const expected = Number(roomState?.expectedPlayers || 0) || 0;
  const isSingle = !!roomState?.isSingle || expected === 1;

  const seen = new Set();
  const addParty = (nm) => {
    const key = String(nm || "").toLowerCase();
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push(`party:${nm}`);
  };

  let added = 0;
  for (const s of (playerSockets || [])) {
    if (isSingle && added >= 1) break;

    const pa = roomState?.intakePlayers?.[s.id]?.answers || {};
    const jn = roomState?.intakePlayers?.[s.id]?.joinName || s.data?.name || "Anonymous";
    const nm = sanitizeTokenField(String(pa.q9 || jn || "").trim(), 80) || "Anonymous";

    addParty(nm);
    out.push(buildPcBioToken(nm, pa));
    added += 1;
  }

  // Move directly into mandatory stats allocation.
  out = setModeToken(out, "STATS");

  // Ensure baseline tokens exist.
  if (!out.some(t => String(t || "").toLowerCase().startsWith("loc:") || String(t || "").toLowerCase().startsWith("loc="))) out.push("loc:START");
  if (!out.some(t => String(t || "").toLowerCase() === "flag:autosave=on" || String(t || "").toLowerCase() === "flag:autosave=off")) out.push("flag:autosave=on");

  // World pressure/residue (foundation for Monster Doctrine). Code-owned.
  if (!out.some(t => String(t || "").toLowerCase().startsWith("pressure:") || String(t || "").toLowerCase().startsWith("pressure="))) out.push("pressure:0");
  if (!out.some(t => String(t || "").toLowerCase().startsWith("residue:") || String(t || "").toLowerCase().startsWith("residue="))) out.push("residue:0");

  // De-dup exact tokens.
  const uniq = [];
  const set = new Set();
  for (const t of out) {
    const k = String(t || "").trim();
    if (!k) continue;
    if (set.has(k)) continue;
    set.add(k);
    uniq.push(k);
  }
  return uniq;
}

const STAT_KEYS = ["STRIKE","GUARD","VELOCITY","SIGHT","WILL","ECHO"];


function clampInt(n, lo, hi){
  const x = Math.floor(Number(n) || 0);
  return Math.max(lo, Math.min(hi, x));
}

// Starter vitals are derived from rolled stats (simple + predictable; no hidden math).
// These are only initialized if missing on the party token.
function deriveStarterVitalsFromStats(stats){
  const GUARD = Number(stats?.GUARD);
  const ECHO = Number(stats?.ECHO);
  const VELOCITY = Number(stats?.VELOCITY);

  const hpMax = clampInt(8 + Math.floor((Number.isFinite(GUARD) ? GUARD : 10) / 2), 6, 30);
  const mpMax = clampInt(Math.floor((Number.isFinite(ECHO) ? ECHO : 10) / 2), 0, 20);
  const stMax = clampInt(8 + Math.floor((Number.isFinite(VELOCITY) ? VELOCITY : 10) / 2), 6, 30);

  return {
    hpCur: hpMax, hpMax,
    mpCur: mpMax, mpMax,
    stCur: stMax, stMax
  };
}

function ensurePartyTokenFor(name, tokens){
  const nm = sanitizeTokenField(String(name || '').trim(), 80) || '';
  if (!nm) return tokens;
  const want = nm.toLowerCase();
  const out = Array.isArray(tokens) ? [...tokens] : [];
  for (const t of out){
    const p = parsePartyToken(t);
    if (p && String(p.name || '').trim().toLowerCase() === want) return out;
  }
  out.push(`party:${nm}`);
  return out;
}

// Initialize/repair the party token's vitals for a character after they lock stats.
// Only fills missing fields; does not overwrite existing cur values.
function ensurePartyVitalsFromStats(tokens, name, stats){
  const nm = sanitizeTokenField(String(name || '').trim(), 80) || '';
  if (!nm) return tokens;

  let out = ensurePartyTokenFor(nm, tokens);

  const want = nm.toLowerCase();
  const derived = deriveStarterVitalsFromStats(stats || {});

  for (let i = 0; i < out.length; i++){
    const parsed = parsePartyToken(out[i]);
    if (!parsed) continue;
    if (String(parsed.name || '').trim().toLowerCase() !== want) continue;

    const hpMax = Number.isFinite(parsed.hpMax) ? parsed.hpMax : derived.hpMax;
    const hpCur = Number.isFinite(parsed.hpCur) ? parsed.hpCur : derived.hpCur;

    const mpMax = Number.isFinite(parsed.mpMax) ? parsed.mpMax : derived.mpMax;
    const mpCur = Number.isFinite(parsed.mpCur) ? parsed.mpCur : derived.mpCur;

    const stMax = Number.isFinite(parsed.stMax) ? parsed.stMax : derived.stMax;
    const stCur = Number.isFinite(parsed.stCur) ? parsed.stCur : derived.stCur;

    const status = String(parsed.status || '').trim() || 'OK';

    out[i] = rebuildPartyToken(parsed.name || nm, hpCur, hpMax, status, mpCur, mpMax, stCur, stMax);
    return out;
  }

  // If we couldn't find/parse an existing token, append a clean one.
  out.push(rebuildPartyToken(nm, derived.hpCur, derived.hpMax, 'OK', derived.mpCur, derived.mpMax, derived.stCur, derived.stMax));
  return out;
}



function buildPcStatsToken(charName, statsObj){
  const nm = sanitizeTokenField(charName, 80) || "Anonymous";
  const order = STAT_KEYS;
  const pairs = [];
  for (const k of order) {
    const v = statsObj?.[k];
    if (v == null) continue;
    pairs.push(`${k}=${String(v).trim()}`);
  }
  return `pc:${nm}|stats:${pairs.join(";")}`;
}

function tokenIsPcForName(token, charName){
  const nm = sanitizeTokenField(charName, 80);
  if (!nm) return false;
  const lowTok = String(token || "").toLowerCase();
  const lowNm = nm.toLowerCase();
  return lowTok.startsWith(`pc:${lowNm}|`) || lowTok === `pc:${lowNm}`;
}

function hasPcStats(tokens, charName){
  for (const t of (tokens || [])) {
    const s = String(t || "").trim();
    if (!tokenIsPcForName(s, charName)) continue;
    if (s.toLowerCase().includes("|stats:")) return true;
  }
  return false;
}

function upsertPcStats(tokens, charName, statsObj){
  const out = [];
  for (const t of (tokens || [])) {
    const s = String(t || "").trim();
    if (tokenIsPcForName(s, charName) && s.toLowerCase().includes("|stats:")) continue;
    out.push(s);
  }
  out.push(buildPcStatsToken(charName, statsObj));
  return out;
}

function parsePcStatsToken(token){
  const s = String(token || "").trim();
  const m = /^pc:([^|]+)\|stats:(.+)$/i.exec(s);
  if (!m) return null;
  const name = String(m[1] || "").trim();
  const body = String(m[2] || "").trim();
  const stats = {};
  for (const part of body.split(';')) {
    const p = String(part || "").trim();
    if (!p) continue;
    const [kRaw, vRaw] = p.split('=');
    const k = String(kRaw || "").trim().toUpperCase();
    const v = Number(String(vRaw || "").trim());
    if (!k) continue;
    if (!Number.isFinite(v)) continue;
    stats[k] = v;
  }
  return { name, stats };
}

function removePcStatsTokenByName(tokens, charName){
  const out = [];
  for (const t of (tokens || [])) {
    const s = String(t || "").trim();
    if (tokenIsPcForName(s, charName) && s.toLowerCase().includes("|stats:")) continue;
    out.push(s);
  }
  return out;
}

function removeAllPcStatsTokens(tokens){
  const out = [];
  for (const t of (tokens || [])) {
    const s = String(t || "").trim();
    const low = s.toLowerCase();
    if (low.startsWith("pc:") && low.includes("|stats:")) continue;
    out.push(s);
  }
  return out;
}

function getPcNamesFromTokens(tokens){
  const names = [];
  const seen = new Set();
  for (const t of (tokens || [])) {
    const s = String(t || "").trim();
    if (!s.toLowerCase().startsWith("pc:")) continue;
    const body = s.slice(3);
    const nm = body.split("|")[0].trim();
    if (!nm) continue;
    const key = nm.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    names.push(nm);
  }
  return names;
}

function rollDie(sides){
  const s = Number(sides);
  if (![6, 20].includes(s)) throw new Error(`Unsupported die: d${s} (AETHERYN uses d6 and d20 only).`);
  try {
    // crypto.randomInt is inclusive of min, exclusive of max
    return crypto.randomInt(1, s + 1);
  } catch {
    return 1 + Math.floor(Math.random() * s);
  }
}

function rollD6(){
  return rollDie(6);
}

function rollD20(){
  return rollDie(20);
}

function rollDice(count, sides){
  const c = Math.max(1, Math.min(200, Number(count) || 1));
  const s = Number(sides);
  const rolls = [];
  for (let i = 0; i < c; i++) rolls.push(rollDie(s));
  return rolls;
}

function roll3d6Sum() {
  const dice = [rollDie(6), rollDie(6), rollDie(6)];
  const total = dice[0] + dice[1] + dice[2];
  return { dice, total };
}

function roll3d6DropLowest() {
  const dice = [rollDie(6), rollDie(6), rollDie(6)];
  const sum = dice[0] + dice[1] + dice[2];
  const dropped = Math.min(dice[0], dice[1], dice[2]);
  const keptSum = sum - dropped;
  return { dice, sum, dropped, total: keptSum };
}

function computeStatsFromRolls(rolls){
  const stats = {};
  const order = STAT_KEYS;
  for (const k of order) {
    const dice = Array.isArray(rolls?.[k]) ? rolls[k].map(n => Number(n)).filter(n => Number.isFinite(n)) : null;
    if (!dice || dice.length !== 3 || dice.some(n => n < 1 || n > 6)) {
      throw new Error(`Invalid dice for ${k}. Expected 3 numbers (1-6).`);
    }
    stats[k] = dice[0] + dice[1] + dice[2];
  }
  return stats;
}

function validateStatTotals(stats){
  const order = STAT_KEYS;
  for (const k of order) {
    const v = Number(stats?.[k]);
    if (!Number.isFinite(v) || v < 3 || v > 18) throw new Error(`Invalid ${k} total: ${stats?.[k]}`);
  }
  return true;
}


function getRes(tokens, resKey) {
  const key = String(resKey || "").trim();
  if (!key) return 0;
  for (const t of (tokens || [])) {
    const s = String(t || "").trim();
    if (!s.toLowerCase().startsWith("res:")) continue;
    // res:Coin_Aurum=17
    const body = s.slice(4).trim();
    const m = body.match(/^([^=]+)=(\d+)$/);
    if (!m) continue;
    const k = String(m[1] || "").trim();
    if (k.toLowerCase() !== key.toLowerCase()) continue;
    return Number(m[2]) || 0;
  }
  return 0;
}

function setRes(tokens, resKey, value) {
  const key = String(resKey || "").trim();
  const v = Math.max(0, Math.floor(Number(value) || 0));
  const out = [];
  let replaced = false;
  for (const t of (tokens || [])) {
    const s = String(t || "").trim();
    if (!s.toLowerCase().startsWith("res:")) {
      out.push(s);
      continue;
    }
    const body = s.slice(4).trim();
    const m = body.match(/^([^=]+)=(\d+)$/);
    if (!m) {
      out.push(s);
      continue;
    }
    const k = String(m[1] || "").trim();
    if (k.toLowerCase() !== key.toLowerCase()) {
      out.push(s);
      continue;
    }
    if (!replaced) {
      out.push(`res:${key}=${v}`);
      replaced = true;
    }
  }
  if (!replaced) out.push(`res:${key}=${v}`);
  return out;
}

function addAssetToken(tokens, asset) {
  const type = String(asset?.type || "").trim();
  const id = String(asset?.id || "").trim();
  const name = String(asset?.name || type || "asset").trim();
  const loc = String(asset?.loc || "").trim();
  const owner = String(asset?.owner || "").trim();
  const cost = Number(asset?.cost || 0) || 0;
  if (!type || !id || !loc) return tokens;
  const line = `asset:${type}|id=${id}|name=${name}|loc=${loc}|owner=${owner}${cost ? `|cost=${cost}` : ""}`;
  return (Array.isArray(tokens) ? tokens : []).concat([line]);
}

function parseAssetTokens(tokens) {
  const out = [];
  for (const t of (tokens || [])) {
    const s = String(t || "").trim();
    const low = s.toLowerCase();
    if (!(low.startsWith("asset:") || low.startsWith("asset="))) continue;

    const body = s.split(/[:=]/).slice(1).join(":").trim();
    const parts = body.split(/\s*\|\s*/).map(x => String(x || "").trim()).filter(Boolean);
    if (!parts.length) continue;

    const a = { type: "", id: "", name: "", loc: "", owner: "", raw: s, meta: {} };

    const first = parts.shift();
    if (/^[^:=]+\s*[:=]/.test(first)) {
      parts.unshift(first);
    } else {
      a.type = String(first || "").trim();
    }

    for (const seg of parts) {
      const m = seg.match(/^([^:=]+)\s*[:=]\s*(.+)$/);
      if (!m) continue;
      const k = String(m[1] || "").trim().toLowerCase();
      const v = String(m[2] || "").trim();
      if (!k) continue;
      if (k === "type" && !a.type) a.type = v;
      else if (k === "id") a.id = v;
      else if (k === "name" || k === "label" || k === "title") a.name = v;
      else if (k === "loc" || k === "location" || k === "area") a.loc = v;
      else if (k === "owner") a.owner = v;
      else a.meta[k] = v;
    }

    if (!a.type || !a.id || !a.loc) continue;
    if (!a.name) a.name = a.type;
    out.push(a);
  }
  return out;
}


function buildUnitToken(u) {
  const name = sanitizeTokenField(String(u?.name || '').trim(), 80);
  if (!name) return '';
  const str = Math.max(0, Math.min(99, Math.floor(Number(u?.str || u?.strength || 0) || 0)));
  const morale = Math.max(-99, Math.min(99, Math.floor(Number(u?.morale || 0) || 0)));
  const supply = sanitizeTokenField(String(u?.supply || 'stable').trim(), 20) || 'stable';
  const loc = sanitizeTokenField(String(u?.loc || '').trim(), 40);
  const owner = sanitizeTokenField(String(u?.owner || '').trim(), 80);

  const parts = [`str=${str}`, `morale=${morale}`, `supply=${supply}`];
  if (loc) parts.push(`loc=${loc}`);
  if (owner) parts.push(`owner=${owner}`);
  return `unit:${name}|${parts.join(';')}`;
}

function parseUnitToken(token) {
  const s = String(token || '').trim();
  const m = /^unit:([^|]+)\|(.+)$/i.exec(s);
  if (!m) return null;
  const name = String(m[1] || '').trim();
  const body = String(m[2] || '').trim();
  const out = { name, str: 0, morale: 0, supply: 'stable', loc: '', owner: '' };
  for (const part of body.split(';')) {
    const p = String(part || '').trim();
    if (!p) continue;
    const [kRaw, vRaw] = p.split('=');
    const k = String(kRaw || '').trim().toLowerCase();
    const v = String(vRaw || '').trim();
    if (k === 'str' || k === 'strength') out.str = Math.floor(Number(v) || 0);
    else if (k === 'morale') out.morale = Math.floor(Number(v) || 0);
    else if (k === 'supply') out.supply = v || out.supply;
    else if (k === 'loc') out.loc = v || '';
    else if (k === 'owner') out.owner = v || '';
  }
  return out;
}

function upsertUnitToken(tokens, u) {
  const out = [];
  const nm = sanitizeTokenField(String(u?.name || '').trim(), 80);
  if (!nm) return Array.isArray(tokens) ? tokens : [];
  const key = nm.toLowerCase();
  for (const t of (tokens || [])) {
    const s = String(t || '').trim();
    const low = s.toLowerCase();
    if (low.startsWith('unit:')) {
      const parsed = parseUnitToken(s);
      if (parsed && String(parsed.name || '').trim().toLowerCase() === key) continue;
    }
    out.push(s);
  }
  out.push(buildUnitToken({ ...u, name: nm }));
  return out;
}

function removeUnitToken(tokens, name) {
  const nm = sanitizeTokenField(String(name || '').trim(), 80);
  if (!nm) return Array.isArray(tokens) ? tokens : [];
  const key = nm.toLowerCase();
  const out = [];
  for (const t of (tokens || [])) {
    const s = String(t || '').trim();
    const low = s.toLowerCase();
    if (!low.startsWith('unit:')) { out.push(s); continue; }
    const parsed = parseUnitToken(s);
    if (parsed && String(parsed.name || '').trim().toLowerCase() === key) continue;
    out.push(s);
  }
  return out;
}


function assetAccessibleToActor(asset, actorName) {
  const owner = String(asset?.owner || "").trim();
  if (!owner) return true; // public
  const o = owner.toLowerCase();
  if (o === "party" || o === "group" || o === "all") return true;
  const me = String(actorName || "").trim().toLowerCase();
  return !!me && o === me;
}

function findUsableHouseAsset(tokens, { actorName, loc, assetId } = {}) {
  const assets = parseAssetTokens(tokens);
  const L = String(loc || "").trim();
  const idWant = String(assetId || "").trim();

  const atLoc = assets.filter(a => String(a.loc || "").trim().toLowerCase() === L.toLowerCase());
  const houses = atLoc.filter(a => {
    const ty = String(a.type || "").toLowerCase();
    return ty.includes("house") || ty === "home";
  });
  const usable = houses.filter(a => assetAccessibleToActor(a, actorName));
  if (!usable.length) return null;

  if (idWant) {
    const found = usable.find(a => String(a.id || "").trim().toLowerCase() === idWant.toLowerCase());
    if (found) return found;
  }
  return usable[0];
}

function makeId(prefix = "A") {
  return `${prefix}${Math.random().toString(16).slice(2, 7).toUpperCase()}${Date.now().toString(16).slice(-4).toUpperCase()}`;
}

function appendBookEntry(roomId, entry) {
  const roomState = getRoomState(roomId);
  if (!roomState.book) roomState.book = { entries: [], meta: normalizeBookMeta(null, []) };
  if (!roomState.book.meta) roomState.book.meta = normalizeBookMeta(null, roomState.book.entries);
  roomState.book.entries.push({
    ts: new Date().toISOString(),
    kind: String(entry?.kind || "narration"),
    text: String(entry?.text || "").trim(),
    meta: entry?.meta || null,
  });

  // Trim runaway logs (keeps the most recent 2000 entries)
  if (roomState.book.entries.length > 2000) {
    roomState.book.entries = roomState.book.entries.slice(-2000);
  }

  saveBook(roomId, roomState.book.entries, roomState.book.meta);

  // Real-time Book updates for in-page Book tab
  try {
    const text = renderBookText(roomState.book.entries || []);
    io.to(roomId).emit("book_update", { roomId, text });
  } catch {}
}

function getActorName(roomState, socket) {
  const sid = socket?.id;
  const joinName = String(socket?.data?.name || "Anonymous");
  // Prefer a stable socket-bound character name (survives reconnects if client sends it on join).
  const sockChar = String(socket?.data?.charName || "").trim();
  const intakeChar = String(roomState?.intakePlayers?.[sid]?.answers?.q9 || "").trim();
  return sockChar || intakeChar || joinName;
}

function normalizeActorName(roomState, socket) {
  // Canonicalize actor name to the roster when possible (prevents solo "waiting for players" loops
  // caused by joinName/charName mismatches across reconnects).
  let actor = getActorName(roomState, socket);
  const roster = Array.isArray(roomState?.playerCharNames) ? roomState.playerCharNames : [];

  // If we're in STATS and there is exactly one pc:...|stats: token, treat that as canonical for this socket.
  // This prevents drift where a player rolled stats under one name and reconnects under another.
  try {
    const soloLike = !!roomState?.isSingle || Number(roomState?.expectedPlayers || 0) === 1 || roster.length === 1;
    if (roomState && hasModeToken(roomState.canon?.tokens || [], "STATS") && soloLike) {
      const pcStatsNames = [];
      for (const t of (roomState.canon?.tokens || [])) {
        const parsed = parsePcStatsToken(t);
        if (parsed && parsed.name) pcStatsNames.push(String(parsed.name).trim());
      }
      const uniq = Array.from(new Set(pcStatsNames.filter(Boolean).map(n => sanitizeTokenField(n, 80).toLowerCase())));
      if (uniq.length === 1) {
        const exact = pcStatsNames.find(n => sanitizeTokenField(n, 80).toLowerCase() === uniq[0]);
        if (exact) {
          try { socket.data.charName = exact; } catch {}
          return exact;
        }
      }
    }
  } catch {}

  // Solo: if exactly one roster name exists, always use it.
  if (roster.length === 1) {
    const r0 = String(roster[0] || "").trim();
    if (r0) {
      try { socket.data.charName = r0; } catch {}
      return r0;
    }
  }

  const actorKey = sanitizeTokenField(actor, 80).toLowerCase();
  if (roster.length && actorKey) {
    for (const r of roster) {
      const rk = sanitizeTokenField(r, 80).toLowerCase();
      if (rk && rk === actorKey) {
        const rr = String(r || "").trim();
        if (rr) {
          try { socket.data.charName = rr; } catch {}
          return rr;
        }
      }
    }
  }

  // Fallback: trim whitespace for stability.
  actor = String(actor || "").trim() || "Anonymous";
  try { socket.data.charName = actor; } catch {}
  return actor;
}


// -------------------- RULEKEEPER: rules + state update --------------------
const PROTECTED_TOKEN_PREFIXES = [
  'asset:', 'asset=',
  'stash:', 'stash=',
  'res:', 'res=',
  'inv:', 'inv=',
  'eq:', 'eq=',
  'equip:', 'equip=',
  'loc:', 'loc=',
  'time:', 'time=',
  'clock:', 'clock=',
  'day:', 'day=',
  'pressure:', 'pressure=',
  'residue:', 'residue=',
  'pos:', 'pos=',
  'hp:', 'hp=',
  'mp:', 'mp=',
  'stamina:', 'stamina=',
  'party:', 'party=',
  'pc:', 'pc=',
  'pcbio:', 'pcbio=',
  'unit:', 'unit=',
  'cfg:', 'cfg=',
  'mode:', 'mode=',
  'flag:', 'flag='
];
// -------------------- AI workload controls --------------------
// Goal: fewer LLM calls and less redundant context.
// Modes:
//  - unified (default): one LLM call per player action (state + narration + choices)
//  - split: rules + narration (2 calls) (legacy)
//  - full: bookscribe + rules + narration (3 calls) (legacy)
const AI_PIPELINE = String(process.env.AI_PIPELINE || "unified").trim().toLowerCase();

// Bookscribe (player choice lines in the Book transcript):
//  - local (default): cheap local rewrite (no LLM call)
//  - llm: use the book model to rewrite actions
//  - off: do not rewrite; store raw action
const BOOKSCRIBE_MODE = String(process.env.BOOKSCRIBE_MODE || "local").trim().toLowerCase();

// Unified call output cap
const UNIFIED_MAX_TOKENS = Number(process.env.UNIFIED_MAX_TOKENS || 1400);

// Retrieval tuning for unified pipeline (smaller = less context work for the model)
const RETRIEVE_K_UNIFIED = Number(process.env.RETRIEVE_K_UNIFIED || Math.min(4, Number(process.env.RETRIEVE_K || 6)));

// Build a conservative list of party:* tokens that should exist based on server-known roster/intake.
// Purpose: if a new player joins (or intake just completed) and the model output doesn't yet include
// a party token for them, we can merge them into canon deterministically.
function buildCandidatePartyTokens(roomState) {
  const out = [];
  const seen = new Set();

  const addName = (name) => {
    const nm = sanitizeTokenField(String(name || '').trim(), 80);
    if (!nm) return;
    const key = nm.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(`party:${nm}`);
  };

  try {
    const roster = Array.isArray(roomState?.playerCharNames) ? roomState.playerCharNames : [];
    for (const n of roster) addName(n);
  } catch {}

  // Fallback during/around intake processing.
  try {
    const intake = roomState?.intakePlayers && typeof roomState.intakePlayers === 'object' ? roomState.intakePlayers : null;
    if (intake) {
      for (const sid of Object.keys(intake)) {
        const p = intake[sid] || {};
        const a = p.answers || {};
        addName(a.q9 || p.joinName || '');
      }
    }
  } catch {}

  // Fallback: if stats tokens exist, treat their names as party members.
  try {
    const toks = Array.isArray(roomState?.canon?.tokens) ? roomState.canon.tokens : [];
    for (const t of toks) {
      const parsed = parsePcStatsToken(t);
      if (parsed?.name) addName(parsed.name);
    }
  } catch {}

  return out;
}



async function callLLMUnifiedTurn({ roomId, playerText, actorName }) {
  const roomState = getRoomState(roomId);
  const candidatePartyTokens = buildCandidatePartyTokens(roomState);
  const continuity = getCompactContinuity(roomId, { actor: actorName || "" });
  const recentBeatsText = (continuity.recent_beat_summaries || []).map((b, i) => `${i + 1}) ${b}`).join("\n") || "(empty)";

  const queryText =
    `${continuity.scene_summary ? ("SCENE_SUMMARY:\n" + continuity.scene_summary + "\n\n") : ""}` +
    `${continuity.last_narration_snippet ? ("RECENT_NARRATION:\n" + continuity.last_narration_snippet + "\n\n") : ""}` +
    `PLAYER_INPUT:\n${playerText}\n\nSNAPSHOT_TOKENS:\n${continuity.snapshotTokens.join("\n")}`;

  const retrieved = retrieveCanonChunksWithK(queryText, RETRIEVE_K_UNIFIED);
  const canonBlock = retrieved.map(c => `\n\n[CANON_CHUNK ${c.id}]\n${c.text}`).join("");

  const system = `
You are AETHERYN_UNIFIED_GM.
You must do BOTH jobs in ONE response:
1) Update factual state (canon_tokens + ops)
2) Write cinematic narration (narration)

ACTOR_NAME (who sent PLAYER_INPUT):
${sanitizeTokenField(actorName || '', 80) || '(unknown)'}

CONTINUITY_MEMORY (not authoritative; if conflict, Canon/Tokens win):
SCENE_SUMMARY:
${continuity.scene_summary || "(empty)"}

RECENT_NARRATION_SNIPPET:
${continuity.last_narration_snippet || "(empty)"}

RECENT_BEAT_SUMMARIES:
${recentBeatsText}

ALWAYS READ FIRST (binding index + usage rules):
${INDEX_FIRST}

RETRIEVED CANON CHUNKS (binding where applicable):
${canonBlock}

OUTPUT REQUIREMENT (STRICT):
Return ONLY a single valid JSON object (no markdown, no extra text).
Your output must start with { and end with }.

IMPORTANT (SIZE + RELIABILITY):
- Prefer to OMIT "canon_tokens". If you omit it (or set it to null), the server will keep the current tokens and apply your ops[].
- Only include "canon_tokens" if you are adding small, non-protected informational tokens.
- Never include protected token families in canon_tokens: loc/time/clock/day/pressure/residue/pos/hp/mp/stamina/party/res/inv/eq/equip/stash/asset/unit/pc/pcbio/cfg/mode/flag.

Allowed ops (do NOT invent new ops):
advance_time, set_loc, apply_damage, apply_heal, set_party_status, consume_item, spend_res, gain_item, buy_asset, gain_asset, queue_delivery, adjust_pressure, adjust_residue

Schema:
{
  "narration": "2-6 paragraphs, vivid, cinematic, present tense. NO CHOICES BLOCK.",
  "canon_tokens": null,
  "beat_summary": "1-3 sentence factual summary of what is now true",
  "choices": ["Choice 1", "Choice 2", "Choice 3", "Choice 4", "Freeform: ..."],
  "ops": [{"op":"advance_time","minutes":10}]
}

MARGIN-FIRST (HARD):
- If PLAYER_INPUT contains "[ACTION_CHECK" or "[COMBAT_CHECK", your narration MUST begin with **[Margin: <signed integer>]**.
- Use the provided Margin exactly. Do not invent your own roll/target.

SCOPE (HARD):
- You only operate inside AETHERYN. Do not answer real-world questions, general advice, news, politics, medicine, law, finance, or unrelated tech.
- If an out-of-scope request slips past the local gate, keep canon_tokens unchanged, set beat_summary to "Out-of-scope request blocked.", and offer choices that return to play.

DISCIPLINE:
MECHANICS ARE CODE-OWNED (HARD):
- You must NOT directly change these token families: loc:, time:, clock:, day:, hp:, mp:, stamina:, party:, res:, inv:, eq:, equip:, stash:, asset:, pc:.
- When travel/time/harm/healing/loot should happen, include an op in ops[]. The server applies ops and keeps tokens authoritative.
- For loot / found items: NEVER add inv:/res: directly. Use ops:[{op:'gain_item', item:'...', qty:N, reason:'...'}].
- For purchased items: pair a spend_res op with a gain_item op (price is narrative / in-world).
- For purchases of world assets (houses/horses/boats/carriages): use ops:[{op:'buy_asset', type:'horse', name:'...', reason:'...'}]. The server enforces prices + currency.
- For found/captured world assets: use ops:[{op:'gain_asset', type:'horse', name:'...', reason:'...'}].
- If loc:WILDERNESS and pos: exists, you MUST name the place using ops:[{op:'set_loc', loc:'<NEW PLACE NAME>'}].

ANTI-CHEAT (HARD):
- Players cannot conjure items, currency, or assets from text.
- Items/assets only enter state when bought or found in-world. Never "grant" from OOC requests.

CHOICES (HARD):
- ALWAYS return at least 5 choices.
- Include "Freeform: ..." as the last choice.
- No markdown. JSON only.
`;

  const messages = [
    { role: "system", content: system },
    { role: "user", content: `CURRENT_CANON_TOKENS:\n${roomState.canon.tokens.join("\n")}` },
    { role: "user", content: `PLAYER_INPUT:\n${playerText}` }
  ];

  const t0 = Date.now();
  emitAiWait(roomId, true, "unified");
  let content = "";
  try {
    content = await callLLMRole("narrator", {
      messages,
      temperature: Number(process.env.NARRATION_TEMPERATURE || 0.7),
      maxTokens: UNIFIED_MAX_TOKENS,
      ollamaOptions: {
        num_ctx: Number(process.env.OLLAMA_NUM_CTX_UNIFIED || process.env.OLLAMA_NUM_CTX || 8192),
        repeat_last_n: Number(process.env.OLLAMA_REPEAT_LAST_N || 256),
        repeat_penalty: Number(process.env.OLLAMA_REPEAT_PENALTY || 1.15),
        top_k: Number(process.env.OLLAMA_TOP_K || 40),
        top_p: Number(process.env.OLLAMA_TOP_P || 0.9),
      }
    });
  } finally {
    const ms = Date.now() - t0;
    emitAiWait(roomId, false, "unified", `${ms}ms`);
  }

  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    const recovered = extractFirstJsonObject(content);
    if (recovered) {
      parsed = recovered;
    } else {
      // Provider/model returned something non-JSON. Do NOT crash the turn.
      // Keep state unchanged and treat the raw text as narration.
      const raw = String(content || "").trim();
      const fallbackNarr = splitNarrationFromChoices(raw).narration || raw;
      const fallbackChoices = Array.isArray(roomState.lastChoices) && roomState.lastChoices.length
        ? roomState.lastChoices
        : [
            "Look around",
            "Talk to someone nearby",
            "Move cautiously forward",
            "Check your gear",
            "Freeform: (type your action)",
          ];
      return {
        canon_tokens: roomState.canon.tokens,
        beat_summary: "Model output could not be parsed; state unchanged.",
        choices: fallbackChoices,
        narration: fallbackNarr || "The narrator falters—no clear response arrives. Try again.",
      };
    }
  }

  const prevTokens = Array.isArray(roomState.canon.tokens) ? [...roomState.canon.tokens] : [];
  let nextTokens = Array.isArray(parsed.canon_tokens) ? parsed.canon_tokens : prevTokens;

  nextTokens = preserveProtectedTokens(prevTokens, nextTokens, PROTECTED_TOKEN_PREFIXES);
  nextTokens = mergeNewPartyMembers(prevTokens, nextTokens, candidatePartyTokens);
  nextTokens = enforceNoFreeGainsWithStashAndEq(prevTokens, nextTokens);

  try {
    nextTokens = applyOpsToTokens(roomId, prevTokens, nextTokens, Array.isArray(parsed.ops) ? parsed.ops : [], { actorName: actorName || '', playerText });
  } catch {}

  roomState.canon.tokens = nextTokens;
  if (Array.isArray(parsed.choices)) roomState.lastChoices = parsed.choices;
  saveRoomStateFile(roomId);

  return {
    canon_tokens: roomState.canon.tokens,
    beat_summary: String(parsed.beat_summary || ""),
    choices: Array.isArray(parsed.choices) ? parsed.choices : [],
    narration: String(parsed.narration || "").trim()
  };
}

async function callLLMForState({ roomId, playerText, actorName }) {
  const roomState = getRoomState(roomId);
  const candidatePartyTokens = buildCandidatePartyTokens(roomState);
  const continuity = getCompactContinuity(roomId, { actor: actorName || '' });
  const recentBeatsText = (continuity.recent_beat_summaries || []).map((b, i) => `${i + 1}) ${b}`).join("\n") || "(empty)";

  const queryText = `${continuity.scene_summary ? ("SCENE_SUMMARY:\n" + continuity.scene_summary + "\n\n") : ""}${continuity.last_narration_snippet ? ("RECENT_NARRATION:\n" + continuity.last_narration_snippet + "\n\n") : ""}PLAYER_INPUT:\n${playerText}\n\nSNAPSHOT_TOKENS:\n${continuity.snapshotTokens.join("\n")}`;
  const isIntakeTranscript = /^\s*INTAKE_COMPLETE/m.test(String(playerText || ""));
  const retrieved = isIntakeTranscript ? retrieveCanonChunksWithK(queryText, RETRIEVE_K_INTAKE) : retrieveCanonChunks(queryText);

  const canonBlock = retrieved.map(c => `\n\n[CANON_CHUNK ${c.id}]\n${c.text}`).join("");

  const system = `
You are AETHERYN_RULEKEEPER.
Your job: run AETHERYN rules and update factual state. You do NOT write flashy prose.

ACTOR_NAME (who sent PLAYER_INPUT):
${sanitizeTokenField(actorName || '', 80) || '(unknown)'}

CONTINUITY_MEMORY (not authoritative; if conflict, Canon/Tokens win):
SCENE_SUMMARY:
${continuity.scene_summary || "(empty)"}

RECENT_NARRATION_SNIPPET:
${continuity.last_narration_snippet || "(empty)"}

RECENT_BEAT_SUMMARIES:
${recentBeatsText}

ALWAYS READ FIRST (binding index + usage rules):
${INDEX_FIRST}

RETRIEVED CANON CHUNKS (binding where applicable):
${canonBlock}

OUTPUT REQUIREMENT (STRICT):
Return ONLY a single valid JSON object (no markdown, no extra text).
Your output must start with { and end with }.

IMPORTANT (SIZE + RELIABILITY):
- Prefer to OMIT "canon_tokens". If you omit it (or set it to null), the server will keep the current tokens and apply your ops[].
- Only include "canon_tokens" if you are adding small, non-protected informational tokens.
- Never include protected token families in canon_tokens: loc/time/clock/day/pressure/residue/pos/hp/mp/stamina/party/res/inv/eq/equip/stash/asset/unit/pc/pcbio/cfg/mode/flag.

Allowed ops (do NOT invent new ops):
advance_time, set_loc, apply_damage, apply_heal, set_party_status, consume_item, spend_res, gain_item, buy_asset, gain_asset, queue_delivery, adjust_pressure, adjust_residue

Schema:
{
  "canon_tokens": null,
  "beat_summary": "1-3 sentence factual summary of what is now true",
  "choices": ["Choice 1", "Choice 2", "Choice 3", "Choice 4", "Freeform: ..."],
  "ops": [{"op":"advance_time","minutes":10}]
}

SCOPE (HARD):
- You only operate inside AETHERYN. Do not answer real-world questions, general advice, news, politics, medicine, law, finance, or unrelated tech.
- If an out-of-scope request slips past the local gate, keep canon_tokens unchanged, set beat_summary to "Out-of-scope request blocked.", and offer choices that return to play.

DISCIPLINE:
MECHANICS ARE CODE-OWNED (HARD):
- You must NOT directly change these token families: loc:, time:, clock:, day:, hp:, mp:, stamina:, party: (HP numbers), res:, inv:, eq:, equip:, stash:, asset:.
- When travel/time/harm/healing/loot should happen, describe it in beat_summary and include an op in ops[]. The server applies ops and keeps tokens authoritative.
- For loot / found items: NEVER add inv:/res: directly. Use ops:[{op:'gain_item', item:'...', qty:N, reason:'...'}].
- For purchased items: pair a spend_res op with a gain_item op (price is narrative / in-world).
- For purchases of world assets (houses/horses/boats/carriages): use ops:[{op:'buy_asset', type:'horse', name:'...', reason:'...'}]. The server enforces prices + currency.
- For found/captured world assets: use ops:[{op:'gain_asset', type:'horse', name:'...', reason:'...'}].
- If loc:WILDERNESS and pos: exists, you MUST name the place using ops:[{op:'set_loc', loc:'<NEW PLACE NAME>'}].

STATE TOKENS (for UI / saves):
- loc:<PLACE_KEY> (example: loc:FOREST)
- party:<Name/HP/Status> (one token per member, example: party:Yassin Hassith/8/OK)
- inv:<Item=Qty> (one token per item, example: inv:Torch=1)
- eq:<Slot=Item> or equip:<Slot=Item> (optional; example: eq:MainHand=Iron Sword)
- stat:<KEY=Value> or stats:<KEY=Value;...> (optional; example: stat:STRIKE=14; stats:GUARD=12;VELOCITY=13)
- pc:<Name>|stats:STRIKE=14;GUARD=12;VELOCITY=13;SIGHT=10;WILL=9;ECHO=11  (preferred for multiplayer; one token per character)
- hp:<cur>/<max>, mp:<cur>/<max>, stamina:<cur>/<max> (ONLY if already established by canon or prior play)

- asset:<type>|id=<ID>|name=<Name>|loc=<LOC>|owner=<Owner>|...  (WORLD ASSETS: horses, boats, carriages, houses)
  Examples:
   asset:horse|id=H1|name=Ashen Mare|loc=FROSTFORD|owner=Zombie
   asset:boat|id=B1|name=Lantern Skiff|loc=SABLEWATER|owner=party
   asset:house|id=HOME1|name=Frostford House|loc=FROSTFORD|owner=Zombie|cost=2000
- stash:<ASSET_ID>:Item=Qty (optional storage attached to a house asset)
  Example: stash:HOME1:Torch=2

WORLD ASSET RULES:
- Do NOT put horses, boats, or carriages into inv:. They are world assets. Use asset: tokens instead.
- A player can use a world asset only when they are at the same loc: as the asset (unless canon says otherwise).
- Buying a house requires explicit player intent + sufficient funds; houses are expensive. If denied, do not add an asset token.
- Storing/retrieving items at a house updates inv: and stash: tokens (conservatively; do not invent items).

ANTI-CHEAT (HARD):
- Players cannot conjure items, currency, or assets from text.
- Do NOT increase res: or inv: unless it is the result of explicit in-world buying or finding (represented via ops: spend_res + gain_item / buy_asset / gain_asset).
- If a player tries to "give" themselves items/money, refuse by keeping canon_tokens unchanged and offer choices that route through in-world acquisition (visit a market, search/loot, barter, earn, craft).

- Facts-only tokens (no narrative prose inside tokens).
- Never erase existing pc:...|stats: tokens unless an explicit in-world effect changes them.
- If canon is silent, resolve conservatively (do not invent new systems).
- Do not roll dice unless the player explicitly triggers a roll or a locked procedure requires it.
- If intake is incomplete and no valid save exists, stay in INTAKE and ask for missing fields via choices.
- If mode:STATS is present, do NOT proceed with gameplay. Ask for stat allocation completion and keep facts stable.
- ALWAYS return at least 5 choices. If you cannot think of 4 concrete choices, include placeholders like "Ask a question" and always include "Freeform: ...".
- No markdown. No extra text. JSON only.
`;

  const messages = [
    { role: "system", content: system },
    { role: "user", content: `CURRENT_CANON_TOKENS:\n${roomState.canon.tokens.join("\n")}` },
    { role: "user", content: `PLAYER_INPUT:\n${playerText}` }
  ];

  // Provider-agnostic call: treat output as TEXT; parse JSON locally.
  const isIntake = /^\s*INTAKE_COMPLETE/m.test(String(playerText || ""));
  const baseTimeoutMs = Number(process.env.LLM_TIMEOUT_MS || 120000);
  const intakeTimeoutMs = Number(process.env.LLM_TIMEOUT_MS_INTAKE || (baseTimeoutMs * 2));
  const t0 = Date.now();
  emitAiWait(roomId, true, "rules");
  let content = "";
  try {
    content = await callLLMRole("rules", {
      messages,
      temperature: Number(process.env.RULES_TEMPERATURE || 0.1),
      maxTokens: Number(process.env.RULES_MAX_TOKENS || 600),
      timeoutMs: isIntake ? intakeTimeoutMs : undefined,
      ollamaOptions: {
        num_ctx: Number(process.env.OLLAMA_NUM_CTX_RULES || process.env.OLLAMA_NUM_CTX || 4096),
        repeat_last_n: Number(process.env.OLLAMA_REPEAT_LAST_N || 256),
        repeat_penalty: Number(process.env.OLLAMA_REPEAT_PENALTY || 1.15),
        top_k: Number(process.env.OLLAMA_TOP_K || 40),
        top_p: Number(process.env.OLLAMA_TOP_P || 0.9),
      }
    });
  } finally {
    const ms = Date.now() - t0;
    emitAiWait(roomId, false, "rules", `${ms}ms`);
  }

  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    const recovered = extractFirstJsonObject(content);
    if (recovered) {
      parsed = recovered;
    } else {
      throw new Error(`Rulekeeper did not return valid JSON. Got:\n${content.slice(0, 1200)}`);
    }
  }

  const prevTokens = Array.isArray(roomState.canon.tokens) ? [...roomState.canon.tokens] : [];
  let nextTokens = Array.isArray(parsed.canon_tokens) ? parsed.canon_tokens : prevTokens;
  // Anti-cheat: the model cannot mutate protected state directly (even for host).
  // All gains must flow through code-authoritative ops (gain_item / buy_asset / gain_asset / spend_res etc).
  nextTokens = preserveProtectedTokens(prevTokens, nextTokens, PROTECTED_TOKEN_PREFIXES);
  nextTokens = mergeNewPartyMembers(prevTokens, nextTokens, candidatePartyTokens);
  nextTokens = enforceNoFreeGainsWithStashAndEq(prevTokens, nextTokens);

  // Apply code-authoritative ops from the rulekeeper (damage/heal/time/loc/loot requests).
  try {
    nextTokens = applyOpsToTokens(roomId, prevTokens, nextTokens, Array.isArray(parsed.ops) ? parsed.ops : [], { actorName: actorName || '', playerText });
  } catch {}

  roomState.canon.tokens = nextTokens;
  if (Array.isArray(parsed.choices)) roomState.lastChoices = parsed.choices;
  saveRoomStateFile(roomId);

  return {
    canon_tokens: roomState.canon.tokens,
    beat_summary: String(parsed.beat_summary || ""),
    choices: Array.isArray(parsed.choices) ? parsed.choices : []
  };
}

// -------------------- NARRATOR (LLM, provider-agnostic) --------------------
async function callLLMForNarration({ roomId, playerText, rulesResult, actorName }) {
  const continuity = getCompactContinuity(roomId, { actor: actorName || '' });
  const bookEvidence = buildBookEvidence(roomId, `${continuity.scene_summary || ""}\n${continuity.last_narration_snippet || ""}\n${playerText || ""}\n${JSON.stringify(rulesResult || {}, null, 0)}`);

  const system = `
You are AETHERYN_NARRATOR.
Write vivid, cinematic narration, but NEVER change facts.
Facts come ONLY from RULES_RESULT.

MARGIN-FIRST (HARD):
- If PLAYER_INPUT contains "[ACTION_CHECK" or "[COMBAT_CHECK", begin narration with **[Margin: <signed integer>]** using the provided Margin exactly.
- Do not invent dice, targets, or modifiers.

Use CONTINUITY_MEMORY to stay consistent with prior scenes.
Use BOOK_LOOKUP_EVIDENCE to resolve details from prior play.
If BOOK_LOOKUP_EVIDENCE and CONTINUITY_MEMORY conflict with RULES_RESULT, RULES_RESULT wins.

ANTI-ASSUMPTION:
- Do NOT guess. If a critical detail is missing after checking BOOK_LOOKUP_EVIDENCE, ask a single clear question inside narration (then still print CHOICES exactly).

SCOPE:
- You do not answer out-of-game topics. If the player tries to leave AETHERYN, respond with a brief refusal and return to choices.

Format:
1) Narration (2-6 paragraphs)
2) Then: "CHOICES:" and list the provided choices exactly, one per line.
`;

  const user = `
CONTINUITY_MEMORY:
SCENE_SUMMARY:
${continuity.scene_summary || "(empty)"}

RECENT_NARRATION_SNIPPET:
${continuity.last_narration_snippet || "(empty)"}

BOOK_LOOKUP_EVIDENCE (verbatim excerpts; may be empty):
${bookEvidence || "(empty)"}

PLAYER_INPUT:
${playerText}

RULES_RESULT (authoritative facts):
${JSON.stringify(rulesResult, null, 2)}
`;

  const t0 = Date.now();
  emitAiWait(roomId, true, "narrator");
  let text = "";
  try {
    text = await callLLMRole("narrator", {
      messages: [
        { role: "system", content: system },
        { role: "user", content: user }
      ],
      temperature: Number(process.env.NARRATION_TEMPERATURE || 0.7),
      maxTokens: Number(process.env.NARRATION_MAX_TOKENS || 1200),
      ollamaOptions: {
        num_ctx: Number(process.env.OLLAMA_NUM_CTX_NARRATOR || process.env.OLLAMA_NUM_CTX || 8192),
        repeat_last_n: Number(process.env.OLLAMA_REPEAT_LAST_N || 256),
        repeat_penalty: Number(process.env.OLLAMA_REPEAT_PENALTY || 1.15),
        top_k: Number(process.env.OLLAMA_TOP_K || 40),
        top_p: Number(process.env.OLLAMA_TOP_P || 0.9),
      }
    });
  } finally {
    const ms = Date.now() - t0;
    emitAiWait(roomId, false, "narrator", `${ms}ms`);
  }
  return text;
}

async function callNarration({ roomId, playerText, rulesResult, actorName }) {
  const provider = normProvider(effectiveNarratorProvider());
  const text = await callLLMForNarration({ roomId, playerText, rulesResult, actorName });
  const from = String(provider || "LLM").toUpperCase();
  return { from, text };
}

// -------------------- Auto-kickoff (post-STATS) --------------------
// UX goal: after mandatory stat allocation, the game should immediately open with narration + choices.
// We only do this if the room is entering PLAY and the Book has no narration yet.
function roomHasAnyNarration(roomState) {
  try {
    const entries = roomState?.book?.entries;
    if (!Array.isArray(entries) || !entries.length) return false;
    return entries.some(e => String(e?.kind || "").toLowerCase() === "narration");
  } catch {
    return false;
  }
}


function getPartyNamesFromTokens(tokens){
  const names = [];
  const seen = new Set();
  for (const t of (tokens || [])) {
    const p = parsePartyToken(t);
    if (!p || !p.name) continue;
    const nm = sanitizeTokenField(String(p.name).trim(), 80);
    if (!nm) continue;
    const k = nm.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    names.push(nm);
  }
  return names;
}

function ensureStarterLoadout(roomId){
  const st = getRoomState(roomId);
  let tokens = Array.isArray(st.canon.tokens) ? [...st.canon.tokens] : [];

  // Only seed gear on truly fresh runs.
  const inv = parseInvMap(tokens);
  if (inv.size > 0) return false;

  const party = getPartyNamesFromTokens(tokens);
  const partyCount = Math.max(1, party.length || Number(st.expectedPlayers || 0) || 1);

  // Starter pack (per player).
  const starter = [
    ['Torch', 1],
    ['Rations', 3],
    ['Waterskin', 1],
    ['Rope', 1],
    ['Tinder Kit', 1],
    ['Bandage', 2],
    ['Rusty Knife', 1],
  ];

  // Strip any stray inv tokens then append a clean starter set.
  tokens = tokens.filter(t => !String(t || '').toLowerCase().startsWith('inv:'));
  for (const [name, qty] of starter){
    const nm = sanitizeTokenField(String(name || '').trim(), 80);
    const q = Math.max(0, Math.floor(Number(qty) || 0)) * partyCount;
    if (!nm || !q) continue;
    tokens.push(`inv:${nm}=${q}`);
  }

  // Give a small travel stake (currency) so buying basics isn't dead on arrival.
  try {
    const res = parseResMap(tokens);
    const k = String(ASSET_CURRENCY || 'Coin_Aurum').trim().toLowerCase();
    if (!res.has(k)) {
      tokens.push(`res:${ASSET_CURRENCY}=${20 * partyCount}`);
    }
  } catch {}

  st.canon.tokens = tokens;
  saveRoomStateFile(roomId);
  return true;
}


async function autoStartPlayIfNeeded(roomId, { reason = "" } = {}) {
  const st = getRoomState(roomId);
  if (!hasModeToken(st.canon.tokens, "PLAY")) return false;

  // Prevent duplicate kickoff (race: multiple sockets submitting stats at once).
  if (st._autoPlayStarted) return false;

  // Only auto-kickoff brand-new runs (no narration yet).
  if (roomHasAnyNarration(st)) {
    st._autoPlayStarted = true;
    saveRoomStateFile(roomId);
    return false;
  }

  st._autoPlayStarted = true;
  st._autoPlayStartedAt = Date.now();
  if (reason) st._autoPlayReason = String(reason).slice(0, 80);
  saveRoomStateFile(roomId);

    // Seed baseline starter gear/resources (code-authoritative, no model).
  try { ensureStarterLoadout(roomId); } catch {}

// Ensure the Book has a Chapter/Scene scaffold before the first narration.
  ensureChapterOpen(roomId);

  const includePrologue = !st._prologueDelivered;

  const playerText =
    "BEGIN_PLAY: Intake and stat allocation are complete. Start with a strong cold-open: the party comes to themselves at a weathered dock or shoreline at dawn (salt air, wet wood, distant bells). Memory is patchy—names and instincts remain, but the why/how is uncertain. Establish immediate sensory detail, a clear short-term problem, and a sense of danger or urgency. Do NOT invent new items beyond the starter gear in canon tokens. Set/confirm a sensible loc: token if missing. Provide 6+ concrete choices, including at least one: look/investigate, talk, move, hide, check gear, and Freeform.";

  let from = String(normProvider(effectiveNarratorProvider()) || "LLM").toUpperCase();

  if (AI_PIPELINE === "unified") {
    // Unified kickoff: one call
    const uni = await callLLMUnifiedTurn({ roomId, playerText, actorName: "SYSTEM" });
    let choices = Array.isArray(uni.choices) ? uni.choices : [];
    if (!choices.length) choices = [
      "Look around",
      "Talk to someone nearby",
      "Move cautiously forward",
      "Check your gear",
      "Freeform: (type your action)"
    ];
    const hasFreeform = choices.some(c => String(c||"").toLowerCase().startsWith("freeform"));
    if (!hasFreeform) choices.push("Freeform: (type your action)");

    let narr = String(uni.narration || "").trim();
    narr = splitNarrationFromChoices(narr).narration || narr;

    if (includePrologue) {
      try { appendBookEntry(roomId, { kind: "prologue", text: LOCKED_PROLOGUE_TEXT }); } catch {}
      try { st._prologueDelivered = true; } catch {}
      narr = `${LOCKED_PROLOGUE_TEXT}\n\n${narr}`;
    }

    const narration = `${narr}\n\nCHOICES:\n- ${choices.join("\n- ")}`;

    const clean = splitNarrationFromChoices(narration).narration;
    const bookClean = bookStripInteractivePrompts(clean);
    if (bookClean) appendBookEntry(roomId, { kind: "narration", text: bookClean });

    onBeatComplete(roomId, uni.canon_tokens);
    pushBeatSummary(roomId, uni.beat_summary);
    rollupSceneOnSceneAdvance(roomId);
    maybeSummarizeSceneAsync(roomId);
    saveRoomStateFile(roomId);

    io.to(roomId).emit("narration", {
      from,
      text: narration,
      canon_tokens: uni.canon_tokens,
      beat_summary: uni.beat_summary,
      choices,
      book_meta: getRoomState(roomId).book?.meta || null,
    });

    return true;
  }

  const rulesResult = await callLLMForState({ roomId, playerText, actorName: "SYSTEM" });
  const narrOut = await callNarration({ roomId, playerText, rulesResult, actorName: "SYSTEM" });
  let narration = narrOut.text;
  if (includePrologue) {
    try { appendBookEntry(roomId, { kind: "prologue", text: LOCKED_PROLOGUE_TEXT }); } catch {}
    try { st._prologueDelivered = true; } catch {}
    narration = `${LOCKED_PROLOGUE_TEXT}\n\n${narration}`;
  }

  // Book: store clean narration (no CHOICES block)
  const clean = splitNarrationFromChoices(narration).narration;
  const bookClean = bookStripInteractivePrompts(clean);
  if (bookClean) appendBookEntry(roomId, { kind: "narration", text: bookClean });

  // Beat accounting: kickoff counts as Beat 1.
  onBeatComplete(roomId, rulesResult.canon_tokens);
  pushBeatSummary(roomId, rulesResult.beat_summary);
  rollupSceneOnSceneAdvance(roomId);
  maybeSummarizeSceneAsync(roomId);
  saveRoomStateFile(roomId);

  io.to(roomId).emit("narration", {
    from: narrOut.from,
    text: narration,
    canon_tokens: rulesResult.canon_tokens,
    beat_summary: rulesResult.beat_summary,
    choices: rulesResult.choices,
    book_meta: getRoomState(roomId).book?.meta || null,
  });

  return true;
}


function localBookscribe(actor, actionText) {
  const a = String(actor || "Someone").trim() || "Someone";
  const raw = String(actionText || "").trim();
  if (!raw) return `${a} acts.`;

  // UI travel messages should not appear verbatim in the Book.
  if (raw.startsWith('TRAVEL (UI-click):')) {
    const m = raw.match(/→\s*([^\.]+)\./);
    const dest = m ? String(m[1] || '').trim() : '';
    if (dest) return ensureSentencePunct(`${a} sets out toward ${dest}`);
    const mw = raw.match(/toward\s*\((\d{1,3})%\s*,\s*(\d{1,3})%\)/i);
    if (mw) return ensureSentencePunct(`${a} strikes out into the wilds`);
    return ensureSentencePunct(`${a} begins the journey`);
  }

  // Keep it cheap and conservative: do not invent outcomes.
  // If the player wrote in first-person, shift to third-person where possible.
  let s = raw;
  s = s.replace(/^\s*freeform\s*:\s*/i, '');
  s = s.replace(/^\s*i\b/i, a);
  s = s.replace(/^\s*my\b/i, `${a}'s`);
  s = s.replace(/^\s*me\b/i, a);

  // If the player wrote a question as an action, rewrite into an intent.
  if (/\?\s*$/.test(s)) {
    const low = s.toLowerCase();
    if (/^(do|can|could|would|should)\s+i\b/.test(low)) {
      s = `${a} tries to find out ${s.replace(/\?\s*$/, '')}`;
    } else if (/^is\s+there\b/.test(low) || /^are\s+there\b/.test(low)) {
      s = `${a} looks to see whether ${s.replace(/\?\s*$/, '')}`;
    }
  }

  // If it's an imperative ("Look around"), prefix actor (unless it already starts with a name-like token).
  const startsNameLike = /^[A-Za-z][A-Za-z\-' ]{1,32}\b/.test(s);
  if (!s.toLowerCase().startsWith(a.toLowerCase()) && !startsNameLike) {
    s = `${a} ${s}`;
  }

  s = s.replace(/\s+/g, " ").trim();
  return ensureSentencePunct(s);
}

// -------------------- BOOKSCRIBE (LLM, provider-agnostic) --------------------
async function callLLMForBookLine({ roomId, actor, actionText }) {

  const lastNarr = getLastNarrationSnippet(roomId, 1400);

  const system = `
You are AETHERYN_BOOKSCRIBE.
Rewrite the player's action as in-world narration that reads like a novel.
RULES:
- Output ONLY the rewritten narration line(s). No quotes. No headers. No bullet points.
- 1–2 sentences. Dark-fantasy tone. Present tense.
- Do NOT invent outcomes, new items, new characters, new locations, or new facts.
- You may only rephrase what the action *attempts* to do.
- Never mention UI, buttons, "choices", "player", "chat", or "AI".
`;

  const user = `
RECENT_NARRATION_SNIPPET (for tone/continuity; may be empty):
${lastNarr || "(none)"}

ACTOR:
${actor}

RAW_ACTION:
${String(actionText || "").trim()}
`;

  const out = await callLLMRole("book", {
    messages: [
      { role: "system", content: system },
      { role: "user", content: user }
    ],
    temperature: Number(process.env.BOOKSCRIBE_TEMPERATURE || 0.6),
    maxTokens: Number(process.env.BOOK_MAX_TOKENS || 120),
    ollamaOptions: {
      num_ctx: Number(process.env.OLLAMA_NUM_CTX_BOOK || process.env.OLLAMA_NUM_CTX || 4096),
      repeat_last_n: Number(process.env.OLLAMA_REPEAT_LAST_N || 256),
      repeat_penalty: Number(process.env.OLLAMA_REPEAT_PENALTY || 1.15),
      top_k: Number(process.env.OLLAMA_TOP_K || 40),
      top_p: Number(process.env.OLLAMA_TOP_P || 0.9),
    }
  });

  return String(out || "").trim();
}



// -------------------- Socket.IO multiplayer --------------------
io.on("connection", (socket) => {

// LLM status snapshot for this client (helps avoid silent hangs).
try { socket.emit("llm:status", LLM_STATUS); } catch {}
socket.on("llm:probe", async () => {
  try {
    const s = await refreshLLMStatus();
    try { socket.emit("llm:status", s); } catch {}
    try { io.emit("llm:status", s); } catch {}
  } catch {}
});


  // Track join order per room (helps choose a stable host when the original host disconnects).
  function markJoin(roomState, sid) {
    try {
      if (!roomState._joinOrder) roomState._joinOrder = Object.create(null);
      roomState._joinOrder[sid] = roomState._joinOrder[sid] || Date.now();
    } catch {}
  }

  function unmarkJoin(roomState, sid) {
    try {
      if (roomState && roomState._joinOrder) delete roomState._joinOrder[sid];
    } catch {}
  }

  async function ensureHost(roomId) {
    const st = getRoomState(roomId);
    let sockets = [];
    try { sockets = await io.in(roomId).fetchSockets(); } catch { sockets = []; }
    if (!sockets.length) {
      st.hostSocketId = null;
      saveRoomStateFile(roomId);
      return null;
    }
    const hostExists = sockets.some(s => s.id === st.hostSocketId);
    if (hostExists) return st.hostSocketId;

    // Pick the earliest joiner still connected.
    let best = sockets[0];
    let bestTs = Number(st._joinOrder?.[best.id] || Date.now());
    for (const s of sockets) {
      const ts = Number(st._joinOrder?.[s.id] || Date.now());
      if (ts < bestTs) { best = s; bestTs = ts; }
    }
    st.hostSocketId = best.id;
    saveRoomStateFile(roomId);
    return st.hostSocketId;
  }

  socket.on("join", async ({ roomId, name, charName }) => {
    if (!roomId) return;
    socket.join(roomId);
    socket.data.roomId = roomId;
    socket.data.name = name || "Anonymous";
    socket.data.charName = (charName || "");

    const roomState = getRoomState(roomId);

    // Record join order for host reassignment.
    markJoin(roomState, socket.id);
    // Room code convention: solo-* is always single-player.
    try {
      if (String(roomId || "").toLowerCase().startsWith("solo-")) {
        roomState.isSingle = true;
        roomState.expectedPlayers = 1;
      }
    } catch {}

    // Solo rooms should start straight into INTAKE (no lobby gating).
    try {
      if (!!roomState.isSingle || Number(roomState.expectedPlayers || 0) === 1) {
        if (!hasModeToken(roomState.canon.tokens, "INTAKE") && hasModeToken(roomState.canon.tokens, "LOBBY")) {
          roomState.canon.tokens = setModeToken(roomState.canon.tokens, "INTAKE");
          saveRoomStateFile(roomId);
        }
      }
    } catch {}
    // Ensure the host is always the first *connected* player in the room.
    // (If the original host disconnects, the next earliest joiner becomes host automatically.)
    try {
      if (!roomState.hostSocketId) roomState.hostSocketId = socket.id;
      await ensureHost(roomId);
    } catch {}
    const isHost = roomState.hostSocketId === socket.id;
    socket.emit("host_status", { isHost });
    socket.emit("state", {
      roomId,
      isHost,
      runId: Number(roomState.runId || 0) || 0,
      intakeGlobalPresent: !!roomState.intakeGlobal,
      canon_tokens: roomState.canon.tokens,
      lastChoices: roomState.lastChoices,
      ooc: roomState.ooc || [],
      book_meta: roomState.book?.meta || null
    });

    // If the room is in stat-allocation phase, prompt this socket to allocate (or wait).
    try {
      if (hasModeToken(roomState.canon.tokens, "STATS")) {
        const actorName = normalizeActorName(roomState, socket);
        const haveStats = hasPcStats(roomState.canon.tokens, actorName);
        socket.emit("stats_required", { charName: actorName, haveStats, preference: roomState.intakeGlobal?.q0 || "" });

        // Important: if the socket already has stats (especially in solo / reconnect cases),
        // re-check whether we can leave STATS immediately.
        try { maybeExitStatsPhase(roomId).catch(() => {}); } catch {}
      } else if (hasModeToken(roomState.canon.tokens, "PLAY")) {
        // If a player joins mid-campaign without stats, prompt them (server still enforces on action).
        const actorName = getActorName(roomState, socket);
        const haveStats = hasPcStats(roomState.canon.tokens, actorName);
        if (!haveStats) {
          socket.emit("stats_required", { charName: actorName, haveStats: false, preference: roomState.intakeGlobal?.q0 || "" });
        }
      }
    } catch {}

    saveRoomStateFile(roomId);
    io.to(roomId).emit("system", `${socket.data.name} joined room ${roomId}`);
  });

  socket.on("disconnect", async () => {
    const roomId = socket.data.roomId;
    if (!roomId) return;
    const st = getRoomState(roomId);
    unmarkJoin(st, socket.id);

    // Basic presence signal.
    try { io.to(roomId).emit("system", `${socket.data.name} left.`); } catch {}

    // If the host left, automatically promote the earliest connected player.
    try {
      const prevHost = st.hostSocketId;
      await ensureHost(roomId);
      if (st.hostSocketId && st.hostSocketId !== prevHost) {
        const sockets = await io.in(roomId).fetchSockets();
        for (const s of sockets) {
          try { s.emit('host_status', { isHost: s.id === st.hostSocketId }); } catch {}
          try { s.emit('room_meta', { runId: Number(st.runId || 0) || 0, intakeGlobalPresent: !!st.intakeGlobal }); } catch {}
        }
        io.to(roomId).emit('system', 'Host disconnected. A new host has been assigned automatically.');
      }
    } catch {}
  });

  // Host-only: move a multiplayer room from LOBBY -> INTAKE.
  // Purpose: let players join the room first, then start character creation together.
  socket.on("room_start_game", () => {
    try {
      const roomId = socket.data.roomId;
      if (!roomId) return;
      const st = getRoomState(roomId);
      const isHost = st.hostSocketId === socket.id;
      if (!isHost) {
        socket.emit("error_msg", "Only the host can start the game.");
        return;
      }
      if (!hasModeToken(st.canon.tokens, "LOBBY")) {
        socket.emit("error_msg", "Game already started (not in LOBBY)." );
        return;
      }

      // Starting from LOBBY is treated as a fresh run.
      // Clear stale intake data so the host is forced to answer campaign-length/pacing/etc again.
      try {
        st.intakeGlobal = null;
        st.intakePlayers = Object.create(null);
        st.intakeCompleted = false;
        st._intakeProcessing = false;
        st.playerCharNames = [];
        st.expectedPlayers = undefined;
        st.isSingle = false;
      } catch {}

      // Increment run id (clients use this to avoid stale "already submitted" local storage).
      try { st.runId = (Number(st.runId || 0) || 0) + 1; } catch {}

      let tokens = st.canon.tokens;
      tokens = ensureWorldClock(tokens, roomId);
      tokens = setModeToken(tokens, "INTAKE");
      st.canon.tokens = tokens;

      saveRoomStateFile(roomId);

      io.to(roomId).emit("system", "Host started the game. Intake is now open (host must set campaign settings)." );
      // Tell clients to reset any cached intake-submitted flags for this room.
      try {
        io.to(roomId).emit('intake_reset', {
          roomId,
          runId: Number(st.runId || 0) || 0,
          intakeGlobalPresent: false,
        });
      } catch {}
      io.to(roomId).emit("canon_update", {
        roomId,
        canon_tokens: st.canon.tokens,
        lastChoices: st.lastChoices,
        book_meta: st.book?.meta || null,
        runId: Number(st.runId || 0) || 0,
        intakeGlobalPresent: !!st.intakeGlobal,
      });
    } catch (e) {
      socket.emit("error_msg", String(e?.message || e));
    }
  });

  // -------------------- Purchases / Loot Requests (DISABLED) --------------------
  // Nobody can "request" items/assets via UI events. Acquisitions are handled in-world via
  // code-authoritative ops (gain_item / buy_asset / gain_asset) from the GM pipeline.
  socket.on("purchase_request", () => {
    socket.emit("error_msg", "Requests are disabled. Buy or find assets through play.");
  });
  socket.on("purchase_decision", () => {
    socket.emit("error_msg", "Requests are disabled.");
  });
  socket.on("loot_request", () => {
    socket.emit("error_msg", "Requests are disabled. Find items through play.");
  });
  socket.on("loot_decision", () => {
    socket.emit("error_msg", "Requests are disabled.");
  });

// -------------------- House stash + Rest (code-authoritative) --------------------
  // These are pure bookkeeping operations. No model calls.
  // Rules:
  // - Only works at an owned house asset located at current loc:.
  // - Deposit/withdraw conserves totals (can't create items).
  // - Rest sets hp/mp/stamina current to max (only if those tokens exist).

  function stashKeyFor(byAsset, assetIdRaw) {
    const want = String(assetIdRaw || "").trim();
    if (!want) return "";
    const low = want.toLowerCase();
    for (const k of byAsset.keys()) {
      if (String(k).toLowerCase() === low) return k;
    }
    return want;
  }

  function parseMeter(tokens, key) {
    const k = String(key || "").trim().toLowerCase();
    for (let i = 0; i < (tokens || []).length; i++) {
      const s = String(tokens[i] || "").trim();
      const low = s.toLowerCase();
      if (!(low.startsWith(k + ":") || low.startsWith(k + "="))) continue;
      const body = s.slice(k.length + 1).trim();
      const m = body.match(/^(\d+)\s*\/\s*(\d+)$/);
      if (!m) return { idx: i, cur: null, max: null };
      return { idx: i, cur: Number(m[1]) || 0, max: Number(m[2]) || 0 };
    }
    return { idx: -1, cur: null, max: null };
  }

  function setMeter(tokens, key, cur, max) {
    const k = String(key || "").trim();
    const out = Array.isArray(tokens) ? [...tokens] : [];
    const info = parseMeter(out, k);
    if (info.idx < 0) return out; // do not invent max values
    const cc = Math.max(0, Math.floor(Number(cur) || 0));
    const mm = Math.max(0, Math.floor(Number(max) || 0));
    out[info.idx] = `${k}:${Math.min(cc, mm || cc)}/${mm || cc}`;
    return out;
  }

  socket.on("stash_transfer", (payload = {}) => {
    try {
      const roomId = socket.data.roomId;
      if (!roomId) return;
      const st = getRoomState(roomId);
      const actor = normalizeActorName(st, socket);
      const loc = extractLoc(st.canon.tokens);

      const direction = String(payload?.direction || "").trim().toLowerCase();
      if (!(direction === "deposit" || direction === "withdraw")) throw new Error("Invalid stash direction.");
      const qty = Math.max(1, Math.min(999, Math.floor(Number(payload?.qty) || 0)));
      const itemRaw = String(payload?.item || "").trim();
      if (!itemRaw) throw new Error("Missing item name.");
      const itemKey = itemRaw.toLowerCase();

      const house = findUsableHouseAsset(st.canon.tokens, { actorName: actor, loc, assetId: payload?.assetId });
      if (!house) throw new Error("No usable house stash here.");

      // Inventory
      const inv = parseInvMap(st.canon.tokens);
      const haveInv = inv.get(itemKey) ?? 0;

      // Stash (per house)
      const by = parseStashByAsset(st.canon.tokens);
      const akey = stashKeyFor(by, house.id);
      if (!by.has(akey)) by.set(akey, new Map());
      const amap = by.get(akey);
      const haveSt = Math.max(0, Math.floor(Number(amap.get(itemKey)?.qty) || 0));
      const nameSt = String(amap.get(itemKey)?.name || itemRaw).trim() || itemRaw;

      if (direction === "deposit") {
        if (haveInv < qty) throw new Error(`You don't have enough of that in inventory (have ${haveInv}).`);
        inv.set(itemKey, haveInv - qty);
        amap.set(itemKey, { name: nameSt, qty: haveSt + qty });
      } else {
        if (haveSt < qty) throw new Error(`You don't have enough of that in stash (have ${haveSt}).`);
        amap.set(itemKey, { name: nameSt, qty: haveSt - qty });
        inv.set(itemKey, haveInv + qty);
        if ((amap.get(itemKey)?.qty || 0) <= 0) amap.delete(itemKey);
      }

      // Cleanup zeros
      if ((inv.get(itemKey) ?? 0) <= 0) inv.delete(itemKey);
      if (amap.size === 0) by.delete(akey);

      let tokens = st.canon.tokens;
      tokens = rebuildInvTokens(tokens, inv);
      tokens = rebuildStashTokens(tokens, by);
      st.canon.tokens = tokens;
      saveRoomStateFile(roomId);

      io.to(roomId).emit("canon_update", {
        roomId,
        canon_tokens: st.canon.tokens,
        lastChoices: st.lastChoices,
        book_meta: st.book?.meta || null,
      });

      io.to(roomId).emit("system", `${actor} ${direction === 'deposit' ? 'deposited' : 'withdrew'} ${qty} ${itemRaw} ${direction === 'deposit' ? 'into' : 'from'} ${house.name || 'House'} stash.`);
    } catch (e) {
      socket.emit("error_msg", String(e?.message || e));
    }
  });

  socket.on("rest_at_house", (payload = {}) => {
    try {
      const roomId = socket.data.roomId;
      if (!roomId) return;
      const st = getRoomState(roomId);
      const actor = normalizeActorName(st, socket);
      const loc = extractLoc(st.canon.tokens);

      const house = findUsableHouseAsset(st.canon.tokens, { actorName: actor, loc, assetId: payload?.assetId });
      if (!house) throw new Error("No usable house to rest at here.");

      let tokens = Array.isArray(st.canon.tokens) ? [...st.canon.tokens] : [];
      const hp = parseMeter(tokens, "hp");
      const mp = parseMeter(tokens, "mp");
      const stn = parseMeter(tokens, "stamina");

      if (hp.idx >= 0 && hp.max != null) tokens = setMeter(tokens, "hp", hp.max, hp.max);
      if (mp.idx >= 0 && mp.max != null) tokens = setMeter(tokens, "mp", mp.max, mp.max);
      if (stn.idx >= 0 && stn.max != null) tokens = setMeter(tokens, "stamina", stn.max, stn.max);

      // Also restore party-embedded vitals (preferred for per-character sync).
      try {
        const nm = String(actor || '').trim().toLowerCase();
        for (let i = 0; i < tokens.length; i++) {
          const p = parsePartyToken(tokens[i]);
          if (!p || !p.name) continue;
          if (String(p.name).trim().toLowerCase() !== nm) continue;
          const hpCur = Number.isFinite(p.hpMax) ? p.hpMax : p.hpCur;
          const mpCur = Number.isFinite(p.mpMax) ? p.mpMax : p.mpCur;
          const stCur = Number.isFinite(p.stMax) ? p.stMax : p.stCur;
          tokens[i] = rebuildPartyToken(p.name, hpCur, p.hpMax, p.status || 'OK', mpCur, p.mpMax, stCur, p.stMax);
          break;
        }
      } catch {}

      // Long rest is a real block of time.
      tokens = advanceTimeWorld(roomId, tokens, 8 * 60, "Long rest");

      st.canon.tokens = tokens;
      saveRoomStateFile(roomId);

      io.to(roomId).emit("canon_update", {
        roomId,
        canon_tokens: st.canon.tokens,
        lastChoices: st.lastChoices,
        book_meta: st.book?.meta || null,
      });

      io.to(roomId).emit("system", `${actor} rests at ${house.name || 'House'}. Vitals restored (if tracked).`);
    } catch (e) {
      socket.emit("error_msg", String(e?.message || e));
    }
  });

  // -------------------- Inventory: consume + equipment (code-authoritative) --------------------
  // These operations prevent "I totally ate rations" drift and stop equipment from being a narrative loophole.
  // Rules:
  // - Consume decreases inv: (cannot create items).
  // - Equip moves 1 unit from inv: into eq:<slot>=<item>. If slot already used, old item returns to inv:.
  // - Unequip moves the slotted item back to inv:.

  const cleanSlot = (s) => String(s || '').trim().toLowerCase().slice(0, 24).replace(/[^a-z0-9_-]/g, '');
  const cleanItemName = (s) => sanitizeTokenField(String(s || '').trim(), 80);

  function emitCanon(roomId, st) {
    io.to(roomId).emit("canon_update", {
      roomId,
      canon_tokens: st.canon.tokens,
      lastChoices: st.lastChoices,
      book_meta: st.book?.meta || null,
    });
  }


  // -------------------- Continuous Map Travel (every pixel is a destination) --------------------
  const defaultTravelMph = (method) => {
    const m = String(method || "walk").toLowerCase();
    if (m === "horse") return 6;
    if (m === "carriage") return 5;
    if (m === "sail") return 4;
    if (m === "climb") return 2;
    if (m === "portal") return 999;
    return 3; // walk
  };

  const isPortalAllowedByTokens = (tokens) => {
    const tks = Array.isArray(tokens) ? tokens.map(x => String(x || "")) : [];
    return tks.some(x =>
      /flag:(portal|teleport)/i.test(x) ||
      /travel:(portal|teleport)/i.test(x) ||
      /portal/i.test(x) ||
      /waygate/i.test(x)
    );
  };

  socket.on("travel:request", (payload = {}) => {
    try {
      const roomId = socket.data.roomId;
      if (!roomId) return;
      const st = getRoomState(roomId);

      // Destination
      const destIn = payload.dest || payload.to || payload.destination;
      if (!destIn) return;
      const to = { x: clamp01(destIn.x), y: clamp01(destIn.y) };

      // Current XY (server-authoritative)
      let tokens = ensureXY(st.canon.tokens);
      const from = parseXY(tokens) || { x: 0.5, y: 0.5 };

      // Method / speed
      let method = String(payload.method || payload.mode || "walk").toLowerCase();
      const portalOk = isPortalAllowedByTokens(tokens);
      if (method === "portal" && !portalOk) method = "walk";

      let mph = Number(payload.mph);
      if (!Number.isFinite(mph) || mph <= 0) mph = defaultTravelMph(method);
      // Clamp to prevent silly/cheaty speeds (except portal, which is gated)
      if (method !== "portal") mph = Math.min(25, Math.max(0.5, mph));

      const miles = mapDistanceMilesServer(from, to, MAP_WIDTH_MILES_DEFAULT);

      let minutesPassed = 0;
      if (miles > 0.01) {
        if (method === "portal") minutesPassed = 1;
        else minutesPassed = Math.max(1, Math.round((miles / mph) * 60));
      }

      // Location label: pins keep their label; free clicks become coordinate-locs.
      const destType = String(payload.destType || payload.type || "free").toLowerCase();
      const destRaw = String(payload.destRaw || payload.raw || "").trim();
      const newLoc = (destType === "pin" && destRaw) ? destRaw : `Wilderness (${Math.round(to.x * 100)}%, ${Math.round(to.y * 100)}%)`;

      // Apply canon updates (code-authoritative): xy + loc + time
      tokens = setXY(tokens, to.x, to.y);
      tokens = setLoc(tokens, newLoc);
      tokens = advanceTime(tokens, minutesPassed);
      tokens = ensureWorldClock(tokens, roomId);

      st.canon.tokens = tokens;
      saveRoomStateFile(roomId);

      // Notify clients (map UI + HUD)
      io.to(roomId).emit("travel:applied", {
        roomId,
        by: socket.id,
        from,
        to,
        method,
        mph,
        miles,
        minutesPassed,
        loc: newLoc
      });

      emitCanon(roomId, st);
    } catch {}
  });

  // Pin/calibration: let the server learn the "true" XY for the current LOC.
  // This keeps future travel distances and multiplayer positions consistent.
  socket.on("map_pin", (payload = {}) => {
    try {
      const roomId = socket.data.roomId;
      if (!roomId) return;
      const st = getRoomState(roomId);

      const x = clamp01(payload.x);
      const y = clamp01(payload.y);

      let tokens = ensureXY(st.canon.tokens);
      tokens = setXY(tokens, x, y);
      tokens = ensureWorldClock(tokens, roomId);

      st.canon.tokens = tokens;
      saveRoomStateFile(roomId);

      emitCanon(roomId, st);
    } catch {}
  });
  socket.on('consume_item', (payload = {}) => {
    try {
      const roomId = socket.data.roomId;
      if (!roomId) return;
      const st = getRoomState(roomId);
      const actor = normalizeActorName(st, socket);

      const itemRaw = cleanItemName(payload?.item);
      const qty = Math.max(1, Math.min(999, Math.floor(Number(payload?.qty) || 0)));
      if (!itemRaw) throw new Error('Missing item name.');

      const inv = parseInvMap(st.canon.tokens);
      const k = itemRaw.toLowerCase();
      const have = inv.get(k) ?? 0;
      if (have < qty) throw new Error(`Not enough in inventory (have ${have}).`);
      const next = have - qty;
      if (next <= 0) inv.delete(k); else inv.set(k, next);

      st.canon.tokens = rebuildInvTokens(st.canon.tokens, inv);
      saveRoomStateFile(roomId);
      emitCanon(roomId, st);
      io.to(roomId).emit('system', `${actor} consumes ${qty} ${itemRaw}.`);
    } catch (e) {
      socket.emit('error_msg', String(e?.message || e));
    }
  });

  socket.on('equip_item', (payload = {}) => {
    try {
      const roomId = socket.data.roomId;
      if (!roomId) return;
      const st = getRoomState(roomId);
      const actor = normalizeActorName(st, socket);

      const slot = cleanSlot(payload?.slot);
      const itemRaw = cleanItemName(payload?.item);
      if (!slot) throw new Error('Missing slot.');
      if (!itemRaw) throw new Error('Missing item name.');

      const inv = parseInvMap(st.canon.tokens);
      const eq = parseEqMap(st.canon.tokens);

      const k = itemRaw.toLowerCase();
      const have = inv.get(k) ?? 0;
      if (have < 1) throw new Error(`You don't have that item in inventory (have ${have}).`);

      // If slot is occupied, return old item to inventory.
      const prevItem = String(eq.get(slot) || '').trim();
      if (prevItem) {
        const pk = prevItem.toLowerCase();
        inv.set(pk, (inv.get(pk) ?? 0) + 1);
      }

      // Move one of the new item into the slot.
      inv.set(k, have - 1);
      if ((inv.get(k) ?? 0) <= 0) inv.delete(k);
      eq.set(slot, itemRaw);

      let tokens = st.canon.tokens;
      tokens = rebuildInvTokens(tokens, inv);
      tokens = rebuildEqTokens(tokens, eq);
      st.canon.tokens = tokens;
      saveRoomStateFile(roomId);
      emitCanon(roomId, st);
      io.to(roomId).emit('system', `${actor} equips ${itemRaw} to ${slot}.`);
    } catch (e) {
      socket.emit('error_msg', String(e?.message || e));
    }
  });

  socket.on('unequip_item', (payload = {}) => {
    try {
      const roomId = socket.data.roomId;
      if (!roomId) return;
      const st = getRoomState(roomId);
      const actor = normalizeActorName(st, socket);

      const slot = cleanSlot(payload?.slot);
      if (!slot) throw new Error('Missing slot.');

      const inv = parseInvMap(st.canon.tokens);
      const eq = parseEqMap(st.canon.tokens);

      const item = String(eq.get(slot) || '').trim();
      if (!item) throw new Error('Nothing equipped in that slot.');

      const k = item.toLowerCase();
      inv.set(k, (inv.get(k) ?? 0) + 1);
      eq.delete(slot);

      let tokens = st.canon.tokens;
      tokens = rebuildInvTokens(tokens, inv);
      tokens = rebuildEqTokens(tokens, eq);
      st.canon.tokens = tokens;
      saveRoomStateFile(roomId);
      emitCanon(roomId, st);
      io.to(roomId).emit('system', `${actor} unequips ${item} from ${slot}.`);
    } catch (e) {
      socket.emit('error_msg', String(e?.message || e));
    }
  });

  
  socket.on('move_equipped', (payload = {}) => {
    try {
      const roomId = socket.data.roomId;
      if (!roomId) return;
      const st = getRoomState(roomId);
      const actor = normalizeActorName(st, socket);

      const from = cleanSlot(payload?.from);
      const to = cleanSlot(payload?.to);
      if (!from) throw new Error('Missing from slot.');
      if (!to) throw new Error('Missing to slot.');
      if (from === to) return;

      const inv = parseInvMap(st.canon.tokens);
      const eq = parseEqMap(st.canon.tokens);

      const item = String(eq.get(from) || '').trim();
      if (!item) throw new Error('Nothing equipped in the source slot.');

      // If destination is occupied, return its item to inventory.
      const prevItem = String(eq.get(to) || '').trim();
      if (prevItem) {
        const pk = prevItem.toLowerCase();
        inv.set(pk, (inv.get(pk) ?? 0) + 1);
      }

      eq.delete(from);
      eq.set(to, item);

      let tokens = st.canon.tokens;
      tokens = rebuildInvTokens(tokens, inv);
      tokens = rebuildEqTokens(tokens, eq);
      st.canon.tokens = tokens;

      saveRoomStateFile(roomId);
      emitCanon(roomId, st);
      io.to(roomId).emit('system', `${actor} moves equipped ${item} (${from} → ${to}).`);
    } catch (e) {
      socket.emit('error_msg', String(e?.message || e));
    }
  });

// -------------------- GM Tools (Host only) --------------------
  socket.on("request_scene_break", () => {
    const roomId = socket.data.roomId;
    if (!roomId) return;
    const roomState = getRoomState(roomId);
    const isHost = roomState.hostSocketId === socket.id;
    if (!isHost) return;
    requestSceneBreak(roomId);
    io.to(roomId).emit("system", `GM: requested a scene break (will apply after >= ${MIN_BEATS_PER_SCENE} beats).`);
  });

  socket.on("end_session", async () => {
    const roomId = socket.data.roomId;
    if (!roomId) return;
    const roomState = getRoomState(roomId);
    const isHost = roomState.hostSocketId === socket.id;
    if (!isHost) return;

    try {
      const out = await endSessionAndTitleChapter(roomId);
      io.to(roomId).emit("system", `Session ended. Chapter ${out.chapterNo} titled: ${out.title}`);
      io.to(roomId).emit("chapter_titled", out);
    } catch (err) {
      socket.emit("error_msg", String(err?.message || err));
    }
  });


socket.on("intake_submit", async (payload) => {
  const roomId = socket.data.roomId;
  if (!roomId) return;
  const roomState = getRoomState(roomId);

  const isHost = roomState.hostSocketId === socket.id;

  // Store global intake only from host
  if (payload?.answersGlobal && isHost) {
    roomState.intakeGlobal = payload.answersGlobal;
    try {
      io.to(roomId).emit('room_meta', {
        runId: Number(roomState.runId || 0) || 0,
        intakeGlobalPresent: true,
      });
    } catch {}
  }

  // Store per-player answers
  roomState.intakePlayers[socket.id] = {
    joinName: String(payload?.joinName || socket.data.name || "Anonymous"),
    answers: payload?.answersPlayer || {}
  };
  try { socket.data.charName = String(payload?.answersPlayer?.q9 || "").trim() || socket.data.charName || ""; } catch {}


  saveRoomStateFile(roomId);

  io.to(roomId).emit("system", `${socket.data.name}: submitted intake.`);

  // Decide if intake can complete:
// We DO NOT require every connected socket to submit intake (extra tabs/spectators shouldn't block).
const socketsInRoom = await io.in(roomId).fetchSockets();
const playerSockets = socketsInRoom.filter(s => !!(roomState.intakePlayers && roomState.intakePlayers[s.id]));

// Expected player count comes from Campaign Settings (Q1). Clamp to sane bounds.
let expectedPlayers = 1;
try {
  const n = parseInt(String(roomState.intakeGlobal?.q1 || "").trim(), 10);
  if (Number.isFinite(n) && n > 0) expectedPlayers = Math.max(1, Math.min(8, n));
} catch {}
// Single-player rooms should always resolve to 1.
try {
  if (String(payload?.mode || "").toLowerCase() === "single") expectedPlayers = 1;
} catch {}

// Persist for later phases (especially STATS gating / reconnect self-heal).
try {
  roomState.expectedPlayers = expectedPlayers;
  roomState.isSingle = String(payload?.mode || "").toLowerCase() === "single";
} catch {}

const haveGlobal = !!roomState.intakeGlobal || (expectedPlayers === 1 && isHost);
const havePlayers = playerSockets.length >= 1;
const haveEnoughPlayers = playerSockets.length >= expectedPlayers;

  // Help the client understand "why nothing happened".
  // (Common cases: waiting on other players / waiting on host campaign settings.)
  try {
    if (!roomState.intakeCompleted) {
      if (!haveGlobal) {
        socket.emit("system", "Intake saved. Waiting for the host to finish campaign settings.");
      } else if (!haveEnoughPlayers) {
        const need = Math.max(0, expectedPlayers - playerSockets.length);
        socket.emit("system", `Intake saved. Waiting for ${need} more player(s) to submit intake.`);
      } else {
        socket.emit("system", "Intake complete. Processing with AI...");
      }
    }
  } catch {}

if (havePlayers && haveGlobal && haveEnoughPlayers && !roomState.intakeCompleted) {
    // Avoid duplicate processing if multiple clients submit simultaneously.
    if (roomState._intakeProcessing) {
      try { socket.emit("system", "Intake is already being processed. Waiting for AI..."); } catch {}
      return;
    }

    roomState._intakeProcessing = true;
    saveRoomStateFile(roomId);

    // Persist a stable roster of player character names for STATS gating (survives reconnects).
    try {
      const roster = [];
      const seen = new Set();
      for (const s of playerSockets) {
        const pa = roomState.intakePlayers?.[s.id]?.answers || {};
        const nm = String(pa.q9 || roomState.intakePlayers?.[s.id]?.joinName || s.data?.charName || s.data?.name || "").trim();
        if (!nm) continue;
        const key = nm.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        roster.push(nm);
        // Also bind to socket for immediate use
        try { s.data.charName = nm; } catch {}
      }
      // In single-player, never let an accidental extra tab create a phantom roster entry.
      try {
        if (expectedPlayers === 1 && roster.length > 1) roster.splice(1);
      } catch {}
      roomState.playerCharNames = roster;
    } catch {}

    // Intake completion is code-authoritative (no LLM call here).


    try {
      try { io.to(roomId).emit("system", "GM: finalizing intake..."); } catch {}

      // Intake completion is a host-authoritative state build, regardless of which client submits last.
      roomState.canon.tokens = applyIntakeToTokens(roomState.canon.tokens, roomState, playerSockets);

      // Mark intake complete ONLY after the AI step succeeds.
      const stNow = getRoomState(roomId);
      stNow.intakeCompleted = true;
      stNow._intakeProcessing = false;

      // Start a new Chapter (Session) in the Book. Title is added ONLY at end of session.
      ensureChapterOpen(roomId);

      // Force stat allocation immediately after character creation (no play until done).
      try { stNow._statsRollCount = Object.create(null); } catch {}
      try { stNow.canon.tokens = removeAllPcStatsTokens(stNow.canon.tokens); } catch {}
      stNow.canon.tokens = setModeToken(stNow.canon.tokens, "STATS");
      saveRoomStateFile(roomId);

      // Ping all players to open their Stat Allocation window (or show "waiting" if already done).
      try {
        for (const s of playerSockets) {
          const nm = normalizeActorName(stNow, s);
          const haveStats = hasPcStats(stNow.canon.tokens, nm);
          s.emit("stats_required", { charName: nm, haveStats, preference: stNow.intakeGlobal?.q0 || "" });
        }
      } catch {}

      // IMPORTANT: during mandatory stat allocation, the narrator must stay silent.
      // We only broadcast state so clients can lock play and open the Stats modal.
      try {
        const stAfter = getRoomState(roomId);
        io.to(roomId).emit("canon_update", {
          roomId,
          canon_tokens: stAfter.canon.tokens,
          lastChoices: stAfter.lastChoices,
          book_meta: stAfter.book?.meta || null
        });
      } catch {}

    } catch (err) {
      // Do NOT leave the room stuck in a half-completed intake.
      try {
        roomState._intakeProcessing = false;
        roomState.intakeCompleted = false;
        saveRoomStateFile(roomId);
      } catch {}

      try {
        io.to(roomId).emit(
          "system",
          "GM: intake processing failed (often a slow model / big prompt). Open Settings → AI Model and choose a smaller model, or increase LLM_TIMEOUT_MS in server/.env, then re-submit intake."
        );
      } catch {}

      io.to(roomId).emit("error_msg", String(err?.message || err));
    emitAiError(roomId, err);
    }
  }
});

  
  // -------------------- Stat Allocation (Mandatory) --------------------
  async function maybeExitStatsPhase(roomId){
    const st = getRoomState(roomId);
    if (!hasModeToken(st.canon.tokens, "STATS")) return;

    // Absolute rule: single-player should never be stuck waiting for players.
    // If the room expects 1 player (or was started in single mode), exit STATS as soon as *any* valid
    // pc:...|stats: token exists for the canonical solo character.
    try {
      const expected = Number(st.expectedPlayers || 0) || 0;
      const isSingle = !!st.isSingle || expected === 1;
      if (isSingle) {
        const roster = Array.isArray(st.playerCharNames) ? st.playerCharNames : [];
        const sockets = await io.in(roomId).fetchSockets();

        let canonName = String((roster[0] || "")).trim();
        if (!canonName) {
          // Fallback: if there is exactly one pc stats token, treat its name as canonical.
          const names = [];
          for (const t of (st.canon.tokens || [])) {
            const parsed = parsePcStatsToken(t);
            if (parsed?.name) names.push(String(parsed.name).trim());
          }
          const uniq = Array.from(new Set(names.map(n => sanitizeTokenField(n, 80).toLowerCase()).filter(Boolean)));
          if (uniq.length === 1) canonName = names.find(n => sanitizeTokenField(n, 80).toLowerCase() === uniq[0]) || canonName;
        }
        if (!canonName && sockets.length) canonName = normalizeActorName(st, sockets[0]);

        if (canonName) {
          // Self-heal: if stats exist under a drifted name, rewrite to canonical and continue.
          const pcStats = [];
          for (const t of (st.canon.tokens || [])) {
            const parsed = parsePcStatsToken(t);
            if (parsed && parsed.name && parsed.stats && Object.keys(parsed.stats).length) pcStats.push(parsed);
          }
          if (pcStats.length === 1 && !hasPcStats(st.canon.tokens, canonName)) {
            let nextTokens = Array.isArray(st.canon.tokens) ? [...st.canon.tokens] : [];
            nextTokens = removePcStatsTokenByName(nextTokens, pcStats[0].name);
            nextTokens = upsertPcStats(nextTokens, canonName, pcStats[0].stats);
            st.canon.tokens = nextTokens;
            saveRoomStateFile(roomId);
          }

          if (hasPcStats(st.canon.tokens, canonName)) {
            st.canon.tokens = setModeToken(st.canon.tokens, "PLAY");
            saveRoomStateFile(roomId);
            try {
              io.to(roomId).emit("system", "Stats locked. Opening scene...");
              const started = await autoStartPlayIfNeeded(roomId, { reason: "post_stats_solo" });
              if (!started) {
                io.to(roomId).emit("canon_update", {
                  roomId,
                  canon_tokens: st.canon.tokens,
                  lastChoices: st.lastChoices,
                  book_meta: st.book?.meta || null,
                });
              }
            } catch {
              io.to(roomId).emit("canon_update", {
                roomId,
                canon_tokens: st.canon.tokens,
                lastChoices: st.lastChoices,
                book_meta: st.book?.meta || null,
              });
            }
            return;
          }
        }
      }
    } catch {}

    const roster = Array.isArray(st.playerCharNames) ? st.playerCharNames : [];
    const rosterKeys = new Set(
      roster
        .map(n => sanitizeTokenField(n, 80).toLowerCase())
        .filter(Boolean)
    );

    const sockets = await io.in(roomId).fetchSockets();

    // ---- Solo hardening / self-heal ----
    // If there's only ONE connected socket, we should never be stuck in STATS because of name drift.
    // We repair the pc:...|stats: token name to match the room's canonical character name (roster[0] if present),
    // then immediately leave STATS.
    try {
      if (sockets.length === 1) {
        const sole = sockets[0];
        const canonName = String((Array.isArray(st.playerCharNames) && st.playerCharNames.length ? st.playerCharNames[0] : normalizeActorName(st, sole)) || "").trim() || "Anonymous";

        // Gather all existing pc stats tokens.
        const pcStats = [];
        for (const t of (st.canon.tokens || [])) {
          const parsed = parsePcStatsToken(t);
          if (parsed && parsed.name && parsed.stats && Object.keys(parsed.stats).length) pcStats.push(parsed);
        }

        if (pcStats.length) {
          const canonKey = sanitizeTokenField(canonName, 80).toLowerCase();

          const alreadyCanon = pcStats.find(p => sanitizeTokenField(p.name, 80).toLowerCase() === canonKey);

          // Only auto-heal/auto-exit in SOLO when we're confident this is the same character:
          // - the canonical name already has a stats token, OR
          // - there is exactly one stats token and a 1-name roster (name drift).
          const rosterIsSolo = Array.isArray(st.playerCharNames) && st.playerCharNames.length === 1;
          if (alreadyCanon || (pcStats.length === 1 && rosterIsSolo)) {
            const primary = alreadyCanon || pcStats[0];

            // Normalize: remove all pc stats tokens then upsert a single canonical one.
            let nextTokens = Array.isArray(st.canon.tokens) ? [...st.canon.tokens] : [];
            for (const p of pcStats) {
              nextTokens = removePcStatsTokenByName(nextTokens, p.name);
            }
            nextTokens = upsertPcStats(nextTokens, canonName, primary.stats);
            st.canon.tokens = setModeToken(nextTokens, "PLAY");
            saveRoomStateFile(roomId);

            try {
              io.to(roomId).emit("system", "Stats locked. Opening scene...");
              const started = await autoStartPlayIfNeeded(roomId, { reason: "post_stats_solo_heal" });
              if (!started) {
                io.to(roomId).emit("canon_update", {
                  roomId,
                  canon_tokens: st.canon.tokens,
                  lastChoices: st.lastChoices,
                  book_meta: st.book?.meta || null,
                });
              }
            } catch {
              io.to(roomId).emit("canon_update", {
                roomId,
                canon_tokens: st.canon.tokens,
                lastChoices: st.lastChoices,
                book_meta: st.book?.meta || null,
              });
            }
            return;
          }
        }
      }
    } catch {}

    // Only connected *player* sockets should block leaving STATS.
    // - If a fresh socket joins mid-STATS but hasn't submitted intake yet, it should NOT block.
    // - Names are normalized to roster entries when possible.
    let needNames = [];
    const seen = new Set();

    for (const s of sockets) {
      const hasIntake = !!(st.intakePlayers && st.intakePlayers[s.id]);
      const nm = String(normalizeActorName(st, s) || "").trim();
      if (!nm) continue;

      const key = sanitizeTokenField(nm, 80).toLowerCase();
      if (!key) continue;

      const inRoster = rosterKeys.size ? rosterKeys.has(key) : true;
      if (!inRoster && !hasIntake) continue; // ignore spectators / late-joiners without intake

      if (seen.has(key)) continue;
      seen.add(key);
      needNames.push(nm);
    }

    // Solo hardening: if the game has a 1-name roster, only that name is required (even if joinName differs).
    if (roster.length === 1 && String(roster[0] || "").trim()) {
      needNames = [String(roster[0]).trim()];
    }

    // Fallbacks for edge cases (server restart mid-STATS, etc.)
    if (needNames.length === 0) {
      if (roster.length) needNames = [...roster];
      else {
        const pcNames = getPcNamesFromTokens(st.canon.tokens);
        if (pcNames.length) needNames = [...pcNames];
      }
    }

    if (needNames.length === 0) return;

    const allDone = needNames.every(nm => hasPcStats(st.canon.tokens, nm));
    if (!allDone) return;

    st.canon.tokens = setModeToken(st.canon.tokens, "PLAY");
    saveRoomStateFile(roomId);

    try {
      io.to(roomId).emit("system", "All stats locked. Opening scene...");
      const started = await autoStartPlayIfNeeded(roomId, { reason: "post_stats_all" });
      if (!started) {
        io.to(roomId).emit("canon_update", {
          roomId,
          canon_tokens: st.canon.tokens,
          lastChoices: st.lastChoices,
          book_meta: st.book?.meta || null,
        });
      }
    } catch {
      io.to(roomId).emit("canon_update", {
        roomId,
        canon_tokens: st.canon.tokens,
        lastChoices: st.lastChoices,
        book_meta: st.book?.meta || null,
      });
    }
  }

  
// -------------------- Stats: per-stat, one roll each (server-enforced) --------------------
function _statsEnsure(st){
  if (!st._statsLocks) st._statsLocks = Object.create(null);      // actorKey -> { STR:true, ... }
  if (!st._statsPending) st._statsPending = Object.create(null);  // actorKey -> { rolls:{}, totals:{} }
}

function _actorKey(name){
  return String(name || "").trim().toLowerCase();
}

function _statsSnapshotForActor(st, actor){
  _statsEnsure(st);
  const key = _actorKey(actor);
  const locks = st._statsLocks[key] || Object.create(null);
  const pending = st._statsPending[key] || null;
  return { locks, pending };
}

async function handleStatsRollOne({ statKey } = {}){
  const roomId = socket.data.roomId;
  if (!roomId) return;
  const st = getRoomState(roomId);

  const actor = normalizeActorName(st, socket);
  if (!actor) return;

  const inStats = hasModeToken(st.canon.tokens, "STATS");
  const inPlay = hasModeToken(st.canon.tokens, "PLAY");
  const already = hasPcStats(st.canon.tokens, actor);

  // Allow rolling in STATS phase, or in PLAY if this actor is missing stats (late join / mismatch recovery).
  if (!(inStats || (inPlay && !already))) return;

  if (already) {
    socket.emit("stats_required", { charName: actor, haveStats: true, preference: st.intakeGlobal?.q0 || "", pending: null });
    return;
  }

  const k = String(statKey || "").trim().toUpperCase();
  if (!STAT_KEYS.includes(k)) {
    socket.emit("error_msg", "Invalid stat key.");
    return;
  }

  _statsEnsure(st);
  const akey = _actorKey(actor);
  if (!st._statsLocks[akey]) st._statsLocks[akey] = Object.create(null);
  if (!st._statsPending[akey]) st._statsPending[akey] = { rolls: Object.create(null), totals: Object.create(null) };

  if (st._statsLocks[akey][k]) {
    socket.emit("error_msg", `${k} has already been rolled for this character.`);
    socket.emit("stats_required", { charName: actor, haveStats: false, preference: st.intakeGlobal?.q0 || "", pending: st._statsPending[akey] });
    return;
  }

  const r = roll3d6Sum();
  st._statsLocks[akey][k] = true;
  st._statsPending[akey].rolls[k] = r.dice;
  st._statsPending[akey].totals[k] = r.total;

  // Persist so reconnect/load can't fish rerolls.
  saveRoomStateFile(roomId);

  socket.emit("stats_roll_one_result", { charName: actor, statKey: k, dice: r.dice, total: r.total, pending: st._statsPending[akey] });
  socket.emit("stats_required", { charName: actor, haveStats: false, preference: st.intakeGlobal?.q0 || "", pending: st._statsPending[akey] });
}

async function handleStatsCommitPending(){
  const roomId = socket.data.roomId;
  if (!roomId) return;
  const st = getRoomState(roomId);

  const actor = normalizeActorName(st, socket);
  if (!actor) return;

  const inStats = hasModeToken(st.canon.tokens, "STATS");
  const inPlay = hasModeToken(st.canon.tokens, "PLAY");
  const already = hasPcStats(st.canon.tokens, actor);

  // Allow rolling in STATS phase, or in PLAY if this actor is missing stats (late join / mismatch recovery).
  if (!(inStats || (inPlay && !already))) return;

  if (already) {
    socket.emit("stats_required", { charName: actor, haveStats: true, preference: st.intakeGlobal?.q0 || "", pending: null });
    return;
  }

  _statsEnsure(st);
  const akey = _actorKey(actor);
  const pend = st._statsPending[akey];
  if (!pend || !pend.totals) {
    socket.emit("error_msg", "No pending stat rolls found.");
    socket.emit("stats_required", { charName: actor, haveStats: false, preference: st.intakeGlobal?.q0 || "", pending: pend || null });
    return;
  }

  const totals = pend.totals;
  const keys = STAT_KEYS;
  for (const kk of keys){
    if (!Number.isFinite(Number(totals[kk]))) {
      socket.emit("error_msg", "Roll all six stats (one time each) before locking.");
      socket.emit("stats_required", { charName: actor, haveStats: false, preference: st.intakeGlobal?.q0 || "", pending: pend });
      return;
    }
  }

  try { validateStatTotals(totals); } catch (e) {
    socket.emit("error_msg", String(e?.message || e));
    return;
  }

  st.canon.tokens = upsertPcStats(st.canon.tokens, actor, totals);
  st.canon.tokens = ensurePartyVitalsFromStats(st.canon.tokens, actor, totals);
  // Once committed, pending can be cleared (locks stay, so saves can't be used to re-fish without host reset).
  delete st._statsPending[akey];

  saveRoomStateFile(roomId);

  io.to(roomId).emit("canon_update", {
    roomId,
    canon_tokens: st.canon.tokens,
    lastChoices: st.lastChoices,
    book_meta: st.book?.meta || null,
  });

  socket.emit("stats_committed", { charName: actor, method: "dice", rolls: pend.rolls, totals: totals });

  try { if (inStats) await maybeExitStatsPhase(roomId); } catch {}
}

// New: per-stat roll once
socket.on("stats_roll_one", handleStatsRollOne);
socket.on("stats_commit_pending", handleStatsCommitPending);

// Back-compat: older clients may try to roll all stats at once.
socket.on("stats_roll", () => {
  socket.emit("error_msg", "Stats are rolled one ability at a time. Use the Roll buttons on each stat row.");
});
socket.on("stats_roll_ai", () => {
  socket.emit("error_msg", "Stats are rolled one ability at a time. Use the Roll buttons on each stat row.");
});

// Generic dice roller (d6/d20 only). This is purely mechanical and NEVER calls the model.
  socket.on("dice_roll", (payload = {}) => {
    try {
      const sides = Number(payload?.sides);
      const count = Math.max(1, Math.min(50, Number(payload?.count) || 1));
      const modifier = Math.max(-50, Math.min(50, Number(payload?.modifier) || 0));
      const label = String(payload?.label || "").slice(0, 80);
      const dropLowest = !!payload?.dropLowest;

      if (![6, 20].includes(sides)) throw new Error("Only d6 and d20 are supported.");
      const rolls = rollDice(count, sides);
      const sum = rolls.reduce((a,b)=>a+b, 0);

      // Optional: 3d6 drop lowest (sum of top two dice). Still uses only d6.
      let dropped = null;
      let keptSum = null;
      let total = sum + modifier;
      if (dropLowest && sides === 6 && count === 3) {
        dropped = Math.min(...rolls);
        keptSum = sum - dropped;
        total = keptSum + modifier;
      }

      socket.emit("dice_result", {
        sides,
        count,
        modifier,
        rolls,
        sum,
        total,
        label,
        dropLowest: (dropLowest && sides === 6 && count === 3) ? true : false,
        dropped,
        keptSum,
        ts: Date.now(),
      });
    } catch (e) {
      socket.emit("error_msg", String(e?.message || e));
    }
  });

  



function _cfgNum(tokens, key, defVal) {
  try {
    const lowKey = String(key || "").trim().toLowerCase();
    for (const t of (tokens || [])) {
      const s = String(t || "").trim();
      if (!s.toLowerCase().startsWith("cfg:")) continue;
      const body = s.slice(4);
      const [kRaw, vRaw] = body.split("=");
      const k = String(kRaw || "").trim().toLowerCase();
      if (k !== lowKey) continue;
      const n = Number(String(vRaw || "").trim());
      return Number.isFinite(n) ? n : defVal;
    }
  } catch {}
  return defVal;
}

function clampInt(n, a, b) {
  const x = Math.floor(Number(n) || 0);
  return Math.max(a, Math.min(b, x));
}

function computeBaseTargetFromCfg(tokens, maxTarget = 18) {
  // Difficulty 1–10 maps to a reasonable target for the active die range.
  const diff = clampInt(_cfgNum(tokens, 'difficulty', 5), 1, 10);

  // 3d6 (3–18): keep the older gentle curve (≈7–14).
  if (Number(maxTarget) === 18) {
    const base = Math.round(6.5 + (diff * 0.75));
    return clampInt(base, 3, 18);
  }

  // d20 (1–20): slightly higher baseline (≈9–18).
  const base = Math.round(8 + diff);
  return clampInt(base, 5, 20);
}

function rollRangeFromSpec(spec) {
  const sides = Math.max(1, Math.floor(Number(spec?.sides) || 6));
  const count = Math.max(1, Math.floor(Number(spec?.count) || 1));
  const dropLowest = !!spec?.dropLowest;
  if (dropLowest && count >= 2) return { min: 1 * (count - 1), max: sides * (count - 1) };
  return { min: 1 * count, max: sides * count };
}

function computeActionRollSpec(st, actorName, actionText) {
  const tokens = st?.canon?.tokens || [];
  const mode = String(getTokenValue(tokens, 'mode') || '').trim().toUpperCase();
  const t = String(actionText || '').toLowerCase();

  // Combat-y intents: default to 1d20. Everything else stays 3d6.
  const combatish = (mode === 'COMBAT') || /(attack|strike|shoot|stab|slash|swing|punch|kick|cast|aim|parry|block|dodge|grapple|wrestle|kill)/i.test(t);
  if (combatish) return { sides: 20, count: 1, dropLowest: false };

  return { sides: 6, count: 3, dropLowest: false };
}

function computeActionTarget(st, actorName, actionText, rollSpec = null) {
  const tokens = st?.canon?.tokens || [];
  const maxT = (Number(rollSpec?.sides) === 20) ? 20 : 18;
  const minT = (maxT === 20) ? 5 : 3;
  let target = computeBaseTargetFromCfg(tokens, maxT);

  const t = String(actionText || "").toLowerCase();

  // Lightweight keyword shaping. This is conservative and intentionally boring.
  const bump = (d) => { target = clampInt(target + d, minT, maxT); };

  // Easy intents
  if (/(look|glance|listen|search|scan|check|inspect|read)/i.test(t)) bump(-1);

  // Standard traversal / positioning
  if (/(walk|move|approach|follow|track|climb|jump|swim|crawl)/i.test(t)) bump(0);

  // Risky / contested actions
  if (/(sneak|hide|steal|pickpocket|lockpick|pick\s+lock|lie|deceive|intimidate|persuade|haggle)/i.test(t)) bump(+1);

  // Highly technical / dangerous
  if (/(ritual|ward|aether|residue|soul|summon|bind|disarm\s+trap|defuse|poison|leap\s+gap|scale\s+wall)/i.test(t)) bump(+2);

  // Explicitly reckless
  if (/(rush|charge|all\s+out|no\s+regard|reckless)/i.test(t)) bump(+1);

  // If the player asks for something clearly trivial, soften.
  if (/(carefully|slowly|patiently|take\s+my\s+time)/i.test(t)) bump(-1);

  return clampInt(target, minT, maxT);
}

function fmtSigned(n) {
  const x = Math.floor(Number(n) || 0);
  return (x >= 0 ? `+${x}` : `${x}`);
}

function ensureMarginPrefix(narration, margin) {
  const m = fmtSigned(margin);
  const prefix = `**[Margin: ${m}]**`;

  let s = String(narration || "").trim();
  if (!s) return prefix;

  // Replace incorrect margin if present at the very start.
  s = s.replace(/^\s*(\*\*\s*)?\[Margin:\s*[+-]?\d+\s*\](\s*\*\*)?\s*/i, "");

  return `${prefix}\n\n${s}`.trim();
}


// -------------------- Units / Retinues (host-authoritative) --------------------
socket.on("unit_create", (payload = {}) => {
  const roomId = socket.data.roomId;
  if (!roomId) return;
  const st = getRoomState(roomId);
  const isHost = st.hostSocketId === socket.id;
  if (!isHost) return;

  const actor = normalizeActorName(st, socket);
  const name = sanitizeTokenField(String(payload?.name || '').trim(), 80);
  if (!name) return;

  const u = {
    name,
    str: Math.floor(Number(payload?.str || 0) || 0),
    morale: Math.floor(Number(payload?.morale || 0) || 0),
    supply: String(payload?.supply || 'stable').trim() || 'stable',
    loc: extractLoc(st.canon.tokens),
    owner: actor || 'host'
  };

  st.canon.tokens = upsertUnitToken(st.canon.tokens, u);
  saveRoomStateFile(roomId);

  try { io.to(roomId).emit("system", `Host created unit: ${name}`); } catch {}
  try {
    io.to(roomId).emit("canon_update", {
      roomId,
      canon_tokens: st.canon.tokens,
      lastChoices: st.lastChoices,
      book_meta: st.book?.meta || null
    });
  } catch {}
});

socket.on("unit_update", (payload = {}) => {
  const roomId = socket.data.roomId;
  if (!roomId) return;
  const st = getRoomState(roomId);
  const isHost = st.hostSocketId === socket.id;
  if (!isHost) return;

  const name = sanitizeTokenField(String(payload?.name || '').trim(), 80);
  if (!name) return;

  const u = {
    name,
    str: Math.floor(Number(payload?.str) || 0),
    morale: Math.floor(Number(payload?.morale) || 0),
    supply: String(payload?.supply || 'stable').trim() || 'stable',
    loc: extractLoc(st.canon.tokens),
    owner: 'party'
  };

  st.canon.tokens = upsertUnitToken(st.canon.tokens, u);
  saveRoomStateFile(roomId);

  try {
    io.to(roomId).emit("canon_update", {
      roomId,
      canon_tokens: st.canon.tokens,
      lastChoices: st.lastChoices,
      book_meta: st.book?.meta || null
    });
  } catch {}
});

socket.on("unit_delete", (payload = {}) => {
  const roomId = socket.data.roomId;
  if (!roomId) return;
  const st = getRoomState(roomId);
  const isHost = st.hostSocketId === socket.id;
  if (!isHost) return;

  const name = sanitizeTokenField(String(payload?.name || '').trim(), 80);
  if (!name) return;

  st.canon.tokens = removeUnitToken(st.canon.tokens, name);
  saveRoomStateFile(roomId);

  try { io.to(roomId).emit("system", `Host removed unit: ${name}`); } catch {}
  try {
    io.to(roomId).emit("canon_update", {
      roomId,
      canon_tokens: st.canon.tokens,
      lastChoices: st.lastChoices,
      book_meta: st.book?.meta || null
    });
  } catch {}
});
// -------------------- Action Roll Gate (3d6 sum) --------------------
// Every player action must be followed by a roll (discrete integer, no bands/ranges).
// "AI Roll" = server dice roller. "Player Roll" = physical dice, user types the kept total.
socket.on("action_roll_submit", async (payload = {}) => {
  const roomId = socket.data.roomId;
  if (!roomId) return;

  const st = getRoomState(roomId);
  const actor = normalizeActorName(st, socket);
  const pending = socket.data._pendingActionRoll;
  const spec = pending?.spec || { sides: 6, count: 3, dropLowest: false };
  const rr = rollRangeFromSpec(spec);

  if (!pending || !pending.text) {
    socket.emit("error_msg", "No pending action roll. Send an action first.");
    return;
  }

  // Accept either:
  // - dice: [..] matching the requested dice, OR
  // - total: the final integer from physical dice.
  let dice = Array.isArray(payload?.dice) ? payload.dice.map(n => Number(n)).filter(n => Number.isFinite(n)) : null;
  let total = Number(payload?.total);

  const sides = Number(spec?.sides) || 6;
  const count = Math.max(1, Math.floor(Number(spec?.count) || 1));
  const dropLowest = !!spec?.dropLowest;

  if (dice && dice.length === count) {
    if (dice.some(n => n < 1 || n > sides)) {
      socket.emit('error_msg', `Invalid dice. Expected ${count} values in 1–${sides}.`);
      return;
    }
    const sum = dice.reduce((a,b)=>a+b, 0);
    if (dropLowest && sides === 6 && count === 3) {
      total = sum - Math.min(...dice);
    } else {
      total = sum;
    }
  } else {
    dice = null;
  }

  if (!Number.isFinite(total) || total < rr.min || total > rr.max) {
    socket.emit('error_msg', `Invalid roll total. Expected ${rr.min}–${rr.max} for ${count}d${sides}${dropLowest ? ' drop-lowest' : ''}.`);
    return;
  }

  const target = Number.isFinite(Number(pending?.target)) ? Number(pending.target) : computeActionTarget(st, actor, pending?.text || "", spec);
  const margin = Math.floor(total) - Math.floor(target);

  // Clear pending before resolving (prevents double-submit spam).
  delete socket.data._pendingActionRoll;

  const rollInfo = {
    method: `${count}d${sides}${dropLowest ? '_drop_lowest' : ''}`,
    total: Math.floor(total),
    dice,
    target: Math.floor(target),
    margin: Math.floor(margin),
    source: String(payload?.source || 'player').slice(0, 20),
    spec: { sides, count, dropLowest }
  };

  // Ack to the client so the UI can unlock immediately.
  try { socket.emit("action_roll_done", { ok: true, roll: rollInfo }); } catch {}

  // Now resolve the actual turn using the stored action text + this roll result.
  const text = String(pending.text || "").trim();
  if (!text) return;

  try {
    // Code-authoritative travel (UI-click): apply immediately before model calls.
    try {
      const tr = parseTravelUiMessage(text);
      if (tr) {
        const roomState = getRoomState(roomId);
        roomState.canon.tokens = applyTravelUiTokens(roomId, roomState.canon.tokens, tr);
        saveRoomStateFile(roomId);
      }
    } catch {}

    // Inject roll into the model input (AI never rolls; it must consume this integer).
    const playerTextForModel = `${text}\n\n[ACTION_CHECK ${rollInfo.method}] Roll=${rollInfo.total} Target=${rollInfo.target} Margin=${fmtSigned(rollInfo.margin)}`;

    // Re-run the rest of the normal pipeline (copied from player_message handler).
    const roomState = getRoomState(roomId);
    const modeNowForBook = String(getTokenValue(roomState.canon.tokens, 'mode') || '').trim().toUpperCase();
    const allowBook = modeNowForBook !== 'INTAKE' && modeNowForBook !== 'STATS';

    if (allowBook) ensureChapterOpen(roomId);

    if (allowBook) {
      let choiceLine = "";
      const bsMode = String(BOOKSCRIBE_MODE || "local").toLowerCase();
      if (bsMode === "llm") {
        try {
          choiceLine = await callLLMForBookLine({ roomId, actor, actionText: text });
        } catch {
          choiceLine = `${actor} acts: ${String(text).trim()}`;
        }
      } else if (bsMode === "off") {
        choiceLine = `${actor}: ${String(text).trim()}`;
      } else {
        choiceLine = localBookscribe(actor, text);
      }
      choiceLine = ensureSentencePunct(choiceLine);
      appendBookEntry(roomId, { kind: "choice", text: choiceLine, meta: { actor } });

      // Book mode should read like prose. Keep dice/mechanics out of the book.
      // (The roll is still injected into the model input via [ACTION_CHECK] above.)
    }

    io.to(roomId).emit("system", `${socket.data.name}: sent an action`);

    let from = String(normProvider(effectiveNarratorProvider()) || "LLM").toUpperCase();

    if (AI_PIPELINE === "unified") {
      const uni = await callLLMUnifiedTurn({ roomId, playerText: playerTextForModel, actorName: actor });
      let choices = Array.isArray(uni.choices) ? uni.choices : [];
      let narr = String(uni.narration || "").trim();
      narr = splitNarrationFromChoices(narr).narration || narr;
      narr = ensureMarginPrefix(narr, rollInfo.margin);

      if (!choices.length) choices = Array.isArray(getRoomState(roomId).lastChoices) ? getRoomState(roomId).lastChoices : [];
      if (!choices.length) choices = [
        "Look around",
        "Talk to someone nearby",
        "Move cautiously forward",
        "Check your gear",
        "Freeform: (type your action)"
      ];
      const hasFreeform = choices.some(c => String(c||"").toLowerCase().startsWith("freeform"));
      if (!hasFreeform) choices.push("Freeform: (type your action)");

      const narration = `${narr}\n\nCHOICES:\n- ${choices.join("\n- ")}`;

      if (allowBook) {
        const clean = splitNarrationFromChoices(narration).narration;
        const bookClean = bookStripInteractivePrompts(clean);
        if (bookClean) appendBookEntry(roomId, { kind: "narration", text: bookClean });
      }

      onBeatComplete(roomId, uni.canon_tokens);
      pushBeatSummary(roomId, uni.beat_summary);
      rollupSceneOnSceneAdvance(roomId);
      maybeSummarizeSceneAsync(roomId);
      saveRoomStateFile(roomId);

      io.to(roomId).emit("narration", {
        from,
        text: narration,
        canon_tokens: uni.canon_tokens,
        beat_summary: uni.beat_summary,
        choices,
        book_meta: getRoomState(roomId).book?.meta || null
      });

    } else {
      const rulesResult = await callLLMForState({ roomId, playerText: playerTextForModel, actorName: actor });
      const narrOut = await callNarration({ roomId, playerText: playerTextForModel, rulesResult, actorName: actor });
      let narration = narrOut.text;
      narration = ensureMarginPrefix(narration, rollInfo.margin);
      from = narrOut.from;

      if (allowBook) {
        const clean = splitNarrationFromChoices(narration).narration;
        const bookClean = bookStripInteractivePrompts(clean);
        if (bookClean) appendBookEntry(roomId, { kind: "narration", text: bookClean });
      }

      onBeatComplete(roomId, rulesResult.canon_tokens);
      pushBeatSummary(roomId, rulesResult.beat_summary);
      rollupSceneOnSceneAdvance(roomId);
      maybeSummarizeSceneAsync(roomId);
      saveRoomStateFile(roomId);

      io.to(roomId).emit("narration", {
        from,
        text: narration,
        canon_tokens: rulesResult.canon_tokens,
        beat_summary: rulesResult.beat_summary,
        choices: rulesResult.choices,
        book_meta: getRoomState(roomId).book?.meta || null
      });
    }
  } catch (err) {
    io.to(roomId).emit("error_msg", String(err?.message || err));
    emitAiError(roomId, err);
  }
});

socket.on("stats_submit_rolls", async () => {
  // Typed stat rolls are disabled to prevent reroll fishing. Use per-stat server rolls.
  try {
    const roomId = socket.data.roomId;
    if (!roomId) return;
    const st = getRoomState(roomId);
    const actor = normalizeActorName(st, socket);
    socket.emit("error_msg", "Typed stat rolls are disabled. Roll each stat once using the Roll buttons, then Lock Stats.");
    socket.emit("stats_required", { charName: actor || "", haveStats: actor ? hasPcStats(st.canon.tokens, actor) : false, preference: st.intakeGlobal?.q0 || "", pending: actor ? (st._statsPending ? st._statsPending[String(actor||'').trim().toLowerCase()] : null) : null });
  } catch {}
});

  // -------------------- Party Chat (Out-of-character) --------------------
  socket.on("ooc_message", ({ text }) => {
    const roomId = socket.data.roomId;
    if (!roomId) return;
    const msg = {
      from: String(socket.data.name || "Anonymous"),
      text: String(text || "").slice(0, 2000),
      ts: Date.now(),
    };
    const roomState = getRoomState(roomId);
    if (!Array.isArray(roomState.ooc)) roomState.ooc = [];
    roomState.ooc.push(msg);
    if (roomState.ooc.length > 500) roomState.ooc = roomState.ooc.slice(-500);
    saveRoomStateFile(roomId);
    io.to(roomId).emit("ooc_message", msg);
  });



  // -------------------- Quick Peek Actions (Info-only) --------------------
  // These are "helper" buttons above the main choices: they do NOT advance time,
  // do NOT trigger mandatory rolls, and do NOT mutate canon state.
  socket.on("peek_action", async (payload = {}) => {
    const roomId = socket.data.roomId;
    if (!roomId) return;

    const st = getRoomState(roomId);
    if (!hasModeToken(st.canon.tokens, "PLAY")) {
      socket.emit("error_msg", "Peek actions are only available in PLAY.");
      return;
    }

    // Basic throttle to prevent spam.
    const now = Date.now();
    const last = Number(socket.data._peekLastAt || 0);
    if (now - last < 900) return;
    socket.data._peekLastAt = now;

    const actor = normalizeActorName(st, socket) || "Someone";
    const kind = String(payload?.kind || payload?.action || "look").trim().toLowerCase();
    const label = sanitizeTokenField(String(payload?.label || kind).trim(), 48) || kind;

    // Purely code-driven peeks (no model).
    if (kind === "gear" || kind === "inventory") {
      try {
        const inv = parseInvMap(st.canon.tokens);
        const eq = parseEqMap(st.canon.tokens);
        const invList = Array.from(inv.entries())
          .filter(([_, q]) => (Number(q) || 0) > 0)
          .sort((a,b)=>String(a[0]).localeCompare(String(b[0])))
          .map(([k,q]) => `${k} x${q}`);
        const eqList = Array.from(eq.entries())
          .sort((a,b)=>String(a[0]).localeCompare(String(b[0])))
          .map(([slot,item]) => `${slot}: ${item}`);

        const text =
          `Gear check:
` +
          `${eqList.length ? ("Equipped: " + eqList.join(", ")) : "Equipped: (nothing)"}
` +
          `${invList.length ? ("Inventory: " + invList.join(", ")) : "Inventory: (empty)"}`;

        io.to(roomId).emit("peek_result", { from: "SYSTEM", actor, kind, label, text });
        return;
      } catch {}
    }

    const continuity = getCompactContinuity(roomId, { actor });

    const system = `
You are AETHERYN_NARRATOR.
This is an INFO-ONLY aside to help the player perceive the current situation.
RULES:
- Do NOT advance time.
- Do NOT resolve outcomes, start fights, introduce new NPCs, or create new items.
- Do NOT change any facts or canon tokens.
- Output 1–2 short paragraphs, present tense, grounded in SNAPSHOT_TOKENS + SCENE_SUMMARY.
- NO "CHOICES:" block.
If a critical detail is missing, ask ONE clear question at the end.
`;

    const user = `
SCENE_SUMMARY:
${continuity.scene_summary || "(empty)"}

RECENT_NARRATION_SNIPPET:
${continuity.last_narration_snippet || "(empty)"}

SNAPSHOT_TOKENS:
${(continuity.snapshotTokens || []).join("\n")}

PEEK_REQUEST:
${label}
`;

    emitAiWait(roomId, true, "narrator", "peek");
    let out = "";
    try {
      out = await callLLMRole("narrator", {
        messages: [
          { role: "system", content: system },
          { role: "user", content: user }
        ],
        temperature: 0.45,
        maxTokens: 260,
        ollamaOptions: {
          num_ctx: Number(process.env.OLLAMA_NUM_CTX_NARRATOR || process.env.OLLAMA_NUM_CTX || 4096),
          repeat_last_n: Number(process.env.OLLAMA_REPEAT_LAST_N || 256),
          repeat_penalty: Number(process.env.OLLAMA_REPEAT_PENALTY || 1.15),
          top_k: Number(process.env.OLLAMA_TOP_K || 40),
          top_p: Number(process.env.OLLAMA_TOP_P || 0.9),
        }
      });
    } catch (e) {
      socket.emit("error_msg", String(e?.message || e));
      return;
    } finally {
      emitAiWait(roomId, false, "narrator", "peek");
    }

    const from = String(normProvider(effectiveNarratorProvider()) || "LLM").toUpperCase();
    const text = String(out || "").trim();
    if (!text) return;

    io.to(roomId).emit("peek_result", { from, actor, kind, label, text });
  });

  socket.on("player_message", async ({ text }) => {
    const roomId = socket.data.roomId;
    if (!roomId || !text) return;

    // Meta commands are handled locally (no model call).
    if (handleMetaCommand(roomId, socket, text)) return;

    // Scope lockdown: refuse anything outside AETHERYN.
    const gate = detectOutOfScope(text);
    if (gate && gate.blocked) {
      emitLockdownNarration(roomId, `bucket:${gate.bucket} hit:${gate.hit}`);
      return;
    }
    const roomState = getRoomState(roomId);
    const actor = normalizeActorName(roomState, socket);

    // Lobby gate: don't run gameplay or AI turns until the host starts the game.
    if (hasModeToken(roomState.canon.tokens, "LOBBY")) {
      socket.emit("error_msg", "This room is in LOBBY. The host must Start Game before anyone can act.");
      return;
    }

    // Hard gate: no gameplay until mandatory stat allocation is complete.
    if (hasModeToken(roomState.canon.tokens, "STATS")) {
      const have = hasPcStats(roomState.canon.tokens, actor);
      const pref = roomState.intakeGlobal?.q0 || "";
      const expected = Number(roomState.expectedPlayers || 0) || 0;
      const isSingle = !!roomState.isSingle || expected === 1 || String(roomId || "").toLowerCase().startsWith("solo-");

      try {
        if (!have) {
          socket.emit("error_msg", "Stat allocation required before play.");
          socket.emit("stats_required", { charName: actor, haveStats: false, preference: pref });
          return;
        }

        // If YOU are done, always attempt to advance the room out of STATS.
        await maybeExitStatsPhase(roomId);
        let st2 = getRoomState(roomId);

        // Single-player must never be blocked by extra sockets/tabs/views.
        // If stats exist for this actor but the room somehow remains in STATS, force-play.
        if (isSingle && hasPcStats(st2.canon.tokens, actor) && hasModeToken(st2.canon.tokens, "STATS")) {
          st2.canon.tokens = setModeToken(st2.canon.tokens, "PLAY");
          saveRoomStateFile(roomId);
          io.to(roomId).emit("canon_update", {
            roomId,
            canon_tokens: st2.canon.tokens,
            lastChoices: st2.lastChoices,
            book_meta: st2.book?.meta || null,
          });
        }

        const st3 = getRoomState(roomId);
        if (!hasModeToken(st3.canon.tokens, "STATS")) {
          // proceed with the message normally (refresh local view of state)
          roomState.canon.tokens = st3.canon.tokens;
        } else {
          socket.emit("error_msg", "Waiting for all players to finish stat allocation.");
          socket.emit("stats_required", { charName: actor, haveStats: true, preference: pref });
          return;
        }

      } catch {
        const msg = have ? "Waiting for all players to finish stat allocation." : "Stat allocation required before play.";
        socket.emit("error_msg", msg);
        socket.emit("stats_required", { charName: actor, haveStats: have, preference: pref });
        return;
      }
    }

    // Per-player gate: nobody gets to act without locked stats in any gameplay mode (PLAY / COMBAT / etc).
    // (INTAKE and STATS are the only non-gameplay modes.)
    const modeNow = String(getTokenValue(roomState.canon.tokens, 'mode') || '').trim().toUpperCase();
    const gameplayMode = modeNow && modeNow !== 'INTAKE' && modeNow !== 'STATS';
    if (gameplayMode) {
      const have = hasPcStats(roomState.canon.tokens, actor);
      if (!have) {
        socket.emit('error_msg', 'Stat allocation required before play.');
        socket.emit('stats_required', { charName: actor, haveStats: false, preference: roomState.intakeGlobal?.q0 || '' });
        return;
      }
    }
// Mandatory action roll: every action requires a 3d6 outcome before resolving.
// The model must never roll; it must consume the submitted integer + target + margin.
if (!socket.data._pendingActionRoll) {
  const rollSpec = computeActionRollSpec(roomState, actor, text);
  const tgt = computeActionTarget(roomState, actor, text, rollSpec);
  socket.data._pendingActionRoll = { text: String(text).trim(), actor, target: tgt, spec: rollSpec, ts: Date.now() };
  socket.emit('action_roll_required', {
    roomId,
    actor,
    spec: rollSpec,
    label: (Number(rollSpec.sides) === 20 ? 'Combat Roll' : 'Action Roll'),
    note: (Number(rollSpec.sides) === 20
      ? `Roll 1d20 (1–20) vs Target ${tgt}. Margin = Roll − Target.`
      : `Roll 3d6 (sum 3–18) vs Target ${tgt}. Margin = Roll − Target.`)
  });
} else {
  socket.emit("error_msg", "Action roll required before sending another action.");
  const spec2 = socket.data._pendingActionRoll?.spec || computeActionRollSpec(roomState, actor, socket.data._pendingActionRoll?.text || "");
  const tgt = Number(socket.data._pendingActionRoll?.target) || computeActionTarget(roomState, actor, socket.data._pendingActionRoll?.text || "", spec2);
  socket.emit("action_roll_required", {
    roomId,
    actor,
    spec: spec2,
    label: (Number(spec2.sides) === 20 ? 'Combat Roll' : 'Action Roll'),
    note: (Number(spec2.sides) === 20 ? `Roll 1d20 (1–20) vs Target ${tgt}. Margin = Roll − Target.` : `Roll 3d6 (sum 3–18) vs Target ${tgt}. Margin = Roll − Target.`)
  });
}
return;

    // Book should only track actual play, not intake/stat questionnaires.
    const modeNowForBook = String(getTokenValue(roomState.canon.tokens, 'mode') || '').trim().toUpperCase();
    const allowBook = modeNowForBook !== 'INTAKE' && modeNowForBook !== 'STATS';

    // Ensure the Book has an active Chapter/Scene scaffold.
    if (allowBook) ensureChapterOpen(roomId);

    // Book: store the player's declared action as a clean "choice" line.
    if (allowBook) {
      let choiceLine = "";
      const bsMode = String(BOOKSCRIBE_MODE || "local").toLowerCase();
      if (bsMode === "llm") {
        try {
          choiceLine = await callLLMForBookLine({ roomId, actor, actionText: text });
        } catch {
          choiceLine = `${actor} acts: ${String(text).trim()}`;
        }
      } else if (bsMode === "off") {
        choiceLine = `${actor}: ${String(text).trim()}`;
      } else {
        choiceLine = localBookscribe(actor, text);
      }
      choiceLine = ensureSentencePunct(choiceLine);
      appendBookEntry(roomId, { kind: "choice", text: choiceLine, meta: { actor } });
    }

    io.to(roomId).emit("system", `${socket.data.name}: sent an action`);

    try {
      let from = String(normProvider(effectiveNarratorProvider()) || "LLM").toUpperCase();

      // Unified pipeline: one model call for state + narration + choices.
      if (AI_PIPELINE === "unified") {
        const uni = await callLLMUnifiedTurn({ roomId, playerText: text, actorName: actor });
        let choices = Array.isArray(uni.choices) ? uni.choices : [];
        let narr = String(uni.narration || "").trim();
        narr = splitNarrationFromChoices(narr).narration || narr;

        if (!choices.length) choices = Array.isArray(getRoomState(roomId).lastChoices) ? getRoomState(roomId).lastChoices : [];
        if (!choices.length) choices = [
          "Look around",
          "Talk to someone nearby",
          "Move cautiously forward",
          "Check your gear",
          "Freeform: (type your action)"
        ];
        const hasFreeform = choices.some(c => String(c||"").toLowerCase().startsWith("freeform"));
        if (!hasFreeform) choices.push("Freeform: (type your action)");

        const narration = `${narr}

CHOICES:
- ${choices.join("\n- ")}`;

        if (allowBook) {
          const clean = splitNarrationFromChoices(narration).narration;
          const bookClean = bookStripInteractivePrompts(clean);
          if (bookClean) appendBookEntry(roomId, { kind: "narration", text: bookClean });
        }

        onBeatComplete(roomId, uni.canon_tokens);
        pushBeatSummary(roomId, uni.beat_summary);
        rollupSceneOnSceneAdvance(roomId);
        maybeSummarizeSceneAsync(roomId);
        saveRoomStateFile(roomId);

        io.to(roomId).emit("narration", {
          from,
          text: narration,
          canon_tokens: uni.canon_tokens,
          beat_summary: uni.beat_summary,
          choices,
          book_meta: getRoomState(roomId).book?.meta || null
        });

      } else {
        const rulesResult = await callLLMForState({ roomId, playerText: text, actorName: actor });
        const narrOut = await callNarration({ roomId, playerText: text, rulesResult, actorName: actor });
        const narration = narrOut.text;
        from = narrOut.from;

        if (allowBook) {
          const clean = splitNarrationFromChoices(narration).narration;
          const bookClean = bookStripInteractivePrompts(clean);
          if (bookClean) appendBookEntry(roomId, { kind: "narration", text: bookClean });
        }

        onBeatComplete(roomId, rulesResult.canon_tokens);
        pushBeatSummary(roomId, rulesResult.beat_summary);
        rollupSceneOnSceneAdvance(roomId);
        maybeSummarizeSceneAsync(roomId);
        saveRoomStateFile(roomId);

        io.to(roomId).emit("narration", {
          from,
          text: narration,
          canon_tokens: rulesResult.canon_tokens,
          beat_summary: rulesResult.beat_summary,
          choices: rulesResult.choices,
          book_meta: getRoomState(roomId).book?.meta || null
        });
      }
} catch (err) {
      io.to(roomId).emit("error_msg", String(err?.message || err));
    emitAiError(roomId, err);
    }
  });

  // disconnect handler is defined earlier (includes host reassignment)
});

// -------------------- Static web path (Windows-safe) --------------------
const webDir = path.resolve(__dirname, "..", "web");
app.use(express.static(webDir));
app.get("/", (_req, res) => res.sendFile(path.join(webDir, "index.html")));

server.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
  (async () => {
    try {
      const rulesProvider = getProviderForRole("rules");
      const narratorProvider = getProviderForRole("narrator");
      const bookProvider = getProviderForRole("book");

      const rulesModel = await getModelForRole("rules", rulesProvider);
      const narratorModel = await getModelForRole("narrator", narratorProvider);
      const bookModel = await getModelForRole("book", bookProvider);

      console.log(`LLM rules:    ${normProvider(rulesProvider)} :: ${rulesModel}`);
      console.log(`LLM narrator: ${normProvider(narratorProvider)} :: ${narratorModel}`);
      console.log(`LLM book:     ${normProvider(bookProvider)} :: ${bookModel}`);

      const usesOllama = [rulesProvider, narratorProvider, bookProvider].some(p => normProvider(p) === "ollama");
      if (usesOllama) {
        const tags = await fetchOllamaTagsCached();
        const reach = tags?.reachable ? "reachable" : "not reachable";
        const extra = tags?.models?.length ? ` (installed: ${tags.models.length})` : "";
        console.log(`Ollama URL: ${getOllamaUrl()}`);
        console.log(`Ollama status: ${reach}${extra}`);
      }
    } catch {}
  })();
  console.log(`Retrieval: K=${RETRIEVE_K} maxChunkChars=${MAX_CHUNK_CHARS}`);
});