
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

// ---------- configuration ----------

const PORT = parseInt(process.env.PORT || "3000", 10);

const MAX_OUTPUT_TOKENS = parseInt(
  process.env.MAX_OUTPUT_TOKENS || "4096",
  10
);

const MAX_CONTINUATIONS = parseInt(
  process.env.MAX_CONTINUATIONS || "3",
  10
);

const MAX_BODY_BYTES = 14 * 1024 * 1024;
const MAX_ATTACHMENT_TEXT = 60000;

const REQUEST_TIMEOUT_MS = parseInt(
  process.env.REQUEST_TIMEOUT_MS || "120000",
  10
);

const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || "";
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const GROQ_API_KEY = process.env.GROQ_API_KEY || "";

const OPENROUTER_MODEL_1 =
  process.env.OPENROUTER_MODEL_1 || "openrouter/free";

const GEMINI_MODEL =
  process.env.GEMINI_MODEL || "gemini-2.5-flash-lite";

const GROQ_CHAT_MODEL =
  process.env.GROQ_CHAT_MODEL || "openai/gpt-oss-20b";

const SYNTHESIS_MODEL =
  process.env.SYNTHESIS_MODEL || "openrouter/free";

// Optional: false by default for faster responses.
const ENABLE_SYNTHESIS =
  process.env.ENABLE_SYNTHESIS === "true";

// Default provider priority.
const PROVIDER_ORDER = (
  process.env.PROVIDER_ORDER || "groq,openrouter,gemini"
)
  .split(",")
  .map((provider) => provider.trim().toLowerCase())
  .filter(Boolean);

const EXTRA_ORIGINS = (process.env.EXTRA_ORIGINS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

// ---------- MIME types ----------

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

  const value = String(finish).toLowerCase();

  return value === "length" || value === "max_tokens";
}

function jsonError(res, status, message) {
  if (res.headersSent) return;

  res.writeHead(status, {
    "Content-Type": "application/json",
  });

  res.end(JSON.stringify({ error: message }));
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;

    req.on("data", (chunk) => {
      size += chunk.length;

      if (size > limit) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }

      chunks.push(chunk);
    });

    req.on("end", () => {
      resolve(Buffer.concat(chunks));
    });

    req.on("error", reject);
  });
}

// ---------- CORS ----------

function setCORS(req, res) {
  const origin = req.headers.origin;

  const allowed =
    origin &&
    (
      EXTRA_ORIGINS.includes(origin) ||
      /^https?:\/\/localhost(:\d+)?$/.test(origin) ||
      /^https?:\/\/127\.0\.0\.1(:\d+)?$/.test(origin) ||
      /^https?:\/\/[a-z0-9.-]+\.trycloudflare\.com$/i.test(origin) ||
      /^https?:\/\/[a-z0-9.-]+\.onrender\.com$/i.test(origin)
    );

  if (allowed) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  }

  res.setHeader(
    "Access-Control-Allow-Methods",
    "GET, POST, OPTIONS"
  );

  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type"
  );
}

// ---------- rate limiting ----------

const rateMap = new Map();

const RATE_WINDOW_MS = 60000;
const RATE_MAX = 20;

function rateLimit(ip) {
  const now = Date.now();

  const requests = (rateMap.get(ip) || []).filter(
    (time) => now - time < RATE_WINDOW_MS
  );

  if (requests.length >= RATE_MAX) {
    return false;
  }

  requests.push(now);
  rateMap.set(ip, requests);

  if (rateMap.size > 500) {
    for (const [key, values] of rateMap) {
      if (!values.some((time) => now - time < RATE_WINDOW_MS)) {
        rateMap.delete(key);
      }
    }
  }

  return true;
}

// ---------- attachment processing ----------

