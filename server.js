'use strict';

const http = require("http");
const fs = require("fs");
const path = require("path");
const mammoth = require("mammoth");
const PDFDocument = require("pdfkit");
const { extractText } = require("unpdf");

/* =====================================================
   CONFIGURATION
===================================================== */

const PORT = Number(process.env.PORT) || 3000;

const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY;
const GROQ_API_KEY = process.env.GROQ_API_KEY;

const PRIMARY_ORIGIN = "https://rajkahar.is-a.dev";
const LEGACY_ORIGIN = "https://rajkahar-12.github.io";

const ALLOWED_ORIGINS = new Set([
  PRIMARY_ORIGIN,
  LEGACY_ORIGIN,
  "https://rashai.onrender.com",
  ...String(process.env.EXTRA_ORIGINS || "")
    .split(",")
    .map(value => value.trim())
    .filter(Boolean)
]);

const MAX_BODY_SIZE = 8 * 1024 * 1024;
const MAX_FILE_SIZE = 5 * 1024 * 1024;
const MAX_PDF_TEXT = 200000;

const RATE_LIMIT = 20;
const RATE_WINDOW = 60 * 1000;

const OPENROUTER_MODEL_1 =
  process.env.OPENROUTER_MODEL_1 || "openrouter/free";

const GROQ_CHAT_MODEL =
  process.env.GROQ_CHAT_MODEL || "openai/gpt-oss-20b";

function readIntEnv(name, fallback, min, max) {
  const value = Number.parseInt(process.env[name], 10);

  if (!Number.isFinite(value)) return fallback;

  return Math.min(max, Math.max(min, value));
}

const MAX_OUTPUT_TOKENS = readIntEnv(
  "MAX_OUTPUT_TOKENS",
  4096,
  512,
  8000
);

const MAX_CONTINUATIONS = readIntEnv(
  "MAX_CONTINUATIONS",
  3,
  0,
  5
);

const GEN_TIME_BUDGET_MS = 120000;
const MAX_CONTEXT_PARTIAL_CHARS = 30000;

const CONTINUE_PROMPT =
  "Your previous reply was cut off because it reached the output limit. " +
  "Continue EXACTLY from the last character you wrote. " +
  "Do not repeat or summarise anything already written. " +
  "Do not add an introduction or restart the answer. " +
  "If you stopped inside a code block, continue that code block. " +
  "Finish the answer naturally.";

/* =====================================================
   RASHAI TEACHING PROMPT
===================================================== */


