import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const OPENROUTER_MODELS = ["openai/gpt-4o-mini", "openrouter/free"];
const GEMINI_MODEL = "gemini-2.5-flash";

function loadEnvMap() {
  const result = {};
  const files = [
    path.join(PROJECT_ROOT, ".env.local"),
    path.join(PROJECT_ROOT, ".evn.local"),
    path.join(PROJECT_ROOT, "functions", ".env"),
  ];
  for (const file of files) {
    if (!fs.existsSync(file)) continue;
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#") || !line.includes("=")) continue;
      const idx = line.indexOf("=");
      const key = line.slice(0, idx).trim().toLowerCase();
      const val = line
        .slice(idx + 1)
        .trim()
        .replace(/^["']|["']$/g, "");
      if (val && !(key in result)) {
        result[key] = val;
      }
    }
  }
  return result;
}

function getKeys() {
  const env = loadEnvMap();
  const openRouterKey =
    process.env.OPENROUTER_API_KEY ||
    env["openrouter_api_key"] ||
    env["llm key for communication"] ||
    env["communication"] ||
    "";
  const interviewKey =
    process.env.INTERVIEW_API_KEY ||
    env["interview_api_key"] ||
    env["interview question"] ||
    openRouterKey;
  const amplitudeKey =
    process.env.AMPLITUDE_API_KEY ||
    env["amplitude_api_key"] ||
    env["amplitude"] ||
    "";
  const geminiKey =
    process.env.GEMINI_API_KEY || env["gemini_api_key"] || "";
  return {
    openRouterKey: openRouterKey.trim(),
    interviewKey: interviewKey.trim(),
    amplitudeKey: amplitudeKey.trim(),
    geminiKey: geminiKey.trim(),
  };
}

async function callOpenRouter(messages, maxTokens = 500, temperature = 0.7, apiKey) {
  if (!apiKey) {
    throw new Error("OpenRouter API key is not configured.");
  }
  let lastStatus = 0;
  for (const model of OPENROUTER_MODELS) {
    const response = await fetch(OPENROUTER_URL, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "HTTP-Referer": "https://interview-coach-fac05.web.app",
        "X-Title": "Smart Solve AI — Interview Coach Guide",
      },
      body: JSON.stringify({
        model,
        messages,
        max_tokens: maxTokens,
        temperature,
      }),
      signal: AbortSignal.timeout(45000),
    });
    lastStatus = response.status;
    if (response.ok) {
      const payload = await response.json();
      const content = payload?.choices?.[0]?.message?.content;
      const reply = typeof content === "string" ? content.trim() : "";
      if (reply) return reply;
    }
    if (![402, 404, 429].includes(response.status)) {
      throw new Error(`OpenRouter returned HTTP ${response.status}`);
    }
  }
  throw new Error(`OpenRouter exhausted models (last status ${lastStatus})`);
}

async function callGemini(systemInstruction, prompt, apiKey, maxOutputTokens = 4500, temperature = 0.7) {
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is not configured.");
  }
  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemInstruction }] },
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: {
          responseMimeType: "application/json",
          maxOutputTokens,
          temperature,
        },
      }),
      signal: AbortSignal.timeout(60000),
    }
  );
  if (!response.ok) {
    throw new Error(`Gemini returned HTTP ${response.status}`);
  }
  const payload = await response.json();
  const text = payload?.candidates?.[0]?.content?.parts
    ?.map((p) => (typeof p?.text === "string" ? p.text : ""))
    .join("")
    .trim();
  if (!text) throw new Error("Gemini returned an empty response.");
  return text;
}

function extractJsonArray(rawText) {
  const cleaned = rawText
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const start = cleaned.indexOf("[");
  const end = cleaned.lastIndexOf("]");
  if (start === -1 || end <= start) {
    throw new Error("Response did not contain a JSON array.");
  }
  return JSON.parse(cleaned.slice(start, end + 1));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > 1024 * 1024) {
        reject(new Error("Request body too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const text = Buffer.concat(chunks).toString("utf8").trim();
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, data) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(data));
}