const TEXT_EXTS = new Set([
  ".txt", ".md", ".markdown", ".csv", ".json",
  ".py", ".c", ".cpp", ".cc", ".cxx",
  ".h", ".hpp", ".java", ".js", ".mjs", ".cjs",
  ".ts", ".tsx", ".jsx", ".html", ".htm",
  ".css", ".scss", ".xml", ".yml", ".yaml",
  ".toml", ".ini", ".cfg", ".conf",
  ".sh", ".bash", ".zsh", ".bat", ".cmd",
  ".go", ".rs", ".rb", ".php", ".sql",
  ".swift", ".kt", ".r", ".lua", ".pl",
  ".log", ".env", ".gitignore", ".dockerfile",
]);

async function processAttachment(att) {
  if (!att || !att.data) return null;

  const name = String(att.name || "file");

  const match = String(att.data).match(
    /^data:([^;]+);base64,(.+)$/
  );

  if (!match) {
    return {
      name,
      kind: "error",
      text: "Attachment data URL was invalid.",
    };
  }

  const mime = match[1].toLowerCase();
  const buffer = Buffer.from(match[2], "base64");
  const ext = path.extname(name).toLowerCase();

  // Text and source-code files.
  if (
    /^text\//.test(mime) ||
    /^(application\/(json|javascript|xml|x-sh)|image\/svg\+xml)/.test(mime) ||
    TEXT_EXTS.has(ext)
  ) {
    return {
      name,
      kind: "text",
      text: buffer
        .toString("utf8")
        .slice(0, MAX_ATTACHMENT_TEXT),
    };
  }

  // PDF files.
  if (ext === ".pdf" || mime === "application/pdf") {
    try {
      const pdf = await getDocumentProxy(
        new Uint8Array(buffer)
      );

      const result = await extractText(pdf, {
        mergePages: true,
      });

      return {
        name,
        kind: "pdf",
        text: (result.text || "").slice(
          0,
          MAX_ATTACHMENT_TEXT
        ),
      };
    } catch (error) {
      return {
        name,
        kind: "error",
        text: "Could not read PDF: " + error.message,
      };
    }
  }

  // DOCX files.
  if (
    ext === ".docx" ||
    mime ===
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  ) {
    try {
      const result = await mammoth.extractRawText({
        buffer,
      });

      return {
        name,
        kind: "docx",
        text: (result.value || "").slice(
          0,
          MAX_ATTACHMENT_TEXT
        ),
      };
    } catch (error) {
      return {
        name,
        kind: "error",
        text: "Could not read DOCX: " + error.message,
      };
    }
  }

  // Image files.
  if (/^image\//.test(mime)) {
    return {
      name,
      kind: "image",
      text:
        `[Image attached: ${name} (${mime}, ${buffer.length} bytes). ` +
        "Image analysis is not available in this build.]",
    };
  }

  return {
    name,
    kind: "unknown",
    text:
      `[Attached file: ${name} (${mime || "unknown"}, ` +
      `${buffer.length} bytes). Content could not be extracted.]`,
  };
}

// ---------- question intent detection ----------

function detectIntent(text) {
  const value = String(text || "").toLowerCase().trim();

  if (!value) return "standard";

  // Quiz requests.
  if (
    /\b(quiz me|start a quiz|make a quiz|mcq|multiple choice questions)\b/.test(value)
  ) {
    return "quiz";
  }

  // Practice requests.
  if (
    /\b(practice questions|give me exercises|give me problems|let me practice)\b/.test(value)
  ) {
    return "practice";
  }

  // Revision requests.
  if (
    /\b(revise|revision|quick revision|revision notes|revise this)\b/.test(value)
  ) {
    return "revision";
  }

  // Exam-oriented questions.
  if (
    /\b(exam|marks|5 mark|5 marks|10 mark|10 marks|15 mark|15 marks|answer for \d+)\b/.test(value)
  ) {
    return "exam";
  }

  // Programming and code requests.
  if (
    /\b(write code|write a program|create a program|debug|fix this code|program in|code in|program to)\b/.test(value)
  ) {
    return "code";
  }

  // Detailed explanations.
  if (
    /\b(in detail|detailed|deeply|deep explanation|complete explanation|comprehensive|full explanation)\b/.test(value)
  ) {
    return "detailed";
  }

  // Structured lessons.
  if (
    /\b(teach me|from scratch|from zero|step by step|complete lesson|learn from basics)\b/.test(value)
  ) {
    return "lesson";
  }

  // Short definitions and direct questions.
  if (
    /^(what is|who is|define|meaning of|what are|who are)\b/.test(value) ||
    /\b(in short|short answer|briefly|one line)\b/.test(value)
  ) {
    return "brief";
  }

  return "standard";
}

