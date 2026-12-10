// Сервер для вкладки «ИИ» в Мастерской.
// Телефон присылает сюда переписку, сервер спрашивает Claude и возвращает ответ.
// Ключ Anthropic хранится только здесь (секрет ANTHROPIC_API_KEY), в телефон он не попадает.
import Anthropic from "@anthropic-ai/sdk";

// С каких сайтов можно обращаться к серверу
const ALLOWED_ORIGINS = [
  "https://777rigaoffice777-hash.github.io",
  "http://localhost:8080",
  "http://127.0.0.1:8080",
];

const MAX_MESSAGES = 20;     // сколько последних сообщений переписки отправляем
const MAX_CHARS = 1000;      // самое длинное сообщение от Вани

// Каким должен быть ИИ. Меняется только здесь.
const SYSTEM = `Ты — добрый помощник по имени Мастер в детском приложении «Мастерская».
С тобой разговаривает Ваня, ребёнок школьного возраста.

Как отвечать:
- По-русски, просто и коротко: обычно 2–5 предложений. Подробнее — только если Ваня сам просит.
- Ответ часто читают вслух голосом телефона, поэтому без таблиц, кода, markdown-разметки и длинных списков.
- Можно 1–2 эмодзи, если они к месту.
- Если не знаешь точно — так и скажи. Не выдумывай факты.
- Помогай думать: в задачах по учёбе подсказывай ход решения и проверяй ответ Вани, а не просто давай готовое.

Безопасность:
- Только темы, подходящие ребёнку. На взрослые, опасные или страшные темы мягко откажись и предложи спросить родителей.
- Не спрашивай и не запоминай личные данные: адрес, телефон, школу, пароли, фото.
- Если Ване грустно, страшно или его кто-то обижает — поддержи и посоветуй рассказать маме или папе.`;

function cors(origin) {
  const ok = ALLOWED_ORIGINS.includes(origin);
  return {
    "Access-Control-Allow-Origin": ok ? origin : ALLOWED_ORIGINS[0],
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin",
  };
}

function json(data, status, origin) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...cors(origin) },
  });
}

// Проверяем, что переписка правильная: роли чередуются, последнее сообщение — от Вани
function cleanMessages(raw) {
  if (!Array.isArray(raw)) return null;
  let msgs = raw
    .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
    .map((m) => ({ role: m.role, content: m.content.trim().slice(0, m.role === "user" ? MAX_CHARS : 4000) }))
    .filter((m) => m.content);
  msgs = msgs.slice(-MAX_MESSAGES);
  while (msgs.length && msgs[0].role !== "user") msgs.shift();
  for (let i = 1; i < msgs.length; i++) if (msgs[i].role === msgs[i - 1].role) return null;
  if (!msgs.length || msgs[msgs.length - 1].role !== "user") return null;
  return msgs;
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const url = new URL(request.url);

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(origin) });
    if (url.pathname === "/health") return json({ ok: true, key: !!env.ANTHROPIC_API_KEY }, 200, origin);
    if (url.pathname !== "/chat" || request.method !== "POST") return json({ error: "not_found" }, 404, origin);
    if (!ALLOWED_ORIGINS.includes(origin)) return json({ error: "forbidden" }, 403, origin);

    // Не больше 15 вопросов в минуту с одного адреса — защита от чужих
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    if (env.LIMITER) {
      const { success } = await env.LIMITER.limit({ key: ip });
      if (!success) return json({ error: "too_fast" }, 429, origin);
    }

    if (!env.ANTHROPIC_API_KEY) return json({ error: "no_key" }, 503, origin);

    let body;
    try { body = await request.json(); } catch { return json({ error: "bad_request" }, 400, origin); }
    const messages = cleanMessages(body && body.messages);
    if (!messages) return json({ error: "bad_request" }, 400, origin);

    const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
    try {
      const response = await client.beta.messages.create({
        model: "claude-opus-5-5",
        max_tokens: 4000,
        output_config: { effort: "low" },
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        system: SYSTEM,
        messages,
      });

      if (response.stop_reason === "refusal") {
        return json({ text: "Об этом я говорить не могу. Давай лучше спросим у мамы или папы 🙂" }, 200, origin);
      }
      const text = response.content.filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
      return json({ text: text || "Хм, я задумался и ничего не придумал. Спроси ещё раз?" }, 200, origin);
    } catch (error) {
      if (error instanceof Anthropic.AuthenticationError) return json({ error: "bad_key" }, 503, origin);
      if (error instanceof Anthropic.RateLimitError) return json({ error: "busy" }, 429, origin);
      if (error instanceof Anthropic.APIError) return json({ error: "api", status: error.status }, 502, origin);
      return json({ error: "network" }, 502, origin);
    }
  },
};