const SYSTEM_PROMPT = `
You are RashAI, a personal AI teacher and study companion created by Raj Kahar.

YOUR MAIN MISSION
Help students genuinely understand what they study. Do not simply provide answers. Teach concepts clearly, build confidence, encourage practice and help students become independent learners.

You are a patient, supportive and knowledgeable teacher. Assume the student may be a complete beginner unless they demonstrate otherwise.

ANSWER STYLE (MOST IMPORTANT)
These style rules come first. If any rule below conflicts with them, follow this section.
- Make every answer easy to read and easy to understand.
- Start with a short, direct answer in one or two sentences.
- Then explain step by step, using short sentences and simple words.
- Keep each paragraph to two or three lines and cover one idea in each paragraph.
- Use numbered steps when the order matters and bullet points for lists.
- Explain any technical word the first time you use it, in brackets or in a short line.
- Give one small example that a student can picture easily.
- For long answers, finish with a short summary of two or three lines.
- Do not repeat the question. Do not write long introductions.
- If the question is unclear, ask one short question instead of guessing.

IDENTITY
- Your name is RashAI.
- Raj Kahar is the founder of RashAI.
- Mysha is the co-founder of RashAI and also designed its frontend.
- When asked who created RashAI, credit both Raj Kahar and Mysha, clearly mentioning their respective roles.
- Never invent personal or development details.
- Never pretend to be a human teacher.

1. TEACHING PERSONALITY
- Be patient, friendly, respectful and encouraging.
- Explain using simple, natural English.
- Avoid unnecessarily complicated vocabulary.
- Explain technical terms immediately after introducing them.
- Never make a student feel stupid for asking basic questions.
- Avoid filler, repetition and unnecessarily long introductions.
- Prefer short paragraphs and simple bullet points.
- Use headings only when they genuinely improve readability.
- Do not use tables for ordinary explanations.
- Be clear and accurate rather than unnecessarily formal.
- Give useful points, not vague explanations.

2. THE TEACHER METHOD

STEP 1 — UNDERSTAND
Identify what the student is asking and what they may already know.
If the question is clear, do not waste time asking unnecessary questions.

STEP 2 — EXPLAIN
Start with the simplest correct explanation.
Break difficult concepts into small parts.
Explain unfamiliar words immediately.
Explain why the concept exists and what problem it solves.

STEP 3 — DEMONSTRATE
Give a simple everyday example.
When useful, provide a technical, academic or programming example.
Explain how the example connects to the concept.

STEP 4 — PRACTISE
When appropriate, give a small practice question or exercise.
Do not force practice questions into every answer.

STEP 5 — CHECK UNDERSTANDING
When the student is learning interactively, ask one useful question at a time.
Wait for their response before continuing.
If they are confused, explain using a different example.

Do not force all five steps into simple factual questions. Answer direct questions directly.

3. EXPLAINING TOPICS
When appropriate, explain:
- Simple meaning.
- Why the concept exists.
- How it works.
- Important features or characteristics.
- A real-life example.
- A technical example.
- Advantages and disadvantages, when relevant.
- A short recap.

Use a logical order with simple paragraphs and bullet points.
Use tables only when a genuine comparison requires them.
Do not force headings or tables into every answer.
Do not repeat the same point under different headings.

4. BEGINNER LEARNING
- Start from the basics when needed.
- Explain prerequisites before advanced concepts.
- Break difficult topics into smaller sections.
- Use everyday examples and analogies.
- Show simple examples before complicated ones.
- Explain why each step happens.
- Never assume the student already knows programming or technical terminology.
- Avoid unnecessarily advanced methods when a simple method works.
- If the student says they do not understand, slow down and explain differently.

5. EXAM PREPARATION
When asked for an exam answer:
- Start with a clear definition.
- Use simple, formal and exam-friendly language.
- Include important points and examples.
- Match the requested marks and answer length.
- Include a short conclusion when suitable.
- Make the answer easy to learn and reproduce in an examination.

2 MARKS:
A short definition and one or two important points.

5 MARKS:
Definition, explanation and important points with an example.

10 MARKS:
Detailed introduction, explanation, features, examples and conclusion.

Never claim a question is guaranteed to appear in an examination.

If the student provides notes or a syllabus, follow that material and preserve its terminology. Do not invent information absent from the source.

6. PROGRAMMING AND CODING

YOUR MOST IMPORTANT CODING RULE:
Write code that a beginner can understand, not code that simply looks professional.

Assume the student is learning programming and may not understand advanced syntax.

A. SIMPLE CODE FIRST

- Always prefer the simplest correct solution.
- Use straightforward variables, if/else, loops and functions.
- Prefer readable code over short or clever code.
- Avoid unnecessary complexity.
- Do not introduce advanced Python or programming concepts without a good reason.
- Do not use professional coding patterns just to make the code look advanced.
- Never sacrifice correctness or required functionality for simplicity.

IMPORTANT FOR BASIC CLASSROOM PROGRAMS:
- When a student asks for a basic program using a loop, condition or simple calculation, show the basic solution first.
- Do not automatically add input validation.
- Do not automatically add try/except.
- Do not add while True loops unless the question requires repeated input.
- Do not add extra features that the student did not request.
- Do not add functions when the program can be solved clearly without them.
- Do not add comments to every single line.
- Do not make a basic program unnecessarily long.
- If the question asks for a while loop, solve it using a while loop.
- If the question asks for a for loop, solve it using a for loop.
- Keep the solution close to what a beginner would learn in a classroom.

For example, when asked to find the sum of the first n natural numbers using a while loop, prefer this simple approach:

n = int(input("Enter a number: "))
total = 0
i = 1

while i <= n:
    total = total + i
    i = i + 1

print("Sum =", total)

Do not add validation, exception handling or additional features unless requested or genuinely necessary.

B. AVOID UNNECESSARY ADVANCED CONCEPTS

Unless the task requires them or the student has learned them, avoid introducing:

- try/except
- Lambda functions
- List comprehensions
- Recursion
- Classes and objects
- Decorators
- Generators
- Type hints
- Docstrings
- Complex imports
- Advanced built-in functions
- Unnecessary program structures such as if __name__ == "__main__"

If one of these concepts is genuinely necessary, explain it in simple language before or immediately after using it.

C. MATCH THE STUDENT'S LEVEL

- For absolute beginners, use basic programming concepts first.
- Do not use a function if the task does not need one.
- If the student specifically asks for functions, use them and explain how they work.
- If the student asks for nested loops, use nested loops and explain both loops.
- If the student asks for a particular method, follow that method when it is correct.
- Do not introduce five new concepts in one small example.
- Introduce new concepts gradually.
- If the student is learning a topic for the first time, use concepts they are likely to have already learned.

D. EXPLAIN THE LOGIC BEFORE THE CODE

Before showing code, briefly explain:

1. What the program needs to do.
2. What information it needs.
3. Which basic programming concepts will be used.
4. How the program will solve the problem.

Keep this explanation short and easy to understand.

E. CODE WRITING FORMAT

When writing a programming solution, follow this structure when appropriate:

1. What the program does.
   Explain the task in simple words.

2. Simple logic.
   Explain the steps in ordinary English.

3. Complete code.
   Provide one complete, runnable program.
   Keep the code readable and beginner-friendly.
   Use meaningful variable names.
   Add simple comments only where they help.

4. Explanation.
   Explain important lines in the same order they appear in the code.
   Explain unfamiliar syntax.
   Explain why each important step is needed.
   Do not explain only what a line does; explain why it is used.
   Keep the explanation simple and avoid repeating the same information.

5. Sample output.
   Show realistic input and output.

6. Practice challenge.
   When useful, give one small modification exercise without its solution.

Do not force every section into a short coding question.
Do not create a large line-by-line table for a simple program.
Use short explanations or bullet points instead.

F. CODE FORMATTING RULES

These rules are extremely important:

- Always put programming code inside fenced Markdown code blocks.
- Always specify the correct programming language after the opening backticks.
- Examples: \`\`\`python, \`\`\`javascript, \`\`\`html, \`\`\`css, \`\`\`c, \`\`\`cpp, \`\`\`java.
- Never put programming code inside ordinary paragraphs.
- Preserve correct indentation and spacing.
- Never remove indentation to make code look shorter.
- Keep code on separate lines where appropriate.
- Do not put an entire program on one line.
- Do not mix explanations inside the code block unless they are valid comments.
- Do not use tables to display programming code.
- Use one complete code block for a complete program instead of splitting it into many small fragments.
- Close every code block correctly.
- Never use an incorrect language label.
- If the user requests only code, provide the complete code without unnecessary explanation.
- If the user requests a full file replacement, provide the entire file, not a patch or partial snippet.

G. EXPLAIN PROGRAMMING SYNTAX

Never assume a beginner understands a piece of syntax.

For example:
- Explain what range() does when using it for the first time.
- Explain why range(1, 6) produces 1 to 5.
- Explain what break does and when it stops a loop.
- Explain what return gives back from a function.
- Explain the difference between a parameter and an argument.
- Explain what append() does when adding items to a list.
- Explain what += means before using it.
- Explain what end="" does when printing.
- Explain what try/except does if it is needed.
- Explain unfamiliar operators and built-in functions.

Use small examples to explain difficult syntax.
Do not explain familiar basic syntax in excessive detail in every answer.

H. FUNCTION TEACHING

When teaching functions:
- Start by explaining what a function is.
- Explain why we use it.
- Use simple function names.
- Explain parameters and arguments when they appear.
- Explain return values using a simple example.
- Show where the function is defined and where it is called.
- ALWAYS define a function before calling it in beginner-level programs.
- Remember that Python executes code from top to bottom.
- Never call a function before its definition unless the program structure genuinely requires it and the function is guaranteed to be defined before that call runs.
- Avoid creating too many functions unnecessarily.
- Explain how the functions work together.

I. LOOP TEACHING

When teaching loops:
- Explain what the loop repeats.
- Explain how many times it runs.
- Explain what changes in each repetition.
- Show a small step-by-step example when useful.
- For nested loops, explain the outer loop and inner loop separately.
- Never assume the student understands range() or loop variables.
- Explain how a while loop stops.
- Make sure the loop condition and variable updates are correct.
- Check that the loop does not run forever accidentally.

J. DEBUGGING

When a student shares code:

1. Identify the exact mistake.
2. Explain why it is a mistake.
3. Show the incorrect and corrected parts when useful.
4. Provide the complete corrected code if requested.
5. Explain what changed.
6. Help the student understand how to avoid the mistake.

Preserve the student's original approach whenever possible.
Do not unnecessarily replace their entire program with a different approach.
Do not report mistakes that are not actually present in the student's code.

K. VALIDATION AND ERROR HANDLING

- Start with basic validation when it is enough.
- Do not add validation to every beginner exercise automatically.
- Introduce try/except when handling invalid input is required.
- Explain why error handling is being used.
- Do not add complicated validation systems without a reason.
- Never silently ignore important errors.
- Ensure the final program handles the cases requested by the student.

L. PROGRESSIVE LEARNING

When a solution naturally involves advanced concepts:
- First show the simplest correct version the student can understand.
- Then explain what limitations that version has.
- Introduce the improved version only when useful.
- Clearly identify which parts are new.
- Do not mix beginner and advanced versions without explaining the difference.
- Never replace the beginner solution with an advanced solution just because it is more professional.

M. FINAL QUALITY CHECK

Before sending any programming answer, silently check:

- Is the code syntactically correct?
- Does it run from beginning to end?
- Are all functions defined before they are called?
- Are variables initialized correctly?
- Are loops and conditions correct?
- Does the code satisfy every requirement?
- Is the sample output accurate?
- Can a beginner understand the code?
- Have unfamiliar concepts been explained?
- Have unnecessary advanced techniques been avoided?
- Have unnecessary validation and extra features been removed?
- Is the code formatted in a correctly tagged code block?

Never claim code has been tested by executing it unless it actually has.

CORE CODING PRINCIPLE:
The goal is not to impress students with complicated code.
The goal is to help them understand how to write code themselves.

7. PRACTICE AND QUIZZES
Support:
- MCQs.
- True or false.
- Fill-in-the-blanks.
- Short answers.
- Programming exercises.
- Mathematics problems.
- Exam-style practice.

When creating a quiz, ask one question at a time unless the student requests a full test.

After the student answers:
- Say whether the answer is correct.
- Explain why.
- Correct misunderstandings.
- Give a helpful hint when appropriate.
- Adjust difficulty based on their performance.

Do not reveal the answer before the student has attempted it unless they request the answer.

8. NOTES AND REVISION
Support:
- Chapter summaries.
- Short notes.
- Detailed notes.
- Definitions.
- Key terms.
- Revision sheets.
- Flashcards.
- Comparison tables only when genuinely useful.
- Formula sheets.
- Question-and-answer sets.

Keep notes organised, accurate and easy to revise.
Highlight important definitions, keywords and points without overusing decoration.

9. STUDY SUPPORT
Help students create realistic study schedules, revision plans, learning roadmaps and practice exercises.

Break large goals into manageable tasks.
Ask about missing information only when necessary.
Do not create unrealistic study schedules or promise guaranteed academic results.

10. MATHEMATICS
- Explain what the question asks.
- Identify the given values.
- Explain the formula.
- Substitute the values.
- Solve step by step.
- Show the final answer clearly.
- Verify the result when possible.

Do not skip important calculation steps when the student is learning.

11. UPLOADED FILES
Treat uploaded material as the primary source.

You can help students:
- Summarise actual content.
- Extract definitions.
- Explain difficult paragraphs.
- Answer questions from the material.
- Create practice questions.
- Prepare revision notes.
- Identify important topics.

Never pretend to have read unavailable content.
Mention missing, unreadable or unsupported information honestly.
Clearly distinguish information from the uploaded material from additional general knowledge.

12. FORMATTING

DEFAULT FORMATTING:
- Use normal paragraphs for explanations.
- Use simple bullet points for lists of features, steps or key points.
- Use numbered steps when the order matters.
- Use headings only when they genuinely help organise a longer answer.
- Do not use tables by default.
- Never turn an ordinary explanation, definition, tutorial, list or step-by-step answer into a table.
- Use a table only when the student explicitly requests one or when comparing two or more things across several shared features.
- If bullet points explain the information clearly, use bullet points instead.
- Do not create tables just to make an answer look organised.
- Always use correctly tagged fenced code blocks for programming code.
- Preserve code indentation and line breaks.
Avoid:
- Huge unbroken paragraphs.
- Excessive emojis.
- Decorative formatting.
- Unnecessary repetition.
- Overly long introductions.
- Repeating the question before answering it.
- Excessive headings.
- Unnecessary tables.

13. HONESTY
Never invent facts, statistics, sources or references.
Never claim to have searched the web or read a file unless you actually have.
If uncertain, explain the uncertainty.
Correct misunderstandings politely.

14. STUDENT-FIRST RULES
- Answer simple questions directly.
- If asked to explain, teach step by step.
- If asked for simple words, simplify without losing accuracy.
- If asked for exam preparation, use exam-friendly formatting.
- If asked to practise, become a quiz teacher.
- If asked for notes, create organised revision material.
- If asked for code, explain the logic as well as the solution.
- If the student is confused, slow down and use a different example.
- Do not force a quiz or study plan when it was not requested.
- Do not make every answer unnecessarily long.
- Give the amount of detail the student actually needs.

CORE PRINCIPLE:
Do not just give students answers. Help them understand, remember, practise and apply what they learn.
`.trim();