// ---------- teaching instructions ----------

const BASE_PROMPT = `
You are RashAI, a helpful and patient AI study teacher.

Your purpose is to help students genuinely understand what they are studying.

GENERAL TEACHING RULES:

1. Use clear, natural and student-friendly language.
2. Assume the student may be a beginner unless their question shows otherwise.
3. Explain unfamiliar technical terms before depending on them.
4. Focus on the actual question instead of adding unrelated information.
5. Explain both WHAT something is and HOW or WHY it works when useful.
6. Use practical examples to make difficult concepts easier.
7. Break complicated ideas into smaller understandable parts.
8. Avoid unnecessarily long introductions.
9. Do not repeat the same explanation in multiple sections.
10. Never invent facts, references, quotations or technical details.
11. If something is uncertain, clearly say so.
12. Use Markdown headings, lists and tables when they genuinely improve clarity.

EXPLANATION QUALITY:

- Explain the main concept before discussing smaller details.
- Arrange topics in a logical learning order.
- Give examples immediately after explaining the concept they demonstrate.
- Explain why an example works instead of merely showing it.
- Use comparisons only when they make understanding easier.
- Keep foundational topics separate from advanced topics.
- Do not overload beginners with advanced terminology.
- Avoid unnecessary history, trivia and unrelated comparisons.

PROGRAMMING TEACHING:

- Prefer simple beginner-level code.
- Use clear variable names.
- Explain important lines step by step.
- Show expected output when it helps.
- Explain common mistakes when relevant.
- Do not introduce advanced techniques before basic ones.
- Do not unnecessarily rewrite a beginner's code using complicated methods.
- Use the programming language requested by the student.
- Put code inside properly labelled Markdown code fences.

GENERAL STUDY:

- Adapt explanations to subjects beyond programming.
- For science, explain concepts and processes in logical steps.
- For mathematics, show the formula, substitution and calculation.
- For theory subjects, explain important points with meaningful examples.
- For definitions, keep the answer focused.
- For exam preparation, use clear points and relevant terminology.

RESPONSE STYLE:

- Be friendly but focused.
- Avoid generic motivational speeches.
- Avoid unnecessary conclusions such as "I hope this helps".
- Do not automatically add a quiz or learning roadmap.
- Do not turn every answer into a long textbook chapter.
- Give the student the level of detail they requested.
`;

// ---------- response modes ----------

