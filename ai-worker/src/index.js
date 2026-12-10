// Сервер для вкладки «ИИ» в Мастерской.
// Телефон присылает сюда переписку, сервер спрашивает Claude и возвращает ответ.
// Ключ Anthropic хранится только здесь (секрет ANTHROPIC_API_KEY), в телефон он не попадает.
import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";

// С каких сайтов можно обращаться к серверу
const ALLOWED_ORIGINS = [
  "https://777rigaoffice777-hash.github.io",
  "http://localhost:8080",
  "http://127.0.0.1:8080",
];

const MAX_MESSAGES = 20;     // сколько последних сообщений переписки отправляем
const MAX_CHARS = 1000;      // самое длинное сообщение от Вани

// ----- Видео (Google Gemini Omni) -----
const VIDEO_MODEL = "gemini-omni-1.2-flash";
const VIDEO_FORMAT = { type: "video", duration: "8s", aspect_ratio: "9:16", resolution: "720p" };
// Панорама 360°: широкий кадр, который приложение натягивает на шар
const VIDEO_FORMAT_360 = { type: "video", duration: "8s", aspect_ratio: "16:9", resolution: "720p" };
// 720p ≈ $0.07 за секунду → 8 секунд ≈ $0.56 (≈ €0.51). Дешевле: resolution "360p" ≈ €0.17 за ролик.

const VideoPlan = z.object({
  ok: z.boolean(),
  title: z.string(),
  prompt: z.string(),
  reason: z.string(),
});
const VIDEO_SYSTEM = `Ваня, ребёнок школьного возраста, описывает идею короткого видео (8 секунд, вертикальное).
Реши, подходит ли идея для ребёнка, и подготовь описание для генератора видео.

Если подходит: ok = true;
- title — короткое название по-русски (2–5 слов);
- prompt — подробное описание сцены на английском: что в кадре, действие, движение камеры, свет, стиль.
  Стиль по умолчанию — яркий, добрый, мультяшный 3D, если Ваня не просит другой.
  Без реальных людей и знаменитостей, без логотипов и брендов, без насилия, крови и страшного.
  Если Ваня просит себя или знакомых — замени на мультяшного персонажа.
- reason — пустая строка.

Если в запросе сказано «ПАНОРАМА 360°» — prompt должен описывать панорамное 360-градусное видео: начни со слов
"Seamless 360-degree equirectangular panoramic video, stationary camera at the center of the scene," опиши всё окружение
вокруг камеры (впереди, по бокам, сзади, небо и земля), левый и правый края кадра должны бесшовно совпадать,
камера не двигается, движение — только у предметов и героев вокруг.

Если не подходит (взрослое, опасное, страшное, насилие, реальные люди): ok = false,
reason — мягкое объяснение по-русски для ребёнка и идея, что можно снять вместо этого; title и prompt — пустые строки.`;

function todayKey() { return "videos-" + new Date().toISOString().slice(0, 10); }

async function makeVideo(request, env, origin) {
  if (!env.ANTHROPIC_API_KEY) return json({ error: "no_key" }, 503, origin);
  if (!env.GEMINI_API_KEY) return json({ error: "no_video_key" }, 503, origin);
  let body;
  try { body = await request.json(); } catch { return json({ error: "bad_request" }, 400, origin); }
  const idea = typeof body?.idea === "string" ? body.idea.trim().slice(0, MAX_CHARS) : "";
  const is360 = body?.kind === "360";
  if (!idea) return json({ error: "bad_request" }, 400, origin);

  // 1) Claude проверяет идею и пишет описание сцены
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  let plan;
  try {
    const response = await client.messages.parse({
      model: "claude-opus-5-5",
      max_tokens: 4000,
      output_config: { effort: "low", format: zodOutputFormat(VideoPlan) },
      system: VIDEO_SYSTEM,
      messages: [{ role: "user", content: (is360 ? "ПАНОРАМА 360°. " : "") + idea }],
    });
    plan = response.stop_reason === "refusal" ? null : response.parsed_output;
  } catch (error) {
    if (error instanceof Anthropic.AuthenticationError) return json({ error: "bad_key" }, 503, origin);
    if (error instanceof Anthropic.APIError) return json({ error: "api" }, 502, origin);
    return json({ error: "network" }, 502, origin);
  }
  if (!plan || !plan.ok || !plan.prompt) {
    return json({ refused: true, text: plan?.reason || "Такое видео я сделать не могу. Придумай другую идею 🙂" }, 200, origin);
  }

  // 2) Считаем видео за день (только для отчёта, лимита нет)
  const key = todayKey();
  const used = Number((await env.VIDEO_COUNT.get(key)) || 0);
  await env.VIDEO_COUNT.put(key, String(used + 1), { expirationTtl: 40 * 86400 });
  const refund = () => env.VIDEO_COUNT.put(key, String(used), { expirationTtl: 40 * 86400 });

  // 3) Gemini Omni снимает видео
  let r, data;
  try {
    r = await fetch("https://generativelanguage.googleapis.com/v1beta/interactions", {
      method: "POST",
      headers: { "x-goog-api-key": env.GEMINI_API_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ model: VIDEO_MODEL, input: plan.prompt, response_format: is360 ? VIDEO_FORMAT_360 : VIDEO_FORMAT }),
    });
    data = await r.json().catch(() => null);
  } catch {
    await refund();
    return json({ error: "video_network" }, 502, origin);
  }
  if (!r.ok) {
    await refund();
    const code = r.status === 401 || r.status === 403 ? "bad_video_key" : r.status === 429 ? "busy" : r.status === 400 ? "video_blocked" : "video_api";
    console.log("gemini error", r.status, JSON.stringify(data?.error || data)?.slice(0, 500));
    return json({ error: code }, 502, origin);
  }
  const step = (data?.steps || []).find((s) => s.type === "model_output");
  const video = (step?.content || []).find((c) => c.type === "video" && c.data);
  if (!video) {
    await refund();
    console.log("gemini no video", JSON.stringify(data)?.slice(0, 800));
    return json({ error: "video_blocked" }, 502, origin);
  }
  const bytes = Uint8Array.from(atob(video.data), (ch) => ch.charCodeAt(0));
  return new Response(bytes, {
    status: 200,
    headers: {
      "Content-Type": video.mime_type || "video/mp4",
      "X-Video-Title": encodeURIComponent(plan.title || "Моё видео"),
      "X-Video-Kind": is360 ? "360" : "flat",
      "Access-Control-Expose-Headers": "X-Video-Title, X-Video-Kind",
      ...cors(origin),
    },
  });
}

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
    if (url.pathname === "/health") return json({ ok: true, key: !!env.ANTHROPIC_API_KEY, videoKey: !!env.GEMINI_API_KEY }, 200, origin);
    const isVideo = url.pathname === "/video";
    if ((url.pathname !== "/chat" && !isVideo) || request.method !== "POST") return json({ error: "not_found" }, 404, origin);
    if (!ALLOWED_ORIGINS.includes(origin)) return json({ error: "forbidden" }, 403, origin);

    // Не больше 15 вопросов в минуту с одного адреса — защита от чужих
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    if (env.LIMITER) {
      const { success } = await env.LIMITER.limit({ key: ip });
      if (!success) return json({ error: "too_fast" }, 429, origin);
    }

    if (isVideo) return makeVideo(request, env, origin);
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
