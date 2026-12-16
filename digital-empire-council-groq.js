const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization"
};

const GROQ_MODEL = "openai/gpt-oss-20b";
const GROQ_ENDPOINT = "https://api.groq.com/openai/v1/chat/completions";

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json; charset=utf-8"
    }
  });
}

function authorized(request, env) {
  const secret = env.COUNCIL_API_SECRET;
  return Boolean(
    secret &&
    request.headers.get("Authorization") === `Bearer ${secret}`
  );
}

async function telegram(env, method, data) {
  const response = await fetch(
    `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data)
    }
  );

  const result = await response.json();

  if (!response.ok || !result.ok) {
    throw new Error("Telegram API request failed");
  }

  return result;
}

async function sendMessage(env, chatId, text) {
  const parts = [];

  while (text.length > 4000) {
    let split = text.lastIndexOf("\n", 4000);
    if (split < 1000) split = 4000;
    parts.push(text.slice(0, split));
    text = text.slice(split).trimStart();
  }

  parts.push(text || "Готово.");

  for (const part of parts) {
    await telegram(env, "sendMessage", {
      chat_id: chatId,
      text: part
    });
  }
}

async function groqChat(env, history) {
  if (!env.GROQ_API_KEY) {
    throw new Error("GROQ_API_KEY is not configured");
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 25000);

  try {
    const response = await fetch(GROQ_ENDPOINT, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Authorization": `Bearer ${env.GROQ_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: GROQ_MODEL,
        messages: [
          {
            role: "system",
            content:
              "Ты — первый подключённый ИИ-модуль проекта Digital Empire | AI Council. " +
              "Отвечай на русском языке, если пользователь не попросил другой язык. " +
              "Давай точные, практические и структурированные ответы. " +
              "Не утверждай, что ты представляешь другие ИИ-модели или весь совет."
          },
          ...history
        ],
        max_completion_tokens: 1200,
        temperature: 0.7
      })
    });

    const result = await response.json();

    if (!response.ok) {
      throw new Error(
        result?.error?.message || `Groq API returned HTTP ${response.status}`
      );
    }

    const answer = result?.choices?.[0]?.message?.content;

    if (typeof answer !== "string" || !answer.trim()) {
      throw new Error("Groq returned an empty response");
    }

    return answer.trim();
  } finally {
    clearTimeout(timeout);
  }
}