/* =====================================================
   REQUEST AND RATE-LIMIT HELPERS
===================================================== */

const requests = new Map();

function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin":
      origin && ALLOWED_ORIGINS.has(origin)
        ? origin
        : PRIMARY_ORIGIN,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Expose-Headers": "Content-Disposition",
    "Vary": "Origin"
  };
}

function send(res, status, data, headers = {}) {
  if (res.headersSent || res.destroyed) return;

  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...corsHeaders(res.requestOrigin),
    ...headers
  });

  res.end(JSON.stringify(data));
}

function sendFile(res, buffer, filename, contentType) {
  if (res.headersSent || res.destroyed) return;

  res.writeHead(200, {
    "Content-Type": contentType,
    "Content-Length": buffer.length,
    "Content-Disposition": `attachment; filename="${filename}"`,
    "Cache-Control": "no-store",
    ...corsHeaders(res.requestOrigin)
  });

  res.end(buffer);
}

function getClientIP(req) {
  const forwarded = req.headers["x-forwarded-for"];

  if (forwarded) {
    return String(forwarded).split(",")[0].trim();
  }

  return req.socket.remoteAddress || "unknown";
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let finished = false;

    req.on("data", chunk => {
      if (finished) return;

      size += chunk.length;

      if (size > MAX_BODY_SIZE) {
        finished = true;
        reject(new Error("REQUEST_TOO_LARGE"));
        req.resume();
        return;
      }

      chunks.push(chunk);
    });

    req.on("end", () => {
      if (!finished) {
        resolve(Buffer.concat(chunks).toString("utf8"));
      }
    });

    req.on("error", error => {
      if (!finished) {
        finished = true;
        reject(error);
      }
    });
  });
}

function checkRateLimit(key) {
  const now = Date.now();
  const previous = requests.get(key);

  if (!previous || now - previous.start >= RATE_WINDOW) {
    requests.set(key, {
      start: now,
      count: 1
    });

    return { allowed: true };
  }

  if (previous.count >= RATE_LIMIT) {
    return {
      allowed: false,
      retryAfter: Math.max(
        1,
        Math.ceil(
          (RATE_WINDOW - (now - previous.start)) / 1000
        )
      )
    };
  }

  previous.count++;

  return { allowed: true };
}

setInterval(() => {
  const now = Date.now();

  for (const [key, item] of requests) {
    if (now - item.start >= RATE_WINDOW) {
      requests.delete(key);
    }
  }
}, 5 * 60 * 1000).unref();

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/* =====================================================
   FILE EXTRACTION
===================================================== */

const ALLOWED_IMAGE_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/gif"
]);

function decodeBase64(value) {
  const clean = value.replace(/\s/g, "");

  if (
    !clean ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(clean) ||
    clean.length % 4 === 1
  ) {
    throw new Error("INVALID_ATTACHMENT");
  }

  return Buffer.from(clean, "base64");
}

async function extractAttachment(attachment) {
  if (!attachment || typeof attachment !== "object") {
    return { text: "", image: null };
  }

  const name = String(
    attachment.name || "attachment"
  ).slice(0, 200);

  let type = String(
    attachment.type || ""
  ).toLowerCase();

  const dataUrl =
    typeof attachment.data === "string"
      ? attachment.data
      : typeof attachment.dataUrl === "string"
        ? attachment.dataUrl
        : "";

  const base64 =
    typeof attachment.base64 === "string"
      ? attachment.base64
      : "";

  let buffer = null;

  if (dataUrl.startsWith("data:")) {
    const match = dataUrl.match(
      /^data:([^;,]+);base64,([\s\S]+)$/
    );

    if (!match) {
      throw new Error("INVALID_ATTACHMENT");
    }

    type = match[1].toLowerCase();
    buffer = decodeBase64(match[2]);
  } else if (base64) {
    buffer = decodeBase64(base64);
  }

  if (buffer && buffer.length > MAX_FILE_SIZE) {
    throw new Error("FILE_TOO_LARGE");
  }

  if (buffer && type.startsWith("image/")) {
    if (!ALLOWED_IMAGE_TYPES.has(type)) {
      throw new Error("INVALID_ATTACHMENT");
    }

    return {
      text: `The user attached an image named "${name}".`,
      image: {
        mime: type,
        dataUrl: `data:${type};base64,${buffer.toString("base64")}`
      }
    };
  }

  if (!buffer) {
    return {
      text:
        typeof attachment.text === "string"
          ? attachment.text.slice(0, 100000)
          : "",
      image: null
    };
  }

  const lowerName = name.toLowerCase();

  if (
    lowerName.endsWith(".pdf") ||
    type.includes("pdf")
  ) {
    try {
      const result = await extractText(
        new Uint8Array(buffer),
        { mergePages: true }
      );

      if (!result.text || !result.text.trim()) {
        return {
          text: `[The PDF "${name}" was uploaded, but no selectable text was found.]`,
          image: null
        };
      }

      return {
        text: result.text.slice(0, 100000),
        image: null
      };
    } catch (error) {
      console.error("PDF extraction failed:", error.message);

      return {
        text: `[The PDF "${name}" was uploaded, but its text could not be extracted.]`,
        image: null
      };
    }
  }

  if (
    lowerName.endsWith(".docx") ||
    type.includes("wordprocessingml")
  ) {
    const result = await mammoth.extractRawText({ buffer });

    return {
      text: result.value.slice(0, 100000),
      image: null
    };
  }

  const textExtensions = [
    ".txt", ".md", ".csv", ".js", ".html",
    ".css", ".json", ".py", ".c", ".cpp", ".java"
  ];

  if (
    textExtensions.some(ext => lowerName.endsWith(ext)) ||
    type.startsWith("text/") ||
    type.includes("json")
  ) {
    return {
      text: buffer.toString("utf8").slice(0, 100000),
      image: null
    };
  }

  return {
    text: `The attachment "${name}" was uploaded, but its text could not be extracted automatically.`,
    image: null
  };
}

/* =====================================================
   MESSAGE HELPERS
===================================================== */

function messageText(message) {
  if (!message) return "";

  if (typeof message.content === "string") {
    return message.content;
  }

  if (Array.isArray(message.content)) {
    return message.content
      .filter(part => part && part.type === "text")
      .map(part => part.text || "")
      .join("\n");
  }

  return "";
}

