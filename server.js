// server.js — RashAI backend
// Serves static frontend + /health + /api/chat
// Node >= 20.19.0, ESM ("type": "module" in package.json)

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import mammoth from "mammoth";
import { extractText, getDocumentProxy } from "unpdf";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = parseInt(process.env.PORT || "3000", 10);
const MAX_OUTPUT_TOKENS = parseInt(process.env.MAX_OUTPUT_TOKENS || "4096", 10);
const MAX_CONTINUATIONS = parseInt(process.env.MAX_CONTINUATIONS || "3", 10);
const MAX_BODY_BYTES = 14 * 1024 * 1024; // ~14 MB (5 MB file -> ~6.7 MB base64 + JSON)
const MAX_ATTACHMENT_TEXT = 60000;
const REQUEST_TIMEOUT_MS = 120000;

const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || "";
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const GROQ_API_KEY = process.env.GROQ_API_KEY || "";

const OPENROUTER_MODEL_1 = process.env.OPENROUTER_MODEL_1 || "openrouter/free";
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash-lite";
const GROQ_CHAT_MODEL = process.env.GROQ_CHAT_MODEL || "openai/gpt-oss-20b";
const SYNTHESIS_MODEL = process.env.SYNTHESIS_MODEL || "openrouter/free";

const EXTRA_ORIGINS = (process.env.EXTRA_ORIGINS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

// ---------- small helpers ----------

function isTruncated(finish) {
  if (!finish) return false;
  const f = String(finish).toLowerCase();
  return f === "length" || f === "max_tokens";
}

function jsonError(res, status, message) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: message }));
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function setCORS(req, res) {
  const origin = req.headers.origin;
  const ok =
    origin &&
    (EXTRA_ORIGINS.includes(origin) ||
      /^https?:\/\/localhost(:\d+)?$/.test(origin) ||
      /^https?:\/\/127\.0\.0\.1(:\d+)?$/.test(origin) ||
      /^https?:\/\/[a-z0-9.-]+\.trycloudflare\.com$/i.test(origin) ||
      /^https?:\/\/[a-z0-9.-]+\.onrender\.com$/i.test(origin));
  if (ok) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

// ---------- rate limit (in-memory, per IP) ----------

const rateMap = new Map();
const RATE_WINDOW_MS = 60000;
const RATE_MAX = 20;

function rateLimit(ip) {
  const now = Date.now();
  const arr = (rateMap.get(ip) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (arr.length >= RATE_MAX) return false;
  arr.push(now);
  rateMap.set(ip, arr);
  if (rateMap.size > 500) {
    for (const [k, v] of rateMap) {
      if (!v.some((t) => now - t < RATE_WINDOW_MS)) rateMap.delete(k);
    }
  }
  return true;
}

// ---------- attachment processing ----------

const TEXT_EXTS = new Set([
  ".txt", ".md", ".markdown", ".csv", ".json", ".py", ".c", ".cpp", ".cc", ".cxx",
  ".h", ".hpp", ".java", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".html", ".htm",
  ".css", ".scss", ".xml", ".yml", ".yaml", ".toml", ".ini", ".cfg", ".conf", ".sh",
  ".bash", ".zsh", ".bat", ".cmd", ".go", ".rs", ".rb", ".php", ".sql", ".swift",
  ".kt", ".r", ".lua", ".pl", ".json", ".log", ".env", ".gitignore", ".dockerfile",
]);

async function processAttachment(att) {
  if (!att || !att.data) return null;
  const name = String(att.name || "file");
  const m = String(att.data).match(/^data:([^;]+);base64,(.+)$/);
  if (!m) return { name, kind: "error", text: "Attachment data URL was invalid." };

  const mime = m[1].toLowerCase();
  const buf = Buffer.from(m[2], "base64");
  const ext = path.extname(name).toLowerCase();

  if (
    /^text\//.test(mime) ||
    /^(application\/(json|javascript|xml|x-sh)|image\/svg\+xml)/.test(mime) ||
    TEXT_EXTS.has(ext)
  ) {
    return {
      name,
      kind: "text",
      text: buf.toString("utf8").slice(0, MAX_ATTACHMENT_TEXT),
    };
  }

  if (ext === ".pdf" || mime === "application/pdf") {
    try {
      const pdf = await getDocumentProxy(new Uint8Array(buf));
      const { text } = await extractText(pdf, { mergePages: true });
      return {
        name,
        kind: "pdf",
        text: (text || "").slice(0, MAX_ATTACHMENT_TEXT),
      };
    } catch (e) {
      return { name, kind: "error", text: "Could not read PDF: " + e.message };
    }
  }

  if (
    ext === ".docx" ||
    mime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  ) {
    try {
      const out = await mammoth.extractRawText({ buffer: buf });
      return {
        name,
        kind: "docx",
        text: (out.value || "").slice(0, MAX_ATTACHMENT_TEXT),
      };
    } catch (e) {
      return { name, kind: "error", text: "Could not read DOCX: " + e.message };
    }
  }

  if (/^image\//.test(mime)) {
    return {
      name,
      kind: "image",
      text: `[Image attached: ${name} (${mime}, ${buf.length} bytes). Image analysis is not available in this build.]`,
    };
  }

  return {
    name,
    kind: "unknown",
    text: `[Attached file: ${name} (${mime || "unknown"}, ${buf.length} bytes). Content could not be extracted.]`,
  };
}

// ---------- system prompt builder ----------

function buildSystemPrompt(mode, attachment, isContinue) {
  const parts = [];
  parts.push(
    "You are RashAI, a focused study companion for students (concepts, exams, coding, revision)."
  );

  if (mode === "study") {
    parts.push(
      "Be accurate and clear. Use Markdown for structure (headings, lists, tables, code fences). " +
        "Use LaTeX for math: inline $...$ and display $$...$$. " +
        "For code answers, always fence code blocks with a language tag. " +
        "When returning multiple files, put a line like **File: path/to/file.ext** immediately " +
        "before each code fence so the client can offer a ZIP download."
    );
  }

  if (isContinue) {
    parts.push(
      "The previous assistant message was cut off mid-answer. Continue from the exact point where it stopped. " +
        "Output ONLY the continuation text — no preamble, no restating the question, no repeating earlier content, " +
        "and do not wrap the whole answer again."
    );
  }

  if (attachment) {
    if (attachment.kind === "error") {
      parts.push(
        `The user attached "${attachment.name}" but it could not be read: ${attachment.text}. ` +
          "Briefly mention this and ask them to re-upload or paste the content."
      );
    } else if (attachment.kind === "image") {
      parts.push(attachment.text);
    } else if (attachment.text) {
      parts.push(
        `The user attached a file named "${attachment.name}". Its extracted content is below.\n\n` +
          `--- BEGIN ATTACHMENT ---\n${attachment.text}\n--- END ATTACHMENT ---`
      );
    }
  }

  return parts.join("\n\n");
}

// ---------- provider calls (single shot) ----------

async function rawOpenRouter(model, messages, systemPrompt, maxTokens, signal) {
  if (!OPENROUTER_API_KEY) throw new Error("OPENROUTER_API_KEY not set");
  const full = systemPrompt
    ? [{ role: "system", content: systemPrompt }, ...messages]
    : messages;

  const r = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    signal,
    headers: {
      Authorization: `Bearer ${OPENROUTER_API_KEY}`,
      "Content-Type": "application/json",
      "HTTP-Referer": "https://rashai.local",
      "X-Title": "RashAI",
    },
    body: JSON.stringify({ model, messages: full, max_tokens: maxTokens }),
  });

  if (!r.ok) {
    const errText = (await r.text()).slice(0, 300);
    throw new Error(`OpenRouter ${r.status}: ${errText}`);
  }
  const data = await r.json();
  const choice = data?.choices?.[0];
  return {
    text: choice?.message?.content || "",
    finish: choice?.finish_reason || "",
  };
}