async function handleTelegram(request, env) {
  if (
    !env.TELEGRAM_WEBHOOK_SECRET ||
    request.headers.get("X-Telegram-Bot-Api-Secret-Token") !==
      env.TELEGRAM_WEBHOOK_SECRET
  ) {
    return json({ error: "Unauthorized" }, 401);
  }

  let update;

  try {
    update = await request.json();
  } catch {
    return json({ error: "Invalid JSON" }, 400);
  }

  if (!update || update.update_id === undefined) {
    return json({ ok: true });
  }

  const message = update.message;
  if (!message || !message.chat || !message.from) {
    return json({ ok: true });
  }

  if (String(message.from.id) !== String(env.OWNER_TELEGRAM_ID)) {
    return json({ ok: true });
  }

  const chatId = String(message.chat.id);
  const userId = String(message.from.id);
  const updateId = update.update_id;

  const duplicate = await env.DB.prepare(
    "SELECT update_id FROM telegram_updates WHERE update_id = ?"
  ).bind(updateId).first();

  if (duplicate) {
    return json({ ok: true, duplicate: true });
  }

  try {
    await env.DB.prepare(`
      INSERT INTO telegram_chats
        (telegram_chat_id, telegram_user_id, conversation_id)
      VALUES (?, ?, 1)
      ON CONFLICT(telegram_chat_id) DO UPDATE SET
        telegram_user_id = excluded.telegram_user_id,
        updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    `).bind(chatId, userId).run();

    const text = typeof message.text === "string"
      ? message.text.trim()
      : "";

    if (!text) {
      await sendMessage(
        env,
        chatId,
        "Пока поддерживаются только текстовые сообщения."
      );
    } else if (text === "/start" || text === "/help") {
      await sendMessage(env, chatId,
        "Digital Empire | AI Council\n\n" +
        "Telegram подключён к общей базе проекта.\n" +
        "Первый ИИ-модуль подключён через Groq.\n\n" +
        "Отправь сообщение, чтобы получить ответ модели.\n\n" +
        "/history — последние сообщения\n" +
        "/status — состояние системы\n" +
        "/help — помощь"
      );
    } else if (text === "/status") {
      const stats = await env.DB.prepare(`
        SELECT
          (SELECT COUNT(*) FROM conversations) AS conversations,
          (SELECT COUNT(*) FROM messages) AS messages,
          (SELECT COUNT(*) FROM providers WHERE enabled = 1) AS enabled_providers,
          (SELECT COUNT(*) FROM providers) AS providers
      `).first();

      await sendMessage(env, chatId,
        "Состояние AI Council\n\n" +
        `База данных: подключена\n` +
        `Комнат: ${stats.conversations}\n` +
        `Сообщений: ${stats.messages}\n` +
        `Записей провайдеров включено: ${stats.enabled_providers}/${stats.providers}\n` +
        `Groq API: ${env.GROQ_API_KEY ? "ключ настроен" : "ключ отсутствует"}\n` +
        `Модель: ${GROQ_MODEL}\n\n` +
        "Telegram: работает"
      );
    } else if (text === "/history") {
      const result = await env.DB.prepare(`
        SELECT role, content, created_at
        FROM messages
        WHERE conversation_id = 1
        ORDER BY id DESC
        LIMIT 10
      `).all();

      if (!result.results.length) {
        await sendMessage(env, chatId, "История пока пуста.");
      } else {
        const history = result.results.reverse().map(item => {
          const role = item.role === "user" ? "Ты" : "ИИ";
          return `${role}: ${item.content}`;
        }).join("\n\n");

        await sendMessage(env, chatId,
          "Последние сообщения:\n\n" + history
        );
      }
    } else if (text.startsWith("/")) {
      await sendMessage(env, chatId, "Неизвестная команда. Напиши /help.");
    } else {
      if (text.length > 10000) {
        await sendMessage(env, chatId, "Сообщение слишком длинное. Лимит — 10 000 символов.");
      } else {
        await env.DB.prepare(`
          INSERT INTO messages
            (conversation_id, role, content)
          VALUES (1, 'user', ?)
        `).bind(text).run();

        let answer;

        try {
          const result = await env.DB.prepare(`
            SELECT role, content
            FROM messages
            WHERE conversation_id = 1
              AND role IN ('user', 'assistant')
            ORDER BY id DESC
            LIMIT 12
          `).all();

          const history = result.results.reverse().map(item => ({
            role: item.role,
            content: item.content
          }));

          answer = await groqChat(env, history);

          await env.DB.prepare(`
            INSERT INTO messages
              (conversation_id, role, content)
            VALUES (1, 'assistant', ?)
          `).bind(answer).run();

          await sendMessage(env, chatId, "Groq · GPT-OSS 20B\n\n" + answer);
        } catch {
          await sendMessage(env, chatId,
            "Сообщение сохранено в общей базе AI Council, но Groq не смог ответить. " +
            "Проверь /status и настройки API."
          );
        }
      }
    }

    await env.DB.prepare(`
      INSERT OR IGNORE INTO telegram_updates (update_id)
      VALUES (?)
    `).bind(updateId).run();

    return json({ ok: true });

  } catch {
    return json({ error: "Processing failed" }, 500);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    if (request.method === "POST" && path === "/telegram") {
      return handleTelegram(request, env);
    }

    if (request.method === "GET" && path === "/health") {
      try {
        const stats = await env.DB.prepare(`
          SELECT
            (SELECT COUNT(*) FROM conversations) AS conversations,
            (SELECT COUNT(*) FROM messages) AS messages,
            (SELECT COUNT(*) FROM providers) AS providers
        `).first();

        return json({
          status: "ok",
          database: "connected",
          groq_api: env.GROQ_API_KEY ? "configured" : "missing",
          groq_model: GROQ_MODEL,
          council: stats
        });
      } catch {
        return json({
          status: "error",
          database: "connection_failed"
        }, 500);
      }
    }

    if (!authorized(request, env)) {
      return json({ error: "Unauthorized" }, 401);
    }

    if (request.method === "POST" && path === "/message") {
      try {
        const body = await request.json();
        const content = body.content;

        if (
          typeof content !== "string" ||
          !content.trim() ||
          content.length > 10000
        ) {
          return json({ error: "Invalid message content" }, 400);
        }

        const result = await env.DB.prepare(`
          INSERT INTO messages
            (conversation_id, role, content)
          VALUES (1, 'user', ?)
        `).bind(content.trim()).run();

        return json({
          status: "saved",
          message_id: result.meta.last_row_id,
          conversation_id: 1
        }, 201);
      } catch {
        return json({ error: "Message could not be saved" }, 400);
      }
    }

    if (request.method === "GET" && path === "/messages") {
      try {
        const result = await env.DB.prepare(`
          SELECT id, conversation_id, provider_id,
                 role, content, created_at
          FROM messages
          WHERE conversation_id = 1
          ORDER BY id DESC
          LIMIT 50
        `).all();

        return json({
          status: "ok",
          messages: result.results.reverse()
        });
      } catch {
        return json({ error: "Could not load messages" }, 500);
      }
    }

    return json({ error: "Not Found" }, 404);
  }
};
