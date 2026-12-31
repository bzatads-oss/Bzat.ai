
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

const DAILY_LIMIT = 5;
const TRIAL_DAYS = 20;
const PASSWORD_ITERATIONS = 100000;
const SESSION_DAYS = 30;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...corsHeaders,
    },
  });
}

function randomBytes(length) {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

function toHex(bytes) {
  return Array.from(bytes)
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");
}

function fromHex(hex) {
  if (!/^[0-9a-f]+$/i.test(hex) || hex.length % 2) {
    throw new Error("Invalid security data.");
  }

  return new Uint8Array(
    hex.match(/.{2}/g).map(x => parseInt(x, 16))
  );
}

async function sha256(value) {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value)
  );

  return toHex(new Uint8Array(hash));
}

async function hashPassword(password, salt) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );

  const bits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt: fromHex(salt),
      iterations: PASSWORD_ITERATIONS,
      hash: "SHA-256",
    },
    key,
    256
  );

  return toHex(new Uint8Array(bits));
}

async function callOpenRouter(env, model, messages) {
  if (!env.OPENROUTER_API_KEY_2) {
    throw new Error("AI service is not configured.");
  }

  const response = await fetch(
    "https://openrouter.ai/api/v1/chat/completions",
    {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${env.OPENROUTER_API_KEY_2}`,
        "Content-Type": "application/json",
        "HTTP-Referer": "https://bzat.ai",
        "X-Title": "BZAT.ai",
      },
      body: JSON.stringify({
        model,
        messages,
      }),
    }
  );

  const result = await response.json();

  if (!response.ok) {
    throw new Error(
      result?.error?.message || "AI generation failed."
    );
  }

  return result;
}

function getTrial(env) {
  if (!env.TRIAL_START_AT) {
    return {
      active: false,
      started: false,
      message: "Free trial has not started yet.",
    };
  }

  const start = Date.parse(env.TRIAL_START_AT);

  if (!Number.isFinite(start)) {
    return {
      active: false,
      started: false,
      message: "Trial configuration is invalid.",
    };
  }

  const now = Date.now();
  const end = start + TRIAL_DAYS * 24 * 60 * 60 * 1000;

  if (now < start) {
    return {
      active: false,
      started: false,
      startsAt: new Date(start).toISOString(),
      message: "Free trial has not started yet.",
    };
  }

  if (now >= end) {
    return {
      active: false,
      started: true,
      endsAt: new Date(end).toISOString(),
      message: "Your free trial has expired.",
    };
  }

  return {
    active: true,
    started: true,
    startsAt: new Date(start).toISOString(),
    endsAt: new Date(end).toISOString(),
    remainingMs: end - now,
  };
}

function karachiDate() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Karachi",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

async function createSession(env, userId) {
  const token = toHex(randomBytes(32));
  const tokenHash = await sha256(token);

  const expires = new Date(
    Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000
  ).toISOString();

  await env.DB.prepare(
    `INSERT INTO sessions (token_hash, user_id, expires_at)
     VALUES (?, ?, ?)`
  ).bind(tokenHash, userId, expires).run();

  return { token, expires };
}

async function authenticate(request, env) {
  const header = request.headers.get("Authorization") || "";
  const match = header.match(/^Bearer ([a-f0-9]{64})$/i);

  if (!match) return null;

  const tokenHash = await sha256(match[1]);

  const session = await env.DB.prepare(
    `SELECT user_id, expires_at
     FROM sessions
     WHERE token_hash = ?`
  ).bind(tokenHash).first();

  if (!session) return null;

  if (Date.parse(session.expires_at) <= Date.now()) {
    await env.DB.prepare(
      "DELETE FROM sessions WHERE token_hash = ?"
    ).bind(tokenHash).run();

    return null;
  }

  const user = await env.DB.prepare(
    "SELECT id, email FROM users WHERE id = ?"
  ).bind(session.user_id).first();

  return user || null;
}

async function getUsage(env, userId) {
  const date = karachiDate();

  const row = await env.DB.prepare(
    `SELECT generation_count
     FROM daily_usage
     WHERE user_id = ? AND usage_date = ?`
  ).bind(userId, date).first();

  return {
    date,
    used: row?.generation_count || 0,
    limit: DAILY_LIMIT,
    remaining: Math.max(
      0,
      DAILY_LIMIT - (row?.generation_count || 0)
    ),
  };
}

async function reserveGeneration(env, userId) {
  const date = karachiDate();

  const result = await env.DB.prepare(
    `INSERT INTO daily_usage
       (user_id, usage_date, generation_count)
     VALUES (?, ?, 1)
     ON CONFLICT(user_id, usage_date)
     DO UPDATE SET
       generation_count = generation_count + 1
     WHERE generation_count < ?
     RETURNING generation_count`
  ).bind(userId, date, DAILY_LIMIT).first();

  if (!result) return null;

  return {
    date,
    used: result.generation_count,
    limit: DAILY_LIMIT,
    remaining: DAILY_LIMIT - result.generation_count,
  };
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: corsHeaders,
      });
    }

    if (request.method === "GET") {
      return json({
        success: true,
        service: "BZAT.ai API",
        status: "online",
        features: [
          "signup",
          "login",
          "logout",
          "account",
          "writing",
          "prompt",
          "image",
        ],
        trial: getTrial(env),
      });
    }

    if (request.method !== "POST") {
      return json({
        success: false,
        error: "Only POST requests are supported.",
      }, 405);
    }

    if (!env.DB) {
      return json({
        success: false,
        error: "Database binding DB is missing.",
      }, 500);
    }

    try {
      const body = await request.json();

      const action = String(
        body.action || body.type || "writing"
      ).toLowerCase();

      // SIGNUP

      if (action === "signup" || action === "register") {
        const email = String(body.email || "")
          .trim()
          .toLowerCase();

        const password = String(body.password || "");

        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          return json({
            success: false,
            error: "Please enter a valid email address.",
          }, 400);
        }

        if (password.length < 10 || password.length > 128) {
          return json({
            success: false,
            error: "Password must be 10 to 128 characters.",
          }, 400);
        }

        const existing = await env.DB.prepare(
          "SELECT id FROM users WHERE email = ?"
        ).bind(email).first();

        if (existing) {
          return json({
            success: false,
            error: "An account with this email already exists.",
          }, 409);
        }

        const userId = crypto.randomUUID();
        const salt = toHex(randomBytes(16));
        const passwordHash = await hashPassword(password, salt);

        await env.DB.prepare(
          `INSERT INTO users
           (id, email, password_hash, password_salt, created_at, trial_started_at)
           VALUES (?, ?, ?, ?, ?, NULL)`
        ).bind(
          userId,
          email,
          passwordHash,
          salt,
          new Date().toISOString()
        ).run();

        const session = await createSession(env, userId);

        return json({
          success: true,
          message: "Account created successfully.",
          token: session.token,
          expiresAt: session.expires,
          user: { id: userId, email },
          trial: getTrial(env),
        }, 201);
      }

      // LOGIN

      if (action === "login") {
        const email = String(body.email || "")
          .trim()
          .toLowerCase();

        const password = String(body.password || "");

        const user = await env.DB.prepare(
          `SELECT id, email, password_hash, password_salt
           FROM users WHERE email = ?`
        ).bind(email).first();

        if (!user || !password) {
          return json({
            success: false,
            error: "Invalid email or password.",
          }, 401);
        }

        const attemptedHash = await hashPassword(
          password,
          user.password_salt
        );

        if (attemptedHash !== user.password_hash) {
          return json({
            success: false,
            error: "Invalid email or password.",
          }, 401);
        }

        const session = await createSession(env, user.id);

        return json({
          success: true,
          message: "Login successful.",
          token: session.token,
          expiresAt: session.expires,
          user: {
            id: user.id,
            email: user.email,
          },
          trial: getTrial(env),
        });
      }

      // AUTHENTICATED ACTIONS

      const user = await authenticate(request, env);

      if (!user) {
        return json({
          success: false,
          error: "Please login to continue.",
          code: "UNAUTHORIZED",
        }, 401);
      }

      // LOGOUT

      if (action === "logout") {
        const token = request.headers
          .get("Authorization")
          ?.replace(/^Bearer /i, "");

        if (token) {
          const tokenHash = await sha256(token);

          await env.DB.prepare(
            "DELETE FROM sessions WHERE token_hash = ?"
          ).bind(tokenHash).run();
        }

        return json({
          success: true,
          message: "Logged out successfully.",
        });
      }

      // ACCOUNT / ME

      if (action === "me" || action === "account") {
        const trial = getTrial(env);

        return json({
          success: true,
          user: {
            id: user.id,
            email: user.email,
          },
          trial,
          usage: await getUsage(env, user.id),
        });
      }

      // AI GENERATION

      const prompt = String(
        body.prompt || body.topic || body.text || ""
      ).trim();

      if (!prompt) {
        return json({
          success: false,
          error: "Prompt or topic is required.",
        }, 400);
      }

      if (prompt.length > 12000) {
        return json({
          success: false,
          error: "Prompt is too long. Maximum 12,000 characters.",
        }, 413);
      }

      const type = action;

      const isWriting = [
        "writing", "write", "content"
      ].includes(type);

      const isPrompt = [
        "prompt", "prompt-generation"
      ].includes(type);

      const isImage = [
        "image", "image-generation", "generate-image"
      ].includes(type);

      if (!isWriting && !isPrompt && !isImage) {
        return json({
          success: false,
          error: "Unknown action.",
        }, 400);
      }

      const trial = getTrial(env);

      if (!trial.active) {
        return json({
          success: false,
          error: trial.message,
          code: "TRIAL_INACTIVE",
          trial,
        }, 403);
      }

      const usage = await reserveGeneration(env, user.id);

      if (!usage) {
        return json({
          success: false,
          error: "You have used all 5 free generations for today.",
          code: "DAILY_LIMIT_REACHED",
          usage: await getUsage(env, user.id),
        }, 429);
      }

      let model = "google/gemini-2.5-flash";
      let systemPrompt =
        "You are BZAT.ai, a professional AI content creator. Produce original, useful, accurate and well-structured content.";

      if (isPrompt) {
        systemPrompt =
          "You are an expert AI prompt engineer. Turn the user's idea into a detailed, professional, production-ready prompt. Include subject, environment, composition, lighting, camera, style and important details when useful.";
      }

      const messages = [];

      if (!isImage) {
        messages.push({
          role: "system",
          content: systemPrompt,
        });
      }

      messages.push({
        role: "user",
        content: prompt,
      });

      if (isImage) {
        model = "google/gemini-2.5-flash-image";
      }

      const result = await callOpenRouter(
        env,
        model,
        messages
      );

      const output =
        result?.choices?.[0]?.message?.content || "";

      return json({
        success: true,
        type: isImage ? "image" : isPrompt ? "prompt" : "writing",
        output,
        usage,
        trial,
      });

    } catch (error) {
      console.error("BZAT.ai API error:", error);

      return json({
        success: false,
        error: error?.message || "Internal server error.",
      }, 500);
    }
  },
};