export async function handleApiRequest(req, res) {
  const url = (req.url || "").split("?")[0];
  if (!url.startsWith("/api/")) return false;

  if (req.method === "GET" && url === "/api/health") {
    const keys = getKeys();
    sendJson(res, 200, {
      ok: true,
      hasOpenRouter: Boolean(keys.openRouterKey),
      hasInterviewKey: Boolean(keys.interviewKey),
      hasGemini: Boolean(keys.geminiKey),
    });
    return true;
  }

  if (req.method !== "POST") {
    sendJson(res, 405, { error: "Method not allowed" });
    return true;
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    sendJson(res, 400, { error: err.message });
    return true;
  }

  const keys = getKeys();

  try {
    if (url === "/api/communication-coach") {
      const messages = Array.isArray(body.messages) ? body.messages.slice(-12) : [];
      const safe = messages
        .filter((m) => m && ["user", "assistant"].includes(m.role) && typeof m.content === "string" && m.content.trim())
        .map((m) => ({ role: m.role, content: m.content.trim().slice(0, 1200) }));
      if (!safe.length || safe[safe.length - 1].role !== "user") {
        sendJson(res, 400, { error: "Provide at least one learner message." });
        return true;
      }
      const systemPrompt = [
        "You are a kind communication and interview practice coach for a student.",
        "The coach opens with a greeting and asks how the learner's day is going. Acknowledge their reply and start with a natural follow-up about their day. Let the conversation move gradually into interview practice.",
        "Ask one clear, useful follow-up question after each answer so the learner can keep practicing.",
        "If you notice a grammar or wording mistake, gently explain one useful correction and show a more natural version.",
        "Keep feedback encouraging, specific, and brief. Do not shame the learner or overcorrect casual speech.",
        "Comment on answer structure or clarity when helpful, and give a short example of how to improve it.",
        "Never ask for passwords, home addresses, phone numbers, or other private information.",
        "Do not claim the learner made an error when the sentence is already clear and correct.",
      ].join(" ");
      const reply = await callOpenRouter(
        [{ role: "system", content: systemPrompt }, ...safe],
        280,
        0.7,
        keys.openRouterKey || keys.interviewKey
      );
      sendJson(res, 200, { reply });
      return true;
    }

    if (url === "/api/analyze-communication") {
      const messages = Array.isArray(body.messages) ? body.messages.slice(-12) : [];
      const transcript = messages
        .filter((m) => m && ["user", "assistant"].includes(m.role) && typeof m.content === "string" && m.content.trim())
        .map((m) => `${m.role === "user" ? "Student" : "Coach"}: ${m.content.trim().slice(0, 1200)}`)
        .join("\n");
      if (!transcript) {
        sendJson(res, 400, { error: "No conversation messages to analyze." });
        return true;
      }
      const report = await callOpenRouter(
        [
          {
            role: "system",
            content: [
              "You are an encouraging student communication and personal-development coach.",
              "Analyze the student's responses and return a concise report:",
              "Start with 'Score: X/10', then 'Strengths:' (2 bullets), 'Grammar & Clarity:' (2 specific tips),",
              "and 'Personal Development Tip:' (1 practical habit to practice next).",
            ].join(" "),
          },
          { role: "user", content: transcript },
        ],
        420,
        0.5,
        keys.openRouterKey || keys.interviewKey
      );
      sendJson(res, 200, { report });
      return true;
    }

    if (url === "/api/mock-interview") {
      const studentName = String(body.studentName || "student").trim().slice(0, 80) || "student";
      const branch = String(body.branch || "Computer Science").trim().slice(0, 80) || "Computer Science";
      const studyYear = String(body.studyYear || "Final year").trim().slice(0, 40) || "Final year";
      const careerGoal = String(body.careerGoal || "Software Engineer").trim().slice(0, 100) || "Software Engineer";
      const focusTheme = String(body.focusTheme || "self-awareness, resilience, and communication").slice(0, 100);
      const variationSeed = String(body.variationSeed || Date.now()).slice(0, 24);

      const prompt = [
        `Generate 10 fresh mock interview questions focused on student personal development as a JSON array of strings for ${studentName},`,
        `studying ${branch} (${studyYear}), aiming for ${careerGoal}. Variation #${variationSeed}; emphasize ${focusTheme}.`,
        "Include 1 personal-journey opener, 3 self-awareness & personal growth questions, 3 teamwork/leadership/time-management scenarios,",
        "2 curveball resilience/adaptability situations, and 1 forward-looking reflection prompt.",
        "Return ONLY a valid JSON array of 10 strings.",
      ].join(" ");

      const raw = await callOpenRouter(
        [
          { role: "system", content: "You are an experienced student personal-development mentor and interviewer. Always create fresh, original questions. Return strictly JSON." },
          { role: "user", content: prompt },
        ],
        950,
        0.85,
        keys.interviewKey
      );

      const questions = extractJsonArray(raw)
        .filter((q) => typeof q === "string" && q.trim().length > 10)
        .map((q) => q.trim())
        .slice(0, 10);
      if (questions.length < 5) {
        throw new Error("Could not generate enough interview questions.");
      }
      sendJson(res, 200, { questions });
      return true;
    }

    if (url === "/api/evaluate-interview") {
      const qaPairs = Array.isArray(body.qaPairs) ? body.qaPairs.slice(0, 10) : [];
      const careerGoal = String(body.careerGoal || "entry-level role").trim().slice(0, 100) || "entry-level role";
      if (!qaPairs.length) {
        sendJson(res, 400, { error: "Provide interview questions and answers to review." });
        return true;
      }
      const summaryInput = qaPairs
        .map((item, i) => `Q${i + 1}: ${String(item?.question || "").slice(0, 240)}\nA${i + 1}: ${String(item?.answer || "(No answer)").slice(0, 400)}`)
        .join("\n\n");

      const feedback = await callOpenRouter(
        [
          {
            role: "system",
            content: [
              "You are a supportive interview coach helping a student prepare and express ideas clearly.",
              "Give a concise report starting with 'Score: X/10', then 'Strengths:' (2 points),",
              "'Personal Development Areas:' (2 specific improvements), then 'Sample Answers:' with one polished, natural model answer for EACH interview question, labeled Q1, Q2, and so on,",
              "and finish with 'Next Step:' (1 practical action). Tailor each sample to the student's answer and target role, preserve truthful details, and never invent personal experiences.",
              "For behavioral questions, use a clear situation, action, and result structure. Keep each sample concise and easy to say aloud.",
            ].join(" "),
          },
          {
            role: "user",
            content: `Target role: ${careerGoal}\n\n${summaryInput}`,
          },
        ],
        1500,
        0.5,
        keys.interviewKey
      );
      sendJson(res, 200, { feedback });
      return true;
    }

    if (url === "/api/technical-quiz") {
      const languages = Array.isArray(body.languages) ? body.languages.map((l) => String(l).slice(0, 30)).slice(0, 4) : [];
      const difficulty = ["BEGINNER", "MEDIUM", "ADVANCED"].includes(body.difficulty) ? body.difficulty : "MEDIUM";
      const focusRequirement = typeof body.focusRequirement === "string" ? body.focusRequirement.trim().slice(0, 240) : "";
      const recentPrompts = Array.isArray(body.recentPrompts) ? body.recentPrompts.slice(-15).map((p) => String(p).slice(0, 120)) : [];
      const count = Math.min(Math.max(Number(body.count) || 5, 4), 10);
      const difficultyGuidance = {
        BEGINNER: "Use basic syntax, fundamental concepts, and short single-step examples.",
        MEDIUM: "Use code tracing, standard data structures, and applied language concepts.",
        ADVANCED: "Use language-specific edge cases, nuanced runtime behavior, and multi-step reasoning.",
      }[difficulty];

      const prompt = [
        `Generate ${count} fresh, concise multiple-choice questions for ${languages.join(", ") || "Python, C, C++, Java"}.`,
        `Return ONLY a valid JSON array of ${count} objects: {"prompt": string, "options": [4 distinct strings], "correctIndex": 0|1|2|3, "explanation": "1 brief sentence", "topic": string}.`,
        `Seed ${Date.now()}. Difficulty: ${difficulty}. ${difficultyGuidance}`,
        ...(focusRequirement ? [`User requirement: ${focusRequirement}.`] : []),
        `Balance across ${languages.join(", ")} and set 'topic' to the language name.`,
        ...(recentPrompts.length ? [`Avoid repeating: ${JSON.stringify(recentPrompts)}`] : []),
      ].join(" ");

      const raw = await callOpenRouter(
        [
          { role: "system", content: "You generate accurate placement-prep MCQs. Return strictly valid JSON array with no markdown. Ensure exactly one option is correct and correctIndex (0-3) matches it." },
          { role: "user", content: prompt },
        ],
        1600,
        0.8,
        keys.interviewKey
      );
      const parsed = extractJsonArray(raw)
        .filter((q) => {
          if (!q || typeof q.prompt !== "string" || !q.prompt.trim() || !Array.isArray(q.options)) return false;
          const opts = q.options.map((o) => (typeof o === "string" ? o.trim() : ""));
          return (
            opts.length === 4 &&
            opts.every(Boolean) &&
            new Set(opts).size === 4 &&
            Number.isInteger(q.correctIndex) &&
            q.correctIndex >= 0 &&
            q.correctIndex < 4 &&
            typeof q.explanation === "string" &&
            q.explanation.trim().length > 0
          );
        })
        .map((q) => ({
          prompt: q.prompt.trim(),
          options: q.options.map((o) => o.trim()),
          correctIndex: q.correctIndex,
          explanation: q.explanation.trim(),
          topic: typeof q.topic === "string" ? q.topic.trim() : languages[0] || "",
        }))
        .slice(0, count);

      if (parsed.length < Math.min(count, 4)) {
        throw new Error("Too few valid questions returned.");
      }
      sendJson(res, 200, { questions: parsed });
      return true;
    }

    if (url === "/api/aptitude-quiz") {
      const variationSeed = String(body.variationSeed || Date.now()).slice(0, 24);
      const prompt = [
        `Create 15 fresh multiple-choice aptitude questions (set #${variationSeed}):`,
        "2 percentages/profit-loss, 2 ratios/mixtures, 2 time-work/pipes, 2 speed-distance-trains,",
        "2 probability/permutations, 2 number/letter series, 2 logical reasoning/direction-sense, and 1 clock/calendar puzzle.",
        'Return ONLY a JSON array of 15 objects: {"prompt": string, "options": [4 distinct strings], "correctIndex": 0|1|2|3, "explanation": string, "topic": string}.',
        "Ensure math calculations are 100% verified and exactly one option is correct.",
      ].join(" ");

      const raw = keys.geminiKey
        ? await callGemini(
            "You generate accurate placement-prep aptitude MCQs. Return strictly valid JSON.",
            prompt,
            keys.geminiKey,
            4500,
            0.7
          )
        : await callOpenRouter(
            [
              { role: "system", content: "You generate accurate placement-prep aptitude MCQs. Return strictly valid JSON array." },
              { role: "user", content: prompt },
            ],
            2600,
            0.7,
            keys.interviewKey
          );

      const parsed = extractJsonArray(raw)
        .filter((q) => {
          if (!q || typeof q.prompt !== "string" || !q.prompt.trim() || !Array.isArray(q.options)) return false;
          const opts = q.options.map((o) => (typeof o === "string" ? o.trim() : ""));
          return (
            opts.length === 4 &&
            opts.every(Boolean) &&
            new Set(opts).size === 4 &&
            Number.isInteger(q.correctIndex) &&
            q.correctIndex >= 0 &&
            q.correctIndex < 4 &&
            typeof q.explanation === "string" &&
            q.explanation.trim().length > 0
          );
        })
        .map((q) => ({
          prompt: q.prompt.trim(),
          options: q.options.map((o) => o.trim()),
          correctIndex: q.correctIndex,
          explanation: q.explanation.trim(),
          topic: typeof q.topic === "string" ? q.topic.trim() : "Aptitude",
        }))
        .slice(0, 15);

      if (parsed.length < 5) {
        throw new Error("Could not generate enough verified aptitude questions.");
      }
      sendJson(res, 200, { questions: parsed });
      return true;
    }

    if (url === "/api/track") {
      if (keys.amplitudeKey) {
        const event = {
          user_id: String(body.userId || "guest-student"),
          event_type: String(body.eventType || "web_event"),
          time: Date.now(),
          event_properties: body.properties && typeof body.properties === "object" ? body.properties : {},
        };
        fetch("https://api2.amplitude.com/2/httpapi", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ api_key: keys.amplitudeKey, events: [event] }),
        }).catch(() => {});
      }
      sendJson(res, 200, { ok: true });
      return true;
    }

    sendJson(res, 404, { error: "Unknown API endpoint" });
    return true;
  } catch (err) {
    sendJson(res, 502, { error: err?.message || "Upstream AI request failed" });
    return true;
  }
}