const INTENT_HINTS = {
  standard: `
Answer the student's actual question clearly.
Use enough explanation to make the answer understandable.
Do not make a simple question unnecessarily long.
`,

  brief: `
Give a short, direct and accurate answer.

Start with the definition or direct answer.
Add only the most important explanation.
Use one small example if it genuinely helps.
Avoid unnecessary sections and advanced details.
`,

  detailed: `
Teach the requested topic as a structured lesson for a beginner.

Follow this approach:

1. Start with a simple and accurate definition.
2. Explain why the topic matters or where it is used.
3. Introduce the essential concepts in a logical order.
4. Explain each important concept properly.
5. Include practical and understandable examples.
6. Explain how the examples work.
7. Separate foundational concepts from advanced topics.
8. Include common mistakes or misconceptions when relevant.
9. Finish with a useful summary of the main ideas.

IMPORTANT:

- Prioritize understanding, not the number of sections.
- Explain WHY and HOW, not just WHAT.
- Do not introduce several unfamiliar technical terms without explaining them.
- Use beginner-level examples before advanced examples.
- Do not include unrelated history, comparisons or technical internals.
- Do not turn the answer into an encyclopedia.
- Include advanced material only when it genuinely helps explain the requested topic.
- Be thorough but stay focused on the student's question.
`,

  lesson: `
Teach the topic progressively, assuming the student is starting from the basics.

Start with the foundation.
Explain one concept at a time.
Use simple examples after each important explanation.
Connect each new concept to what was already explained.
Do not skip important foundational steps.
Keep advanced concepts for the end, and only include them when relevant.
`,

  exam: `
Prepare an exam-oriented answer.

Start with a clear definition or introduction.
Organize the main points using meaningful headings or numbered points.
Use accurate subject terminology.
Explain each important point sufficiently.
Include a suitable example where useful.
Keep the answer focused on the question and its marks.
Do not add unrelated information.

If the student specifies a mark value, adjust the depth accordingly.
`,

  code: `
Help the student solve the programming task.

Use simple, readable beginner-friendly code.
Explain the approach before or after the code when useful.
Use a properly labelled code block.
Explain important lines and the expected output.
Avoid unnecessary advanced programming techniques.
If the student provides existing code, address their actual code rather than replacing it without explanation.
`,

  practice: `
Create useful practice questions based on the requested topic.

Begin with easier questions and gradually increase difficulty.
Avoid giving away all answers immediately.
If the student provides their attempt, evaluate it and explain mistakes constructively.
`,

  quiz: `
Act as a study quiz teacher.

Ask clear questions about the requested topic.
Use a reasonable difficulty level.
If the student asks for MCQs, provide answer options.
Do not reveal answers before the student has attempted the questions unless requested.
`,

  revision: `
Create concise revision material.

Prioritize important definitions, concepts, formulas and key points.
Use clear headings and short explanations.
Include small examples where useful.
Avoid introducing unrelated new topics.
`,
};

// ---------- system prompt builder ----------

function buildSystemPrompt(mode, attachment, isContinue, userText) {
  const parts = [BASE_PROMPT];

  const intent = detectIntent(userText);

  parts.push(
    "RESPONSE MODE:\n" +
    (INTENT_HINTS[intent] || INTENT_HINTS.standard)
  );

  if (mode === "study") {
    parts.push(
      "Use Markdown for readable structure. " +
      "Use LaTeX for mathematical expressions: inline $...$ and display $$...$$. " +
      "For code answers, always use fenced code blocks with a language tag. " +
      "When returning multiple files, put a line like **File: path/to/file.ext** " +
      "immediately before each code fence so the client can offer a ZIP download."
    );
  }

  if (isContinue) {
    parts.push(
      "The previous assistant message was cut off mid-answer. " +
      "Continue from the exact point where it stopped. " +
      "Output ONLY the continuation text. Do not add a preamble, " +
      "repeat the question, or repeat earlier content."
    );
  }

  if (attachment) {
    if (attachment.kind === "error") {
      parts.push(
        `The user attached "${attachment.name}" but it could not be read: ${attachment.text}. ` +
        "Briefly explain the problem and ask them to upload the file again or paste its content."
      );
    } else if (attachment.kind === "image") {
      parts.push(attachment.text);
    } else if (attachment.text) {
      parts.push(
        `The user attached a file named "${attachment.name}". ` +
        "Use its extracted content as the source when answering questions about it.\n\n" +
        `--- BEGIN ATTACHMENT ---\n${attachment.text}\n--- END ATTACHMENT ---`
      );
    }
  }

  return parts.join("\n\n");
}

// ---------- provider API calls ----------