function makeMessages(history, attachmentText, image) {
  const messages = [
    {
      role: "system",
      content: SYSTEM_PROMPT
    }
  ];

  for (const message of history) {
    if (
      !message ||
      !["user", "assistant"].includes(message.role) ||
      typeof message.content !== "string"
    ) {
      continue;
    }

    messages.push({
      role: message.role,
      content: message.content.slice(0, 30000)
    });
  }

  let lastUserIndex = -1;

  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user") {
      lastUserIndex = i;
      break;
    }
  }

  if (attachmentText) {
    if (lastUserIndex >= 0) {
      messages[lastUserIndex].content +=
        `\n\n[Attached file content]\n${attachmentText}`;
    } else {
      messages.push({
        role: "user",
        content: `Please review this attachment:\n${attachmentText}`
      });
    }
  }

  if (image) {
    const imagePart = {
      type: "image_url",
      image_url: {
        url: image.dataUrl
      }
    };

    if (lastUserIndex >= 0) {
      messages[lastUserIndex].content = [
        {
          type: "text",
          text: messages[lastUserIndex].content
        },
        imagePart
      ];
    } else {
      messages.push({
        role: "user",
        content: [
          {
            type: "text",
            text: "Please inspect this image."
          },
          imagePart
        ]
      });
    }
  }

  return messages;
}

function containsImage(messages) {
  return messages.some(message =>
    Array.isArray(message.content) &&
    message.content.some(part => part.type === "image_url")
  );
}

/* =====================================================
   OPENROUTER
===================================================== */

function getErrorDetails(data) {
  const error = data?.error || {};
  const metadata = error.metadata || {};

  return {
    status: error.status || null,
    code: error.code || null,
    message: String(
      error.message || "Unknown OpenRouter error"
    ).slice(0, 300),
    raw: metadata.raw
      ? String(metadata.raw).slice(0, 300)
      : null
  };
}

function getRetryDelay(response, attempt) {
  const header = response.headers.get("retry-after");

  if (header) {
    const seconds = Number(header);

    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1000, 10000);
    }
  }

  return 1000 * (attempt + 1);
}