async function rawGroq(model, messages, systemPrompt, maxTokens, signal) {
  if (!GROQ_API_KEY) throw new Error("GROQ_API_KEY not set");
  const full = systemPrompt
    ? [{ role: "system", content: systemPrompt }, ...messages]
    : messages;

  const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    signal,
    headers: {
      Authorization: `Bearer ${GROQ_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ model, messages: full, max_tokens: maxTokens }),
  });

  if (!r.ok) {
    const errText = (await r.text()).slice(0, 300);
    throw new Error(`Groq ${r.status}: ${errText}`);
  }
  const data = await r.json();
  const choice = data?.choices?.[0];
  return {
    text: choice?.message?.content || "",
    finish: choice?.finish_reason || "",
  };
}

async function rawGemini(model, messages, systemPrompt, maxTokens, signal) {
  if (!GEMINI_API_KEY) throw new Error("GEMINI_API_KEY not set");

  const contents = messages
    .filter((m) => m.role !== "system")
    .map((m) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: String(m.content ?? "") }],
    }));

  const body = {
    contents,
    generationConfig: { maxOutputTokens: maxTokens },
  };
  if (systemPrompt) {
    body.systemInstruction = { parts: [{ text: systemPrompt }] };
  }

  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model
  )}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;

  const r = await fetch(url, {
    method: "POST",
    signal,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  if (!r.ok) {
    const errText = (await r.text()).slice(0, 300);
    throw new Error(`Gemini ${r.status}: ${errText}`);
  }
  const data = await r.json();
  const cand = data?.candidates?.[0];
  const text =
    (cand?.content?.parts || [])
      .map((p) => p.text || "")
      .join("") || "";
  return { text, finish: cand?.finishReason || "" };
}

async function providerCall(provider, model, messages, systemPrompt, maxTokens, signal) {
  if (provider === "openrouter") return rawOpenRouter(model, messages, systemPrompt, maxTokens, signal);
  if (provider === "groq") return rawGroq(model, messages, systemPrompt, maxTokens, signal);
  if (provider === "gemini") return rawGemini(model, messages, systemPrompt, maxTokens, signal);
  throw new Error("Unknown provider: " + provider);
}

// ---------- auto-continue wrapper (uses MAX_CONTINUATIONS) ----------

async function withAutoContinue(provider, model, messages, systemPrompt, maxTokens, signal) {
  let text = "";
  let finish = "";
  let sys = systemPrompt;
  let msgs = messages;

  for (let i = 0; i <= MAX_CONTINUATIONS; i++) {
    const r = await providerCall(provider, model, msgs, sys, maxTokens, signal);
    text += r.text;
    finish = r.finish;
    if (!isTruncated(finish)) break;
    if (!r.text) break;

    msgs = [...messages, { role: "assistant", content: text }];
    sys =
      "Continue the previous assistant message from exactly where it stopped. " +
      "Output only the continuation. No preamble, no repeating, no re-answering.";
  }

  return { text, finish };
}

// ---------- synthesis of multiple provider drafts ----------

async function synthesize(successes, signal) {
  if (successes.length === 1) return successes[0];

  const synthSystem =
    "You are RashAI. Merge the following draft answers into ONE final, coherent, accurate answer. " +
    "Preserve all code blocks, math, tables, headings and structure. Remove duplication. " +
    "Do not mention the drafts or that multiple models were used. Output only the final answer.";

  const synthInput = successes
    .map((s) => `=== ${s.name} ===\n${s.text}`)
    .join("\n\n---\n\n");

  const synthMessages = [{ role: "user", content: synthInput }];

  if (OPENROUTER_API_KEY) {
    try {
      const r = await providerCall(
        "openrouter",
        SYNTHESIS_MODEL,
        synthMessages,
        synthSystem,
        MAX_OUTPUT_TOKENS,
        signal
      );
      if (r.text) {
        return { name: "synthesis", text: r.text, finish: r.finish };
      }
    } catch (e) {
      console.warn("Synthesis failed, falling back to longest draft:", e.message);
    }
  }

  return successes.reduce((a, b) => (b.text.length > a.text.length ? b : a));
}

// ---------- /api/chat ----------

async function handleChat(req, res, body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  if (!messages.length) return jsonError(res, 400, "messages is required");

  const mode = body.mode === "study" ? "study" : "study";
  const isContinue = !!body.continue;

  let attachment = null;
  if (!isContinue && body.attachment) {
    attachment = await processAttachment(body.attachment).catch((e) => ({
      name: body.attachment?.name || "file",
      kind: "error",
      text: "Attachment error: " + e.message,
    }));
  }

  const baseMessages = messages
    .filter((m) => m.role === "user" || m.role === "assistant")
    .map((m) => ({ role: m.role, content: String(m.content ?? "") }));

  const systemPrompt = buildSystemPrompt(mode, attachment, isContinue);

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const tasks = [];
    if (OPENROUTER_API_KEY)
      tasks.push({
        name: "openrouter",
        fn: () =>
          withAutoContinue(
            "openrouter",
            OPENROUTER_MODEL_1,
            baseMessages,
            systemPrompt,
            MAX_OUTPUT_TOKENS,
            controller.signal
          ),
      });
    if (GEMINI_API_KEY)
      tasks.push({
        name: "gemini",
        fn: () =>
          withAutoContinue(
            "gemini",
            GEMINI_MODEL,
            baseMessages,
            systemPrompt,
            MAX_OUTPUT_TOKENS,
            controller.signal
          ),
      });
    if (GROQ_API_KEY)
      tasks.push({
        name: "groq",
        fn: () =>
          withAutoContinue(
            "groq",
            GROQ_CHAT_MODEL,
            baseMessages,
            systemPrompt,
            MAX_OUTPUT_TOKENS,
            controller.signal
          ),
      });

    if (!tasks.length) {
      return jsonError(
        res,
        500,
        "No AI providers configured. Set OPENROUTER_API_KEY, GEMINI_API_KEY, or GROQ_API_KEY in .env."
      );
    }

    const settled = await Promise.allSettled(
      tasks.map((t) =>
        t.fn().then(
          (r) => ({ name: t.name, text: r.text, finish: r.finish }),
          (e) => ({ name: t.name, error: e?.message || String(e) })
        )
      )
    );

    const successes = settled
      .filter((r) => r.status === "fulfilled" && r.value && !r.value.error && r.value.text)
      .map((r) => r.value);

    if (!successes.length) {
      const errs = settled
        .map((r) =>
          r.status === "rejected" ? r.reason?.message : r.value?.error
        )
        .filter(Boolean);
      return jsonError(res, 502, "All providers failed: " + (errs.join("; ") || "unknown"));
    }

    let finalText = "";
    let finish = "";
    let complete = true;

    if (isContinue) {
      // Use the first success and merge with the previous assistant content
      const first = successes[0];
      finalText = first.text;
      finish = first.finish || "";
      complete = !isTruncated(finish);

      const lastAssistant = [...messages].reverse().find((m) => m.role === "assistant");
      const prev = lastAssistant?.content || "";
      if (prev && !finalText.startsWith(prev)) {
        finalText = prev + finalText;
      }
    } else if (successes.length === 1) {
      finalText = successes[0].text;
      finish = successes[0].finish || "";
      complete = !isTruncated(finish);
    } else {
      const merged = await synthesize(successes, controller.signal);
      finalText = merged.text;
      finish = merged.finish || "";
      complete = !isTruncated(finish);
    }

    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        text: finalText,
        complete,
        note: complete
          ? ""
          : 'Response was truncated. Click "Continue generating" to get the rest.',
      })
    );
  } catch (e) {
    if (e.name === "AbortError") {
      return jsonError(res, 504, "The AI request timed out. Please try again.");
    }
    console.error("Chat error:", e);
    return jsonError(res, 500, "Server error: " + (e?.message || "unknown"));
  } finally {
    clearTimeout(timeoutId);
  }
}

// ---------- static file serving ----------

const STATIC_FILES = {
  "/": { file: "index.html", type: "text/html; charset=utf-8" },
  "/index.html": { file: "index.html", type: "text/html; charset=utf-8" },
  "/manifest.webmanifest": {
    file: "manifest.webmanifest",
    type: "application/manifest+json; charset=utf-8",
  },
  "/service-worker.js": {
    file: "service-worker.js",
    type: "text/javascript; charset=utf-8",
    noCache: true,
  },
  "/favicon.svg": { file: "favicon.svg", type: "image/svg+xml" },
  "/icons/icon-192.png": { file: "icons/icon-192.png", type: "image/png" },
  "/icons/icon-512.png": { file: "icons/icon-512.png", type: "image/png" },
};

async function serveStatic(req, res, pathname) {
  const entry = STATIC_FILES[pathname];
  if (!entry) return false;

  const filePath = path.join(__dirname, entry.file);
  try {
    const data = await fs.promises.readFile(filePath);
    res.writeHead(200, {
      "Content-Type": entry.type,
      "Cache-Control": entry.noCache
        ? "no-cache"
        : "public, max-age=3600",
    });
    res.end(data);
    return true;
  } catch (e) {
    if (e.code === "ENOENT") return false;
    throw e;
  }
}

// ---------- HTTP server ----------

const server = http.createServer(async (req, res) => {
  try {
    setCORS(req, res);

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const pathname = url.pathname;

    if (req.method === "GET" && pathname === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          providers: {
            openrouter: !!OPENROUTER_API_KEY,
            gemini: !!GEMINI_API_KEY,
            groq: !!GROQ_API_KEY,
          },
        })
      );
      return;
    }

    if (req.method === "POST" && pathname === "/api/chat") {
      const ip =
        (req.headers["x-forwarded-for"] || "").split(",")[0].trim() ||
        req.socket.remoteAddress ||
        "unknown";

      if (!rateLimit(ip)) {
        return jsonError(res, 429, "Too many requests. Please wait a minute.");
      }

      let body;
      try {
        const buf = await readBody(req, MAX_BODY_BYTES);
        body = JSON.parse(buf.toString("utf8") || "{}");
      } catch (e) {
        return jsonError(res, 400, "Invalid request body: " + e.message);
      }

      return await handleChat(req, res, body);
    }

    if (req.method === "GET") {
      if (await serveStatic(req, res, pathname)) return;
    }

    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found");
  } catch (e) {
    console.error("Unhandled server error:", e);
    if (!res.headersSent) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Internal server error" }));
    }
  }
});

server.listen(PORT, () => {
  console.log(`RashAI listening on http://localhost:${PORT}`);
  console.log(
    "Providers:",
    {
      openrouter: !!OPENROUTER_API_KEY,
      gemini: !!GEMINI_API_KEY,
      groq: !!GROQ_API_KEY,
    }
  );
  console.log("Synthesis model:", SYNTHESIS_MODEL);
});