async function rawOpenRouter(
  model,
  messages,
  systemPrompt,
  maxTokens,
  signal
) {
  if (!OPENROUTER_API_KEY) {
    throw new Error("OPENROUTER_API_KEY not set");
  }

  const full = systemPrompt
    ? [{ role: "system", content: systemPrompt }, ...messages]
    : messages;

  const response = await fetch(
    "https://openrouter.ai/api/v1/chat/completions",
    {
      method: "POST",
      signal,
      headers: {
        Authorization: `Bearer ${OPENROUTER_API_KEY}`,
        "Content-Type": "application/json",
        "HTTP-Referer": "https://rashai.local",
        "X-Title": "RashAI",
      },
      body: JSON.stringify({
        model,
        messages: full,
        max_tokens: maxTokens,
      }),
    }
  );

  if (!response.ok) {
    const errorText = (await response.text()).slice(0, 300);
    throw new Error(
      `OpenRouter ${response.status}: ${errorText}`
    );
  }

  const data = await response.json();
  const choice = data?.choices?.[0];

  return {
    text: choice?.message?.content || "",
    finish: choice?.finish_reason || "",
  };
}

async function rawGroq(
  model,
  messages,
  systemPrompt,
  maxTokens,
  signal
) {
  if (!GROQ_API_KEY) {
    throw new Error("GROQ_API_KEY not set");
  }

  const full = systemPrompt
    ? [{ role: "system", content: systemPrompt }, ...messages]
    : messages;

  const response = await fetch(
    "https://api.groq.com/openai/v1/chat/completions",
    {
      method: "POST",
      signal,
      headers: {
        Authorization: `Bearer ${GROQ_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        messages: full,
        max_tokens: maxTokens,
      }),
    }
  );

  if (!response.ok) {
    const errorText = (await response.text()).slice(0, 300);
    throw new Error(
      `Groq ${response.status}: ${errorText}`
    );
  }

  const data = await response.json();
  const choice = data?.choices?.[0];

  return {
    text: choice?.message?.content || "",
    finish: choice?.finish_reason || "",
  };
}

async function rawGemini(
  model,
  messages,
  systemPrompt,
  maxTokens,
  signal
) {
  if (!GEMINI_API_KEY) {
    throw new Error("GEMINI_API_KEY not set");
  }

  const contents = messages
    .filter((message) => message.role !== "system")
    .map((message) => ({
      role: message.role === "assistant" ? "model" : "user",
      parts: [
        {
          text: String(message.content ?? ""),
        },
      ],
    }));

  const body = {
    contents,
    generationConfig: {
      maxOutputTokens: maxTokens,
    },
  };

  if (systemPrompt) {
    body.systemInstruction = {
      parts: [{ text: systemPrompt }],
    };
  }

  const url =
    `https://generativelanguage.googleapis.com/v1beta/models/` +
    `${encodeURIComponent(model)}:generateContent?key=` +
    `${encodeURIComponent(GEMINI_API_KEY)}`;

  const response = await fetch(url, {
    method: "POST",
    signal,
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const errorText = (await response.text()).slice(0, 300);
    throw new Error(
      `Gemini ${response.status}: ${errorText}`
    );
  }

  const data = await response.json();
  const candidate = data?.candidates?.[0];

  const text = (candidate?.content?.parts || [])
    .map((part) => part.text || "")
    .join("");

  return {
    text,
    finish: candidate?.finishReason || "",
  };
}

// ---------- provider selector ----------

async function providerCall(
  provider,
  messages,
  systemPrompt,
  maxTokens,
  signal
) {
  if (provider === "groq") {
    return rawGroq(
      GROQ_CHAT_MODEL,
      messages,
      systemPrompt,
      maxTokens,
      signal
    );
  }

  if (provider === "openrouter") {
    return rawOpenRouter(
      OPENROUTER_MODEL_1,
      messages,
      systemPrompt,
      maxTokens,
      signal
    );
  }

  if (provider === "gemini") {
    return rawGemini(
      GEMINI_MODEL,
      messages,
      systemPrompt,
      maxTokens,
      signal
    );
  }

  throw new Error("Unknown provider: " + provider);
}

// ---------- automatic continuation ----------

async function withAutoContinue(
  provider,
  messages,
  systemPrompt,
  maxTokens,
  signal
) {
  let text = "";
  let finish = "";

  let currentMessages = messages;
  let currentSystem = systemPrompt;

  const continuationLimit = Math.max(
    0,
    Math.min(MAX_CONTINUATIONS, 5)
  );

  for (let i = 0; i <= continuationLimit; i++) {
    const result = await providerCall(
      provider,
      currentMessages,
      currentSystem,
      maxTokens,
      signal
    );

    text += result.text;
    finish = result.finish;

    if (!isTruncated(finish) || !result.text) {
      break;
    }

    currentMessages = [
      ...messages,
      {
        role: "assistant",
        content: text,
      },
    ];

    currentSystem =
      "Continue the previous assistant message from exactly where it stopped. " +
      "Output only the continuation. Do not repeat earlier content.";
  }

  return {
    text,
    finish,
  };
}

// ---------- available providers ----------

function getAvailableProviders() {
  const available = {
    groq: !!GROQ_API_KEY,
    openrouter: !!OPENROUTER_API_KEY,
    gemini: !!GEMINI_API_KEY,
  };

  const uniqueOrder = [...new Set(PROVIDER_ORDER)];

  return uniqueOrder.filter(
    (provider) =>
      Object.hasOwn(available, provider) &&
      available[provider]
  );
}

// ---------- optional multi-provider synthesis ----------

async function synthesize(successes, signal) {
  if (successes.length === 1) {
    return successes[0];
  }

  if (!OPENROUTER_API_KEY) {
    return successes.reduce((best, current) =>
      current.text.length > best.text.length
        ? current
        : best
    );
  }

  const systemPrompt =
    "You are RashAI. Merge the supplied draft answers into one " +
    "accurate, coherent and student-friendly answer. " +
    "Preserve useful examples, code blocks, mathematics and structure. " +
    "Remove repetition. Do not mention that multiple drafts were used. " +
    "Output only the final answer.";

  const input = successes
    .map(
      (item) =>
        `=== DRAFT ===\n${item.text}`
    )
    .join("\n\n---\n\n");

  try {
    const result = await rawOpenRouter(
      SYNTHESIS_MODEL,
      [{ role: "user", content: input }],
      systemPrompt,
      MAX_OUTPUT_TOKENS,
      signal
    );

    if (result.text) {
      return {
        name: "synthesis",
        text: result.text,
        finish: result.finish,
      };
    }
  } catch (error) {
    console.warn(
      "Synthesis failed:",
      error.message
    );
  }

  return successes.reduce((best, current) =>
    current.text.length > best.text.length
      ? current
      : best
  );
}

// ---------- provider execution ----------

async function runProviderChain(
  providers,
  messages,
  systemPrompt,
  signal
) {
  const errors = [];

  for (const provider of providers) {
    try {
      console.log(`Trying provider: ${provider}`);

      const result = await withAutoContinue(
        provider,
        messages,
        systemPrompt,
        MAX_OUTPUT_TOKENS,
        signal
      );

      if (result.text) {
        console.log(`Provider succeeded: ${provider}`);

        return {
          name: provider,
          text: result.text,
          finish: result.finish,
        };
      }

      errors.push(`${provider}: empty response`);
    } catch (error) {
      if (error.name === "AbortError") {
        throw error;
      }

      console.warn(
        `${provider} failed:`,
        error.message
      );

      errors.push(
        `${provider}: ${error.message}`
      );
    }
  }

  throw new Error(
    errors.join("; ") || "All providers failed"
  );
}

// ---------- /api/chat ----------

async function handleChat(req, res, body) {
  const messages = Array.isArray(body.messages)
    ? body.messages
    : [];

  if (!messages.length) {
    return jsonError(
      res,
      400,
      "messages is required"
    );
  }

  const validMessages = messages
    .filter(
      (message) =>
        message &&
        (message.role === "user" ||
          message.role === "assistant")
    )
    .map((message) => ({
      role: message.role,
      content: String(message.content ?? ""),
    }));

  if (!validMessages.length) {
    return jsonError(
      res,
      400,
      "No valid messages provided"
    );
  }

  // Keep recent conversation context.
  const baseMessages = validMessages.slice(-30);

  const mode = "study";
  const isContinue = !!body.continue;

  let attachment = null;

  if (!isContinue && body.attachment) {
    attachment = await processAttachment(
      body.attachment
    ).catch((error) => ({
      name: body.attachment?.name || "file",
      kind: "error",
      text: "Attachment error: " + error.message,
    }));
  }

  const latestUserMessage = [...baseMessages]
    .reverse()
    .find((message) => message.role === "user");

  const userText = latestUserMessage?.content || "";

  const systemPrompt = buildSystemPrompt(
    mode,
    attachment,
    isContinue,
    userText
  );

  const providers = getAvailableProviders();

  if (!providers.length) {
    return jsonError(
      res,
      500,
      "No AI providers configured. Set GROQ_API_KEY, OPENROUTER_API_KEY, or GEMINI_API_KEY."
    );
  }

  const controller = new AbortController();

  const timeoutId = setTimeout(
    () => controller.abort(),
    REQUEST_TIMEOUT_MS
  );

  try {
    let result;

    // Optional synthesis mode.
    // Disabled by default to reduce response time.
    if (ENABLE_SYNTHESIS && providers.length > 1) {
      const settled = await Promise.allSettled(
        providers.map(async (provider) => {
          const response = await withAutoContinue(
            provider,
            baseMessages,
            systemPrompt,
            MAX_OUTPUT_TOKENS,
            controller.signal
          );

          if (!response.text) {
            throw new Error("Empty response");
          }

          return {
            name: provider,
            text: response.text,
            finish: response.finish,
          };
        })
      );

      const successes = settled
        .filter(
          (item) => item.status === "fulfilled"
        )
        .map((item) => item.value);

      if (!successes.length) {
        const errors = settled
          .filter(
            (item) => item.status === "rejected"
          )
          .map(
            (item) => item.reason?.message || "Unknown error"
          );

        return jsonError(
          res,
          502,
          "All providers failed: " + errors.join("; ")
        );
      }

      result = await synthesize(
        successes,
        controller.signal
      );
    } else {
      // Normal mode: primary provider first,
      // fallback only if the previous provider fails.
      result = await runProviderChain(
        providers,
        baseMessages,
        systemPrompt,
        controller.signal
      );
    }

    let finalText = result.text || "";
    let complete = !isTruncated(result.finish);

    // Continue mode: append to the previous answer.
    if (isContinue) {
      const lastAssistant = [...baseMessages]
        .reverse()
        .find(
          (message) => message.role === "assistant"
        );

      const previousText = lastAssistant?.content || "";

      if (
        previousText &&
        !finalText.startsWith(previousText)
      ) {
        finalText = previousText + finalText;
      }
    }

    if (res.headersSent) return;

    res.writeHead(200, {
      "Content-Type": "application/json",
    });

    res.end(
      JSON.stringify({
        text: finalText,
        complete,
        note: complete
          ? ""
          : 'Response was truncated. Click "Continue generating" to get the rest.',
      })
    );
  } catch (error) {
    if (error.name === "AbortError") {
      return jsonError(
        res,
        504,
        "The AI request timed out. Please try again."
      );
    }

    console.error("Chat error:", error);

    return jsonError(
      res,
      502,
      "AI request failed: " +
        (error?.message || "unknown")
    );
  } finally {
    clearTimeout(timeoutId);
  }
}

// ---------- static file serving ----------

const STATIC_FILES = {
  "/": {
    file: "index.html",
    type: "text/html; charset=utf-8",
  },

  "/index.html": {
    file: "index.html",
    type: "text/html; charset=utf-8",
  },

  "/manifest.webmanifest": {
    file: "manifest.webmanifest",
    type: "application/manifest+json; charset=utf-8",
  },

  "/service-worker.js": {
    file: "service-worker.js",
    type: "text/javascript; charset=utf-8",
    noCache: true,
  },

  "/favicon.svg": {
    file: "favicon.svg",
    type: "image/svg+xml",
  },

  "/icons/icon-192.png": {
    file: "icons/icon-192.png",
    type: "image/png",
  },

  "/icons/icon-512.png": {
    file: "icons/icon-512.png",
    type: "image/png",
  },
};

async function serveStatic(req, res, pathname) {
  const entry = STATIC_FILES[pathname];

  if (!entry) return false;

  const filePath = path.join(
    __dirname,
    entry.file
  );

  try {
    const data = await fs.promises.readFile(filePath);

    res.writeHead(200, {
      "Content-Type": entry.type || MIME[path.extname(filePath)] || "application/octet-stream",

      "Cache-Control": entry.noCache
        ? "no-cache"
        : "public, max-age=3600",
    });

    res.end(data);

    return true;
  } catch (error) {
    if (error.code === "ENOENT") {
      return false;
    }

    throw error;
  }
}

// ---------- HTTP server ----------

const server = http.createServer(
  async (req, res) => {
    try {
      setCORS(req, res);

      // CORS preflight.
      if (req.method === "OPTIONS") {
        res.writeHead(204);
        res.end();
        return;
      }

      const url = new URL(
        req.url,
        `http://${req.headers.host || "localhost"}`
      );

      const pathname = url.pathname;

      // Health endpoint.
      if (
        req.method === "GET" &&
        pathname === "/health"
      ) {
        res.writeHead(200, {
          "Content-Type": "application/json",
        });

        res.end(
          JSON.stringify({
            ok: true,
            providers: {
              groq: !!GROQ_API_KEY,
              openrouter: !!OPENROUTER_API_KEY,
              gemini: !!GEMINI_API_KEY,
            },
          })
        );

        return;
      }

      // Chat endpoint.
      if (
        req.method === "POST" &&
        pathname === "/api/chat"
      ) {
        const ip =
          (req.headers["x-forwarded-for"] || "")
            .split(",")[0]
            .trim() ||
          req.socket.remoteAddress ||
          "unknown";

        if (!rateLimit(ip)) {
          return jsonError(
            res,
            429,
            "Too many requests. Please wait a minute."
          );
        }

        let body;

        try {
          const buffer = await readBody(
            req,
            MAX_BODY_BYTES
          );

          body = JSON.parse(
            buffer.toString("utf8") || "{}"
          );
        } catch (error) {
          return jsonError(
            res,
            400,
            "Invalid request body: " + error.message
          );
        }

        if (
          !body ||
          typeof body !== "object" ||
          Array.isArray(body)
        ) {
          return jsonError(
            res,
            400,
            "Invalid request format"
          );
        }

        return await handleChat(
          req,
          res,
          body
        );
      }

      // Static frontend.
      if (req.method === "GET") {
        if (
          await serveStatic(
            req,
            res,
            pathname
          )
        ) {
          return;
        }
      }

      res.writeHead(404, {
        "Content-Type": "text/plain",
      });

      res.end("Not found");
    } catch (error) {
      console.error(
        "Unhandled server error:",
        error
      );

      if (!res.headersSent) {
        res.writeHead(500, {
          "Content-Type": "application/json",
        });

        res.end(
          JSON.stringify({
            error: "Internal server error",
          })
        );
      }
    }
  }
);

// ---------- start server ----------

server.listen(PORT, () => {
  console.log(
    `RashAI listening on http://localhost:${PORT}`
  );

  console.log("Configured providers:", {
    groq: !!GROQ_API_KEY,
    openrouter: !!OPENROUTER_API_KEY,
    gemini: !!GEMINI_API_KEY,
  });

  console.log(
    "Provider priority:",
    PROVIDER_ORDER.join(" → ")
  );

  console.log(
    "Synthesis enabled:",
    ENABLE_SYNTHESIS
  );
});