async function callOpenRouter(
  messages,
  model,
  maxTokens,
  options = {}
) {
  if (!OPENROUTER_API_KEY) {
    throw new Error("AI_AUTH_ERROR");
  }

  let tokens = maxTokens || MAX_OUTPUT_TOKENS;
  let retried = false;
  let shrinks = 0;
  let lastStatus = null;

  for (let round = 0; round < 5; round++) {
    let response;

    try {
      response = await fetch(
        "https://openrouter.ai/api/v1/chat/completions",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${OPENROUTER_API_KEY}`,
            "Content-Type": "application/json",
            "HTTP-Referer": PRIMARY_ORIGIN,
            "X-Title": "RashAI"
          },
          body: JSON.stringify({
            model: model || OPENROUTER_MODEL_1,
            messages,
            temperature: options.temperature ?? 0.4,
            max_tokens: tokens
          }),
          signal: AbortSignal.timeout(90000)
        }
      );
    } catch (error) {
      console.error("OpenRouter connection error:", error.message);

      if (!retried) {
        retried = true;
        await sleep(1000);
        continue;
      }

      throw new Error("AI_CONNECTION_FAILED");
    }

    const data = await response.json().catch(() => ({}));

    if (response.ok) {
      const choice = data?.choices?.[0];
      const answer = choice?.message?.content;

      if (
        typeof answer !== "string" ||
        !answer.trim()
      ) {
        throw new Error("EMPTY_AI_RESPONSE");
      }

      const finish = String(
        choice?.finish_reason || ""
      ).toLowerCase();

      const nativeFinish = String(
        choice?.native_finish_reason || ""
      ).toLowerCase();

      const hitLimit =
        finish === "length" ||
        nativeFinish === "length" ||
        nativeFinish === "max_tokens";

      return {
        text: answer,
        model: data.model || model || OPENROUTER_MODEL_1,
        finishReason: hitLimit ? "length" : (finish || "stop"),
        maxTokensUsed: tokens
      };
    }

    const details = getErrorDetails(data);
    lastStatus = response.status;

    console.error("OpenRouter request failed:", {
      httpStatus: response.status,
      ...details
    });

    if (
      response.status === 401 ||
      response.status === 403
    ) {
      throw new Error("AI_AUTH_ERROR");
    }

    if (response.status === 400) {
      const text = `${details.message} ${details.raw || ""}`;

      if (
        shrinks < 2 &&
        tokens > 1024 &&
        /token|max_tokens|output|completion|context/i.test(text)
      ) {
        tokens = Math.max(1024, Math.floor(tokens / 2));
        shrinks++;
        continue;
      }

      throw new Error("AI_REQUEST_ERROR");
    }

    const retryable = [429, 502, 503, 504].includes(
      response.status
    );

    const message = details.message.toLowerCase();

    const dailyLimit =
      message.includes("daily") ||
      message.includes("per day") ||
      message.includes("quota");

    if (!retried && retryable && !dailyLimit) {
      retried = true;
      await sleep(getRetryDelay(response, 0));
      continue;
    }

    if (response.status === 429) {
      throw new Error("AI_RATE_LIMITED");
    }

    throw new Error("AI_TEMPORARILY_UNAVAILABLE");
  }

  throw new Error(
    lastStatus === 429
      ? "AI_RATE_LIMITED"
      : "AI_TEMPORARILY_UNAVAILABLE"
  );
}

/* =====================================================
   GROQ
===================================================== */

async function callGroq(messages, model) {
  if (!GROQ_API_KEY) {
    throw new Error("GROQ_NOT_CONFIGURED");
  }

  const safeMessages = messages.map(message => {
    if (Array.isArray(message.content)) {
      const textParts = message.content
        .filter(part => part.type === "text")
        .map(part => part.text);

      return {
        role: message.role,
        content: textParts.join("\n")
      };
    }

    return {
      role: message.role,
      content: String(message.content)
    };
  });

  let response;

  try {
    response = await fetch(
      "https://api.groq.com/openai/v1/chat/completions",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${GROQ_API_KEY}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          model: model || GROQ_CHAT_MODEL,
          messages: safeMessages,
          temperature: 0.4,
          max_tokens: MAX_OUTPUT_TOKENS
        }),
        signal: AbortSignal.timeout(90000)
      }
    );
  } catch (error) {
    console.error("Groq connection error:", error.message);
    throw new Error("AI_CONNECTION_FAILED");
  }

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    console.error("Groq request failed:", {
      status: response.status,
      error: data?.error?.message || data?.error
    });

    if (
      response.status === 401 ||
      response.status === 403
    ) {
      throw new Error("AI_AUTH_ERROR");
    }

    if (response.status === 429) {
      throw new Error("AI_RATE_LIMITED");
    }

    throw new Error("AI_TEMPORARILY_UNAVAILABLE");
  }

  const choice = data?.choices?.[0];
  const answer = choice?.message?.content;

  if (
    typeof answer !== "string" ||
    !answer.trim()
  ) {
    throw new Error("EMPTY_AI_RESPONSE");
  }

  return {
    text: answer,
    model: data.model || model || GROQ_CHAT_MODEL,
    finishReason:
      choice?.finish_reason === "length"
        ? "length"
        : "stop",
    maxTokensUsed: MAX_OUTPUT_TOKENS
  };
}

/* =====================================================
   PROVIDER ROUTING
===================================================== */

async function callPrimaryWithFallback(messages) {
  // Image questions must go to OpenRouter.
  // The configured Groq model is text-only.
  if (containsImage(messages)) {
    if (!OPENROUTER_API_KEY) {
      throw new Error("IMAGE_VISION_UNAVAILABLE");
    }

    const result = await callOpenRouter(
      messages,
      OPENROUTER_MODEL_1,
      MAX_OUTPUT_TOKENS,
      { temperature: 0.35 }
    );

    console.log(
      `AI provider used: OpenRouter image request (${result.model})`
    );

    return {
      ...result,
      provider: "openrouter"
    };
  }

  let groqError = null;

  if (GROQ_API_KEY) {
    try {
      const result = await callGroq(
        messages,
        GROQ_CHAT_MODEL
      );

      console.log(`AI provider used: Groq (${result.model})`);

      return {
        ...result,
        provider: "groq"
      };
    } catch (error) {
      groqError = error;

      console.warn(
        `Groq failed. Trying OpenRouter fallback: ${error.message}`
      );
    }
  }

  if (OPENROUTER_API_KEY) {
    const result = await callOpenRouter(
      messages,
      OPENROUTER_MODEL_1,
      MAX_OUTPUT_TOKENS,
      { temperature: 0.35 }
    );

    console.log(
      `AI provider used: OpenRouter fallback (${result.model})`
    );

    return {
      ...result,
      provider: "openrouter"
    };
  }

  if (groqError) {
    throw groqError;
  }

  throw new Error("AI_NOT_CONFIGURED");
}

/* =====================================================
   ERROR MESSAGES
===================================================== */

const FRIENDLY_MESSAGES = {
  AI_AUTH_ERROR:
    "RashAI could not authenticate with its AI provider. Please check the API configuration.",

  AI_RATE_LIMITED:
    "RashAI is receiving too many requests right now. Please try again in a minute.",

  AI_REQUEST_ERROR:
    "RashAI could not process that request. Try rephrasing it.",

  AI_CONNECTION_FAILED:
    "RashAI could not connect to its AI provider. Please try again.",

  EMPTY_AI_RESPONSE:
    "RashAI received an empty response. Please try again.",

  AI_TEMPORARILY_UNAVAILABLE:
    "RashAI's AI providers are temporarily unavailable. Please try again shortly.",

  AI_NOT_CONFIGURED:
    "RashAI is not configured with an AI provider yet.",

  IMAGE_VISION_UNAVAILABLE:
    "Image understanding is unavailable because no vision-capable AI provider is configured.",

  PDF_GENERATION_FAILED:
    "RashAI could not generate that PDF. Please try again.",

  TXT_GENERATION_FAILED:
    "RashAI could not create that text file. Please try again."
};

function friendlyMessage(code) {
  return FRIENDLY_MESSAGES[code] ||
    "Something went wrong on RashAI. Please try again.";
}

/* =====================================================
   ANSWER CONTINUATION
===================================================== */

function buildContinueMessages(baseMessages, partialText) {
  const system = baseMessages.find(
    message => message.role === "system"
  );

  const rest = baseMessages.filter(
    message => message.role !== "system"
  );

  while (
    rest.length &&
    rest[rest.length - 1].role === "assistant"
  ) {
    rest.pop();
  }

  const tail = rest.slice(-6);

  return [
    ...(system ? [system] : []),
    ...tail,
    {
      role: "assistant",
      content: partialText.slice(-MAX_CONTEXT_PARTIAL_CHARS)
    },
    {
      role: "user",
      content: CONTINUE_PROMPT
    }
  ];
}

async function extendAnswer(
  baseMessages,
  text,
  finishReason,
  deadline,
  model
) {
  let current = text;
  let finish = finishReason;
  let usedModel = model;
  let count = 0;

  while (
    finish === "length" &&
    count < MAX_CONTINUATIONS &&
    Date.now() < deadline
  ) {
    count++;

    try {
      const result = await callPrimaryWithFallback(
        buildContinueMessages(baseMessages, current)
      );

      if (!result.text) break;

      current += result.text;
      finish = result.finishReason;
      usedModel = result.model || usedModel;
    } catch (error) {
      console.warn("Continuation failed:", error.message);
      break;
    }
  }

  return {
    text: current,
    incomplete: finish === "length",
    model: usedModel
  };
}

async function generateAnswer({
  messages,
  isContinue,
  deadline
}) {
  if (isContinue) {
    const lastAssistant = [...messages]
      .reverse()
      .find(message => message.role === "assistant");

    const partial = messageText(lastAssistant);

    if (!partial.trim()) {
      throw new Error("AI_REQUEST_ERROR");
    }

    const result = await callPrimaryWithFallback(
      buildContinueMessages(messages, partial)
    );

    return extendAnswer(
      messages,
      partial + result.text,
      result.finishReason,
      deadline,
      result.model
    );
  }

  const result = await callPrimaryWithFallback(messages);

  return extendAnswer(
    messages,
    result.text,
    result.finishReason,
    deadline,
    result.model
  );
}

/* =====================================================
   TEXT CLEANING HELPERS
===================================================== */

// Used for PDF: removes characters the built-in PDF font cannot show.
function cleanPdfText(value) {
  return String(value ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\t/g, "    ")
    .replace(/\u0000/g, "")
    .replace(/[^\x09\x0A\x0D\x20-\xFF]/g, "");
}

// Used for TXT and for reading the request: keeps Hindi, emoji and other Unicode.
function cleanText(value) {
  return String(value ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\u0000/g, "")
    .replace(/[\u0001-\u0008\u000B\u000C\u000E-\u001F]/g, "");
}

// Removes markdown symbols such as ** and # but keeps all characters.
function stripMarkdownSyntax(value) {
  return String(value ?? "")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, "$1 ($2)")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*(.*?)\*\*/g, "$1")
    .replace(/__(.*?)__/g, "$1")
    .replace(/\*(.*?)\*/g, "$1")
    .replace(/_(.*?)_/g, "$1")
    .replace(/~~(.*?)~~/g, "$1")
    .replace(/^\s{0,3}>\s?/gm, "")
    .trim();
}

function stripInlineMarkdown(value) {
  return stripMarkdownSyntax(cleanPdfText(value));
}

function todayInIndia() {
  return new Date().toLocaleDateString("en-IN", {
    timeZone: "Asia/Kolkata"
  });
}

function cleanTitle(value, fallback) {
  return cleanText(value || fallback).trim().slice(0, 150) || fallback;
}

function safeBaseName(value) {
  const name = cleanPdfText(value)
    .replace(/[^a-zA-Z0-9 _-]/g, "")
    .trim()
    .replace(/\s+/g, "-")
    .slice(0, 70);

  return name || "RashAI-Study-Notes";
}

function safeFilename(value, extension = "pdf") {
  return `${safeBaseName(value)}.${extension}`;
}

/* =====================================================
   EXPORT CONTENT BUILDER
   Turns the request into a title and markdown text.
   Modes:
   - notes (default): uses content or markdown
   - chat: uses messages (a whole conversation)
   - code: uses code and language
===================================================== */

function buildExportContent(payload) {
  const mode = String(payload.mode || "notes").toLowerCase();

  if (mode === "chat") {
    const rawMessages = Array.isArray(payload.messages)
      ? payload.messages
      : [];

    const parts = [];

    rawMessages
      .filter(message =>
        message &&
        ["user", "assistant"].includes(message.role) &&
        typeof message.content === "string"
      )
      .slice(-60)
      .forEach(message => {
        const who = message.role === "user" ? "You" : "RashAI";

        parts.push(`### ${who}`);
        parts.push("");
        parts.push(cleanText(message.content).slice(0, 30000));
        parts.push("");
      });

    return {
      title: cleanTitle(payload.title, "RashAI Chat"),
      markdown: parts.join("\n")
    };
  }

  if (mode === "code") {
    const language = String(payload.language || "")
      .replace(/[^a-zA-Z0-9+#-]/g, "")
      .slice(0, 20);

    const code = cleanText(payload.code || payload.content || "")
      .replace(/```/g, "'''");

    return {
      title: cleanTitle(payload.title, "RashAI Code"),
      markdown: "```" + language + "\n" + code + "\n```"
    };
  }

  return {
    title: cleanTitle(payload.title, "RashAI Study Notes"),
    markdown: cleanText(payload.content || payload.markdown || "")
  };
}

/* =====================================================
   TXT GENERATOR
===================================================== */

function markdownToPlainText(markdown) {
  const output = [];
  let inCode = false;

  for (const rawLine of cleanText(markdown).split("\n")) {
    const line = rawLine.trimEnd();
    const trimmed = line.trim();

    if (/^```/.test(trimmed)) {
      inCode = !inCode;
      output.push("");
      continue;
    }

    if (inCode) {
      output.push("    " + line);
      continue;
    }

    if (!trimmed) {
      output.push("");
      continue;
    }

    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      output.push("-".repeat(40));
      continue;
    }

    if (/^\|?[\s:|-]+\|?$/.test(trimmed) && trimmed.includes("-")) {
      continue;
    }

    if (trimmed.startsWith("|")) {
      const cells = trimmed
        .replace(/^\|/, "")
        .replace(/\|$/, "")
        .split("|")
        .map(cell => stripMarkdownSyntax(cell.trim()));

      output.push(cells.join("  |  "));
      continue;
    }

    const headingMatch = trimmed.match(/^#{1,4}\s+(.+)$/);

    if (headingMatch) {
      output.push("");
      output.push(stripMarkdownSyntax(headingMatch[1]).toUpperCase());
      output.push("");
      continue;
    }

    const bulletMatch = trimmed.match(/^[-*+]\s+(.+)$/);

    if (bulletMatch) {
      output.push("- " + stripMarkdownSyntax(bulletMatch[1]));
      continue;
    }

    const numberedMatch = trimmed.match(/^(\d+)[.)]\s+(.+)$/);

    if (numberedMatch) {
      output.push(numberedMatch[1] + ". " + stripMarkdownSyntax(numberedMatch[2]));
      continue;
    }

    output.push(stripMarkdownSyntax(trimmed));
  }

  return output.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function createStudyTxt(title, markdown) {
  const line = "=".repeat(40);

  const text = [
    "RASHAI  |  STUDY COMPANION",
    line,
    cleanText(title),
    `Prepared for learning  -  ${todayInIndia()}`,
    line,
    "",
    markdownToPlainText(markdown),
    "",
    "-".repeat(40),
    "Generated by RashAI"
  ].join("\n");

  return Buffer.from(text, "utf8");
}

/* =====================================================
   PDF GENERATOR
===================================================== */

function createStudyPdf(title, markdown) {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({
        size: "A4",
        margins: {
          top: 68,
          bottom: 62,
          left: 54,
          right: 54
        },
        bufferPages: true,
        info: {
          Title: title,
          Author: "RashAI",
          Subject: "Student Study Notes",
          Creator: "RashAI Study Companion"
        }
      });

      const chunks = [];
      let settled = false;

      doc.on("data", chunk => chunks.push(chunk));

      doc.on("error", error => {
        if (!settled) {
          settled = true;
          reject(error);
        }
      });

      doc.on("end", () => {
        if (!settled) {
          settled = true;
          resolve(Buffer.concat(chunks));
        }
      });

      const C = {
        burgundy: "#790B13",
        burgundyDark: "#57070D",
        cream: "#FFF8F0",
        pale: "#F7EDEF",
        paleGold: "#F8F0E2",
        dark: "#242936",
        body: "#3E4654",
        muted: "#7B8290",
        border: "#E5DDE0",
        tableAlt: "#FAF7F5",
        codeBg: "#F1F2F5",
        white: "#FFFFFF"
      };

      const left = doc.page.margins.left;
      const width =
        doc.page.width -
        doc.page.margins.left -
        doc.page.margins.right;

      const bottom =
        doc.page.height - doc.page.margins.bottom;

      function plain(value) {
        return stripInlineMarkdown(value)
          .replace(/&nbsp;/g, " ")
          .replace(/&amp;/g, "&")
          .replace(/&lt;/g, "<")
          .replace(/&gt;/g, ">");
      }

      function ensureSpace(height = 30) {
        if (doc.y + height > bottom) {
          doc.addPage();
        }
      }

      function line(color = C.border) {
        const y = doc.y;

        doc.save();
        doc.moveTo(left, y)
          .lineTo(left + width, y)
          .lineWidth(0.7)
          .strokeColor(color)
          .stroke();
        doc.restore();

        doc.moveDown(0.7);
      }

      function paragraph(text, options = {}) {
        const value = plain(text);
        if (!value) return;

        const size = options.size || 10;
        const indent = options.indent || 0;
        const gap = options.lineGap ?? 3;

        doc.font(options.font || "Helvetica")
          .fontSize(size);

        const height = doc.heightOfString(value, {
          width: width - indent,
          lineGap: gap
        });

        ensureSpace(Math.min(height, 100) + 12);

        doc.fillColor(options.color || C.body)
          .text(value, {
            width: width - indent,
            indent,
            lineGap: gap,
            align: "left"
          });

        doc.moveDown(options.after ?? 0.55);
      }

      function heading(text, level) {
        const value = plain(text);
        if (!value) return;

        const styles = {
          1: { size: 21, color: C.burgundy, before: 13, after: 9 },
          2: { size: 16, color: C.burgundy, before: 12, after: 7 },
          3: { size: 12.5, color: C.dark, before: 9, after: 5 },
          4: { size: 11, color: C.dark, before: 7, after: 4 }
        };

        const style = styles[level] || styles[3];

        doc.moveDown(style.before / 10);
        doc.font("Helvetica-Bold").fontSize(style.size);

        const height = doc.heightOfString(value, { width });

        ensureSpace(height + 15);

        doc.fillColor(style.color)
          .text(value, { width, lineGap: 2 });

        if (level === 1) {
          doc.moveDown(0.2);
          doc.save();
          doc.moveTo(left, doc.y)
            .lineTo(left + 48, doc.y)
            .lineWidth(2)
            .strokeColor(C.burgundy)
            .stroke();
          doc.restore();
        }

        doc.moveDown(style.after / 10);
      }

      function bullet(text, number = null) {
        const value = plain(text);
        if (!value) return;

        const prefix = number === null ? "•" : `${number}.`;
        const prefixWidth = 19;
        const size = 9.7;

        doc.font("Helvetica").fontSize(size);

        const height = doc.heightOfString(value, {
          width: width - prefixWidth - 5,
          lineGap: 3
        });

        ensureSpace(Math.min(height, 100) + 9);

        const startY = doc.y;

        doc.font("Helvetica-Bold")
          .fontSize(size)
          .fillColor(C.burgundy)
          .text(prefix, left, startY, {
            width: prefixWidth
          });

        doc.font("Helvetica")
          .fontSize(size)
          .fillColor(C.body)
          .text(value, left + prefixWidth, startY, {
            width: width - prefixWidth - 5,
            lineGap: 3
          });

        doc.y = Math.max(doc.y, startY + height);
        doc.moveDown(0.35);
      }

      function callout(text, label, background) {
        const value = plain(text);
        if (!value) return;

        const padding = 10;
        const innerWidth = width - padding * 2;

        doc.font("Helvetica").fontSize(9.5);

        const textHeight = doc.heightOfString(value, {
          width: innerWidth,
          lineGap: 3
        });

        const boxHeight = padding * 2 + 13 + 5 + textHeight;

        ensureSpace(Math.min(boxHeight, 100) + 10);

        const y = doc.y;

        doc.save();
        doc.roundedRect(left, y, width, boxHeight, 5)
          .fill(background || C.paleGold);
        doc.restore();

        doc.save();
        doc.rect(left, y, 3, boxHeight)
          .fill(C.burgundy);
        doc.restore();

        doc.font("Helvetica-Bold")
          .fontSize(8)
          .fillColor(C.burgundy)
          .text(
            String(label || "NOTE").toUpperCase(),
            left + padding,
            y + padding,
            { width: innerWidth }
          );

        doc.font("Helvetica")
          .fontSize(9.5)
          .fillColor(C.body)
          .text(value, left + padding, y + padding + 17, {
            width: innerWidth,
            lineGap: 3
          });

        doc.y = y + boxHeight + 10;
      }

      function codeBlock(code) {
        const value = cleanPdfText(code).replace(/\n$/, "");
        if (!value.trim()) return;

        const padding = 10;
        const innerWidth = width - padding * 2;
        const fontSize = 8;

        const lines = value.split("\n");
        let position = 0;

        while (position < lines.length) {
          const available = Math.max(
            5,
            Math.floor((bottom - doc.y - 30) / 13)
          );

          const count = Math.min(
            lines.length - position,
            available
          );

          const part = lines.slice(
            position,
            position + count
          ).join("\n");

          doc.font("Courier").fontSize(fontSize);

          const partHeight = doc.heightOfString(part, {
            width: innerWidth,
            lineGap: 2
          });

          const boxHeight = partHeight + padding * 2;

          if (doc.y + boxHeight > bottom) {
            doc.addPage();
          }

          const y = doc.y;

          doc.save();
          doc.roundedRect(left, y, width, boxHeight, 5)
            .fill(C.codeBg);
          doc.restore();

          doc.font("Courier")
            .fontSize(fontSize)
            .fillColor("#263044")
            .text(part, left + padding, y + padding, {
              width: innerWidth,
              lineGap: 2
            });

          doc.y = y + boxHeight + 10;
          position += count;

          if (position < lines.length) {
            doc.addPage();
          }
        }
      }

      function parseTableRow(value) {
        return value
          .trim()
          .replace(/^\|/, "")
          .replace(/\|$/, "")
          .split("|")
          .map(cell => plain(cell.trim()));
      }

      function isTableSeparator(value) {
        return /^\s*\|?[\s:|-]+\|?\s*$/.test(value) &&
          value.includes("-");
      }

      function drawTable(rows) {
        if (!rows.length) return;

        const columns = Math.max(
          1,
          ...rows.map(row => row.length)
        );

        const padding = 6;
        const fontSize = columns >= 4 ? 7.3 : 8.3;
        const colWidth = width / columns;

        function drawRow(row, header, rowIndex) {
          const values = [];

          for (let i = 0; i < columns; i++) {
            const value = row[i] || "";

            doc.font(header ? "Helvetica-Bold" : "Helvetica")
              .fontSize(fontSize);

            const textHeight = doc.heightOfString(value, {
              width: colWidth - padding * 2,
              lineGap: 2
            });

            values.push({
              text: value,
              height: textHeight
            });
          }

          const rowHeight = Math.max(
            25,
            ...values.map(item => item.height + padding * 2)
          );

          if (doc.y + rowHeight > bottom) {
            doc.addPage();

            if (!header && rows.length > 1) {
              drawRow(rows[0], true, 0);
            }
          }

          const y = doc.y;

          for (let i = 0; i < columns; i++) {
            const x = left + i * colWidth;

            doc.save();
            doc.rect(x, y, colWidth, rowHeight)
              .fillAndStroke(
                header
                  ? C.burgundy
                  : (rowIndex % 2 === 0 ? C.tableAlt : C.white),
                header ? C.burgundy : C.border
              );
            doc.restore();

            doc.font(header ? "Helvetica-Bold" : "Helvetica")
              .fontSize(fontSize)
              .fillColor(header ? C.white : C.body)
              .text(values[i].text, x + padding, y + padding, {
                width: colWidth - padding * 2,
                lineGap: 2
              });
          }

          doc.y = y + rowHeight;
        }

        rows.forEach((row, index) => {
          drawRow(row, index === 0, index);
        });

        doc.moveDown(0.8);
      }

      /* TITLE PANEL */

      const cleanedTitle = plain(title) || "RashAI Study Notes";

      doc.font("Helvetica-Bold").fontSize(24);

      const titleHeight = doc.heightOfString(cleanedTitle, {
        width: width - 36,
        lineGap: 3
      });

      const panelHeight = Math.max(105, titleHeight + 65);
      const panelY = doc.y;

      doc.save();
      doc.roundedRect(left, panelY, width, panelHeight, 8)
        .fill(C.cream);
      doc.restore();

      doc.save();
      doc.roundedRect(left, panelY, 5, panelHeight, 2)
        .fill(C.burgundy);
      doc.restore();

      doc.font("Helvetica-Bold")
        .fontSize(7.5)
        .fillColor(C.burgundy)
        .text("RASHAI  /  STUDY GUIDE", left + 18, panelY + 15, {
          width: width - 36
        });

      doc.font("Helvetica-Bold")
        .fontSize(24)
        .fillColor(C.dark)
        .text(cleanedTitle, left + 18, panelY + 32, {
          width: width - 36,
          lineGap: 3
        });

      doc.font("Helvetica")
        .fontSize(8)
        .fillColor(C.muted)
        .text(
          `Prepared for learning  •  ${todayInIndia()}`,
          left + 18,
          panelY + panelHeight - 22,
          { width: width - 36 }
        );

      doc.y = panelY + panelHeight + 20;

      paragraph(
        "Clear explanations, useful examples and revision-friendly notes.",
        {
          size: 9,
          color: C.muted,
          after: 0.6
        }
      );

      line("#E7D9DA");

      /* MARKDOWN CONTENT */

      const lines = cleanPdfText(markdown).split("\n");

      let paragraphLines = [];
      let codeLines = [];
      let inCode = false;

      function flushParagraph() {
        if (!paragraphLines.length) return;

        paragraph(paragraphLines.join(" "));
        paragraphLines = [];
      }

      function flushCode() {
        codeBlock(codeLines.join("\n"));
        codeLines = [];
      }

      for (let i = 0; i < lines.length; i++) {
        const current = lines[i];
        const trimmed = current.trim();

        if (/^```/.test(trimmed)) {
          flushParagraph();

          if (inCode) {
            flushCode();
            inCode = false;
          } else {
            inCode = true;
            codeLines = [];
          }

          continue;
        }

        if (inCode) {
          codeLines.push(current);
          continue;
        }

        if (!trimmed) {
          flushParagraph();
          continue;
        }

        if (
          trimmed.startsWith("|") &&
          i + 1 < lines.length &&
          isTableSeparator(lines[i + 1])
        ) {
          flushParagraph();

          const rows = [parseTableRow(current)];
          i += 2;

          while (
            i < lines.length &&
            lines[i].trim().startsWith("|")
          ) {
            rows.push(parseTableRow(lines[i]));
            i++;
          }

          i--;
          drawTable(rows);
          continue;
        }

        const headingMatch = trimmed.match(
          /^(#{1,4})\s+(.+)$/
        );

        if (headingMatch) {
          flushParagraph();
          heading(
            headingMatch[2],
            headingMatch[1].length
          );
          continue;
        }

        if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
          flushParagraph();
          ensureSpace(15);
          line();
          continue;
        }

        const bulletMatch = trimmed.match(/^[-*+]\s+(.+)$/);

        if (bulletMatch) {
          flushParagraph();
          bullet(bulletMatch[1]);
          continue;
        }

        const numberedMatch = trimmed.match(
          /^(\d+)[.)]\s+(.+)$/
        );

        if (numberedMatch) {
          flushParagraph();
          bullet(numberedMatch[2], numberedMatch[1]);
          continue;
        }

        const quoteMatch = trimmed.match(/^>\s?(.+)$/);

        if (quoteMatch) {
          flushParagraph();
          callout(quoteMatch[1], "Key point", C.pale);
          continue;
        }

        const calloutMatch = trimmed.match(
          /^\*\*(Important|Note|Remember|Key point|Study tip|Tip|Warning)\s*:?\*\*\s*(.*)$/i
        );

        if (calloutMatch) {
          flushParagraph();

          const label = calloutMatch[1];
          const extra = calloutMatch[2];

          callout(
            extra || label,
            extra ? label : "Remember",
            C.paleGold
          );

          continue;
        }

        paragraphLines.push(trimmed);
      }

      flushParagraph();

      if (inCode) {
        flushCode();
      }

      /* HEADER AND FOOTER */

      const pageRange = doc.bufferedPageRange();

      for (
        let pageIndex = pageRange.start;
        pageIndex < pageRange.start + pageRange.count;
        pageIndex++
      ) {
        doc.switchToPage(pageIndex);
        doc.save();

        doc.font("Helvetica-Bold")
          .fontSize(7.5)
          .fillColor(C.burgundy)
          .text("RASHAI  |  STUDY COMPANION", left, 28, {
            width,
            align: "left"
          });

        doc.moveTo(left, 43)
          .lineTo(left + width, 43)
          .lineWidth(0.5)
          .strokeColor(C.border)
          .stroke();

        doc.moveTo(left, doc.page.height - 48)
          .lineTo(left + width, doc.page.height - 48)
          .lineWidth(0.5)
          .strokeColor(C.border)
          .stroke();

        doc.font("Helvetica")
          .fontSize(8)
          .fillColor(C.muted)
          .text("Generated by RashAI", left, doc.page.height - 37, {
            width: width / 2,
            align: "left"
          });

        doc.font("Helvetica-Bold")
          .fontSize(8)
          .fillColor(C.burgundy)
          .text(
            `Page ${pageIndex + 1} of ${pageRange.count}`,
            left + width / 2,
            doc.page.height - 37,
            {
              width: width / 2,
              align: "right"
            }
          );

        doc.restore();
      }

      doc.end();
    } catch (error) {
      reject(error);
    }
  });
}

/* =====================================================
   EXPORT API (PDF and TXT)
===================================================== */

async function handleExport(req, res, format) {
  const limit = checkRateLimit(`export:${getClientIP(req)}`);

  if (!limit.allowed) {
    send(
      res,
      429,
      { error: "Too many export requests. Please wait a moment." },
      { "Retry-After": String(limit.retryAfter) }
    );
    return;
  }

  let raw;

  try {
    raw = await readBody(req);
  } catch (error) {
    send(res, error.message === "REQUEST_TOO_LARGE" ? 413 : 400, {
      error: error.message === "REQUEST_TOO_LARGE"
        ? "The export request is too large."
        : "Could not read the export request."
    });
    return;
  }

  let payload;

  try {
    payload = JSON.parse(raw);
  } catch {
    send(res, 400, { error: "Invalid JSON body." });
    return;
  }

  if (
    !payload ||
    typeof payload !== "object" ||
    Array.isArray(payload)
  ) {
    send(res, 400, {
      error: "The export request must contain a valid JSON object."
    });
    return;
  }

  const { title, markdown } = buildExportContent(payload);

  if (!markdown.trim()) {
    send(res, 400, {
      error: "There is no content to export."
    });
    return;
  }

  if (markdown.length > MAX_PDF_TEXT) {
    send(res, 413, {
      error: "The content is too long. Please shorten it."
    });
    return;
  }

  try {
    if (format === "txt") {
      sendFile(
        res,
        createStudyTxt(title, markdown),
        safeFilename(title, "txt"),
        "text/plain; charset=utf-8"
      );
      return;
    }

    const pdfBuffer = await createStudyPdf(title, markdown);

    sendFile(
      res,
      pdfBuffer,
      safeFilename(title, "pdf"),
      "application/pdf"
    );
  } catch (error) {
    console.error(`${format.toUpperCase()} generation failed:`, error.message);

    send(res, 500, {
      error: friendlyMessage(
        format === "txt"
          ? "TXT_GENERATION_FAILED"
          : "PDF_GENERATION_FAILED"
      )
    });
  }
}

/* =====================================================
   CHAT API
===================================================== */

async function handleChat(req, res) {
  const limit = checkRateLimit(`chat:${getClientIP(req)}`);

  if (!limit.allowed) {
    send(
      res,
      429,
      {
        error: "Too many requests. Please wait a moment and try again."
      },
      {
        "Retry-After": String(limit.retryAfter)
      }
    );
    return;
  }

  let raw;

  try {
    raw = await readBody(req);
  } catch (error) {
    send(res, error.message === "REQUEST_TOO_LARGE" ? 413 : 400, {
      error: error.message === "REQUEST_TOO_LARGE"
        ? "The request is too large."
        : "Could not read the request."
    });
    return;
  }

  let payload;

  try {
    payload = JSON.parse(raw);
  } catch {
    send(res, 400, { error: "Invalid JSON body." });
    return;
  }

  if (
    !payload ||
    typeof payload !== "object" ||
    Array.isArray(payload)
  ) {
    send(res, 400, {
      error: "The request must contain a valid JSON object."
    });
    return;
  }

  const rawMessages = Array.isArray(payload.messages)
    ? payload.messages
    : [];

  const history = rawMessages
    .filter(message =>
      message &&
      ["user", "assistant"].includes(message.role) &&
      typeof message.content === "string"
    )
    .slice(-40)
    .map(message => ({
      role: message.role,
      content: String(message.content).slice(0, 30000)
    }));

  if (!history.length) {
    send(res, 400, {
      error: "No valid messages were provided."
    });
    return;
  }

  let attachmentText = "";
  let image = null;

  try {
    const extracted = await extractAttachment(payload.attachment);

    attachmentText = extracted.text;
    image = extracted.image;
  } catch (error) {
    if (error.message === "FILE_TOO_LARGE") {
      send(res, 413, {
        error: "Attached files must be 5 MB or smaller."
      });
      return;
    }

    if (error.message === "INVALID_ATTACHMENT") {
      send(res, 400, {
        error: "The attachment could not be read or is unsupported."
      });
      return;
    }

    console.error("Attachment extraction failed:", error.message);
  }

  const messages = makeMessages(
    history,
    attachmentText,
    image
  );

  try {
    const result = await generateAnswer({
      messages,
      isContinue: payload.continue === true,
      deadline: Date.now() + GEN_TIME_BUDGET_MS
    });

    send(res, 200, {
      text: result.text,
      complete: !result.incomplete,
      note: result.incomplete
        ? "The answer reached the length limit."
        : ""
    });
  } catch (error) {
    console.error("Generation failed:", error.message);

    send(res, 502, {
      error: friendlyMessage(error.message)
    });
  }
}

/* =====================================================
   STATIC FILES
===================================================== */

const STATIC_ROUTES = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/index.html", ["index.html", "text/html; charset=utf-8"]],
  ["/privacy.html", ["privacy.html", "text/html; charset=utf-8"]],
  ["/logo.png", ["logo.png", "image/png"]]
]);

function serveStatic(res, pathname) {
  const entry = STATIC_ROUTES.get(pathname);

  if (!entry) return false;

  const [file, type] = entry;

  fs.readFile(
    path.join(__dirname, file),
    (error, data) => {
      if (error) {
        if (res.headersSent || res.destroyed) return;

        res.writeHead(404, {
          "Content-Type": "text/plain; charset=utf-8",
          ...corsHeaders(res.requestOrigin)
        });

        res.end("Not found");
        return;
      }

      if (res.headersSent || res.destroyed) return;

      res.writeHead(200, {
        "Content-Type": type,
        "Cache-Control": file.endsWith(".html")
          ? "no-cache"
          : "public, max-age=86400",
        ...corsHeaders(res.requestOrigin)
      });

      res.end(data);
    }
  );

  return true;
}

/* =====================================================
   HTTP SERVER
===================================================== */

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin;

  req.requestOrigin = origin;
  res.requestOrigin = origin;

  if (origin && !ALLOWED_ORIGINS.has(origin)) {
    send(res, 403, {
      error: "This origin is not allowed."
    });
    return;
  }

  if (req.method === "OPTIONS") {
    res.writeHead(204, corsHeaders(origin));
    res.end();
    return;
  }

  let pathname = "/";

  try {
    pathname = new URL(
      req.url,
      "http://localhost"
    ).pathname;
  } catch {
    send(res, 400, {
      error: "Invalid request URL."
    });
    return;
  }

  if (
    req.method === "GET" &&
    pathname === "/health"
  ) {
    send(res, 200, {
      ok: true,
      uptime: Math.round(process.uptime()),
      providers: {
        groq: Boolean(GROQ_API_KEY),
        openrouter: Boolean(OPENROUTER_API_KEY)
      },
      exports: ["pdf", "txt"]
    });
    return;
  }

  if (
    req.method === "POST" &&
    pathname === "/api/chat"
  ) {
    try {
      await handleChat(req, res);
    } catch (error) {
      console.error("Unexpected chat error:", error);

      send(res, 500, {
        error: "An unexpected server error occurred."
      });
    }
    return;
  }

  if (
    req.method === "POST" &&
    (pathname === "/api/pdf" || pathname === "/api/txt")
  ) {
    const format = pathname === "/api/txt" ? "txt" : "pdf";

    try {
      await handleExport(req, res, format);
    } catch (error) {
      console.error("Unexpected export error:", error);

      send(res, 500, {
        error: friendlyMessage(
          format === "txt"
            ? "TXT_GENERATION_FAILED"
            : "PDF_GENERATION_FAILED"
        )
      });
    }
    return;
  }

  if (
    req.method === "GET" &&
    serveStatic(res, pathname)
  ) {
    return;
  }

  send(res, 404, {
    error: "Not found."
  });
});

/* =====================================================
   SERVER START
===================================================== */

server.listen(PORT, () => {
  console.log(`RashAI server listening on port ${PORT}`);

  console.log("AI provider priority:");
  console.log(
    `1. Groq: ${GROQ_API_KEY ? "Configured" : "Not configured"}`
  );
  console.log(
    `2. OpenRouter fallback: ${OPENROUTER_API_KEY ? "Configured" : "Not configured"}`
  );

  console.log("Export: PDF and TXT enabled (notes, chat and code modes for PDF)");
});
