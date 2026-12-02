// Proxy to NVIDIA's free model API. The key lives only in the Netlify
// environment variable NVIDIA_API_KEY and never reaches the browser.
const UPSTREAM = "https://integrate.api.nvidia.com/v1/chat/completions";
const SYSTEM =
  "אתה חלק מסימולטור הדרכה לפסיכולוגים חינוכיים בישראל. ענה רק במסגרת המשימה שבהודעות: " +
  "משחק תפקיד של מתמחה, או משוב על תשובה של מדריך. אם מבקשים ממך משהו שאינו קשור לכך, " +
  "סרב בנימוס במשפט אחד. כתוב בעברית תקנית וטבעית.";
const MAX_CHARS = 16000;
const MAX_MESSAGES = 40;

const fail = (code, status) => Response.json({ code }, { status });

export default async (req) => {
  const key = Netlify.env.get("NVIDIA_API_KEY");
  if (req.method === "GET") return Response.json({ ready: !!key });
  if (req.method !== "POST") return fail("method_not_allowed", 405);
  if (!key) return fail("not_configured", 503);

  let body;
  try { body = await req.json(); } catch { return fail("bad_request", 400); }
  const mode = body && body.mode === "chat" ? "chat" : "json";
  const input = Array.isArray(body && body.messages) ? body.messages : [];
  if (!input.length || input.length > MAX_MESSAGES) return fail("bad_request", 400);

  let total = 0;
  const messages = [];
  for (const m of input) {
    if (!m || (m.role !== "user" && m.role !== "assistant") || typeof m.content !== "string") return fail("bad_request", 400);
    total += m.content.length;
    messages.push({ role: m.role, content: m.content });
  }
  if (total > MAX_CHARS) return fail("too_long", 413);

  let upstream;
  try {
    upstream = await fetch(UPSTREAM, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${key}`,
        accept: mode === "chat" ? "text/event-stream" : "application/json",
      },
      body: JSON.stringify({
        model: Netlify.env.get("NVIDIA_MODEL") || "meta/llama-3.3-70b-instruct",
        messages: [{ role: "system", content: SYSTEM }, ...messages],
        max_tokens: mode === "chat" ? 400 : 900,
        temperature: mode === "chat" ? 0.7 : 0.4,
        stream: mode === "chat",
      }),
    });
  } catch (e) {
    console.log("upstream fetch failed", String(e));
    return fail("upstream", 502);
  }

  if (!upstream.ok) {
    console.log("upstream status", upstream.status, (await upstream.text()).slice(0, 300));
    return upstream.status === 429 ? fail("rate_limited", 429) : fail("upstream", 502);
  }

  if (mode === "chat") {
    return new Response(upstream.body, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
  }
  const j = await upstream.json();
  const text = (j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || "";
  return Response.json({ text });
};

export const config = {
  path: "/api/ai",
  rateLimit: { windowLimit: 20, windowSize: 60, aggregateBy: ["ip", "domain"] },
};
