// AI proxy for the supervision simulator. No key ever reaches the browser.
// Provider 1 (default): Netlify AI Gateway -> Claude. Netlify injects the
//   credentials at runtime, so there is no key to manage.
// Provider 2 (optional): NVIDIA's free API, used only if NVIDIA_API_KEY is set.
import Anthropic from "@anthropic-ai/sdk";

const SYSTEM =
  "אתה חלק מסימולטור הדרכה לפסיכולוגים חינוכיים בישראל. ענה רק במסגרת המשימה שבהודעות: " +
  "משחק תפקיד של מתמחה, או משוב על תשובה של מדריך. אם מבקשים ממך משהו שאינו קשור לכך, " +
  "סרב בנימוס במשפט אחד. כתוב בעברית תקנית וטבעית.";
const MAX_CHARS = 16000;
const MAX_MESSAGES = 40;
const CLAUDE_MODEL = () => Netlify.env.get("CLAUDE_MODEL") || "claude-haiku-5-5";
const NVIDIA_MODEL = () => Netlify.env.get("NVIDIA_MODEL") || "meta/llama-3.3-70b-instruct";

const fail = (code, status) => Response.json({ code }, { status });
const provider = () =>
  Netlify.env.get("NVIDIA_API_KEY") ? "nvidia" : process.env.ANTHROPIC_BASE_URL || process.env.ANTHROPIC_API_KEY ? "claude" : null;

// Both providers stream back in one SSE shape: data: {"choices":[{"delta":{"content":"..."}}]}
const sseLine = (text) => `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`;

async function viaClaude(mode, messages) {
  const client = new Anthropic();
  // Haiku 5.5 thinks by default and thinking counts toward max_tokens: the role-play turns it off (short, fast replies);
  // the feedback keeps light thinking with room to finish the whole JSON.
  const params = mode === "chat"
    ? { model: CLAUDE_MODEL(), system: SYSTEM, messages, max_tokens: 1000, thinking: { type: "disabled" } }
    : { model: CLAUDE_MODEL(), system: SYSTEM, messages, max_tokens: 8000, output_config: { effort: "low" } };
  if (mode === "json") {
    const r = await client.messages.create(params);
    const text = r.content.filter((b) => b.type === "text").map((b) => b.text).join("");
    if (!text) console.log("empty json answer", r.stop_reason, JSON.stringify(r.usage), r.content.map((b) => b.type).join(","));
    return Response.json({ text, stop: r.stop_reason });
  }
  const stream = client.messages.stream(params);
  const enc = new TextEncoder();
  const body = new ReadableStream({
    async start(ctrl) {
      try {
        for await (const ev of stream) {
          if (ev.type === "content_block_delta" && ev.delta && ev.delta.type === "text_delta") ctrl.enqueue(enc.encode(sseLine(ev.delta.text)));
        }
        ctrl.enqueue(enc.encode("data: [DONE]\n\n"));
      } catch (e) {
        console.log("claude stream failed", String(e));
      }
      ctrl.close();
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
}

async function viaNvidia(mode, messages) {
  const upstream = await fetch("https://integrate.api.nvidia.com/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${Netlify.env.get("NVIDIA_API_KEY")}`, accept: mode === "chat" ? "text/event-stream" : "application/json" },
    body: JSON.stringify({ model: NVIDIA_MODEL(), messages: [{ role: "system", content: SYSTEM }, ...messages], max_tokens: mode === "chat" ? 400 : 2000, temperature: mode === "chat" ? 0.7 : 0.4, stream: mode === "chat" }),
  });
  if (!upstream.ok) {
    console.log("nvidia status", upstream.status, (await upstream.text()).slice(0, 300));
    return upstream.status === 429 ? fail("rate_limited", 429) : fail("upstream", 502);
  }
  if (mode === "chat") return new Response(upstream.body, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
  const j = await upstream.json();
  return Response.json({ text: (j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || "" });
}

export default async (req) => {
  const p = provider();
  if (req.method === "GET") {
    const u = new URL(req.url);
    if (u.searchParams.has("diag")) {
      // names and URLs only, never key values
      const has = (k) => !!process.env[k];
      return Response.json({
        ANTHROPIC_API_KEY: has("ANTHROPIC_API_KEY"), ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL || null,
        NETLIFY_AI_GATEWAY_KEY: has("NETLIFY_AI_GATEWAY_KEY"), NETLIFY_AI_GATEWAY_URL: process.env.NETLIFY_AI_GATEWAY_URL || null,
        keyLen: (process.env.ANTHROPIC_API_KEY || "").length,
      });
    }
    return Response.json({ ready: !!p, provider: p });
  }
  if (req.method !== "POST") return fail("method_not_allowed", 405);
  if (!p) return fail("not_configured", 503);

  let body;
  try { body = await req.json(); } catch { return fail("bad_request", 400); }
  const mode = body && body.mode === "chat" ? "chat" : "json";
  const input = Array.isArray(body && body.messages) ? body.messages : [];
  if (!input.length || input.length > MAX_MESSAGES) return fail("bad_request", 400);
  let total = 0;
  const messages = [];
  for (const m of input) {
    if (!m || (m.role !== "user" && m.role !== "assistant") || typeof m.content !== "string" || !m.content.trim()) return fail("bad_request", 400);
    total += m.content.length;
    messages.push({ role: m.role, content: m.content });
  }
  if (total > MAX_CHARS) return fail("too_long", 413);
  if (messages[messages.length - 1].role !== "user") return fail("bad_request", 400);

  try {
    return p === "nvidia" ? await viaNvidia(mode, messages) : await viaClaude(mode, messages);
  } catch (e) {
    console.log("ai call failed", String(e));
    const status = e && e.status;
    if (status === 429) return fail("rate_limited", 429);
    console.error("ai upstream error:", (e && e.message) || e);
    return Response.json({ code: "upstream" }, { status: 502 });
  }
};

export const config = {
  path: "/api/ai",
  rateLimit: { windowLimit: 20, windowSize: 60, aggregateBy: ["ip", "domain"] },
};
