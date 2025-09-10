export interface Env {
  DB: D1Database;
}

const ALLOW_ORIGIN = "*"; // TODO: set to your Pages domain in production

const withCors = (init: ResponseInit = {}) => ({
  ...init,
  headers: {
    "content-type": "application/json; charset=utf-8",
    "access-control-allow-origin": ALLOW_ORIGIN,
    "access-control-allow-methods": "GET,POST,PATCH,DELETE,OPTIONS",
    "access-control-allow-headers": "authorization,content-type",
    ...(init.headers || {}),
  },
});

const json = (data: any, init: ResponseInit = {}) =>
  new Response(JSON.stringify(data), withCors(init));

const uid = () => crypto.randomUUID();

async function getMe(env: Env, req: Request) {
  const auth = req.headers.get("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!token) return null;
  const row = await env.DB.prepare(
    "SELECT api_tokens.user_id AS user_id, users.is_admin AS is_admin FROM api_tokens JOIN users ON users.id=api_tokens.user_id WHERE token=?"
  ).bind(token).first();
  return row ? { user_id: row.user_id as string, is_admin: (row.is_admin as number) === 1 } : null;
}

async function getOrCreateChat(env: Env, a: string, b: string) {
  const [x, y] = [a, b].sort();
  const got = await env.DB.prepare("SELECT id FROM chats WHERE user_a_id=? AND user_b_id=?").bind(x, y).first();
  if (got?.id) return got.id as string;
  const id = uid();
  await env.DB.prepare("INSERT INTO chats (id, user_a_id, user_b_id) VALUES (?,?,?)").bind(id, x, y).run();
  return id;
}

export default {
  async fetch(req: Request, env: Env) {
    // CORS preflight
    if (req.method === "OPTIONS") return new Response(null, withCors());

    const url = new URL(req.url);
    const method = req.method;
    const me = await getMe(env, req);
    if (!me) return json({ error: "unauthorized" }, { status: 401 });

    // Create / get one-to-one chat
    if (method === "POST" && url.pathname === "/chats") {
      const { peer_user_id } = await req.json();
      if (!peer_user_id) return json({ error: "peer_user_id required" }, { status: 400 });
      const chat_id = await getOrCreateChat(env, me.user_id, peer_user_id);
      return json({ chat_id });
    }

    // Send message
    if (method === "POST" && /^\/chats\/[^/]+\/messages$/.test(url.pathname)) {
      const chatId = url.pathname.split("/")[2];
      const { content } = await req.json();
      if (!content || typeof content !== "string") return json({ error: "content required" }, { status: 400 });
      const id = uid(); const now = new Date().toISOString();
      await env.DB.batch([
        env.DB.prepare("INSERT INTO messages (id, chat_id, sender_id, content_latest, is_deleted, created_at, updated_at) VALUES (?,?,?,?,0,?,?)")
          .bind(id, chatId, me.user_id, content, now, now),
        env.DB.prepare("INSERT INTO message_revisions (message_id, version, action, actor_id, content) VALUES (?,?,?,?,?)")
          .bind(id, 1, "create", me.user_id, content)
      ]);
      return json({ id, chat_id: chatId, content, created_at: now });
    }

    // List messages (current state)
    if (method === "GET" && /^\/chats\/[^/]+\/messages$/.test(url.pathname)) {
      const chatId = url.pathname.split("/")[2];
      const after = url.searchParams.get("after");
      const limit = Math.min(parseInt(url.searchParams.get("limit") || "50"), 200);
      const rows = await env.DB.prepare(`
        SELECT id, chat_id, sender_id, content_latest, is_deleted, created_at, updated_at
        FROM messages
        WHERE chat_id = ? AND created_at > COALESCE(?, '0000-01-01')
        ORDER BY created_at ASC
        LIMIT ?
      `).bind(chatId, after, limit).all();
      return json({ messages: rows.results });
    }

    // Edit message
    if (method === "PATCH" && /^\/messages\//.test(url.pathname)) {
      const messageId = url.pathname.split("/")[2];
      const { content, reason } = await req.json();
      if (!content) return json({ error: "content required" }, { status: 400 });

      const msg = await env.DB.prepare("SELECT sender_id, is_deleted FROM messages WHERE id=?").bind(messageId).first();
      if (!msg) return json({ error: "not found" }, { status: 404 });
      if (!me.is_admin && msg.sender_id !== me.user_id) return json({ error: "forbidden" }, { status: 403 });
      if ((msg.is_deleted as number) === 1) return json({ error: "already recalled" }, { status: 400 });

      const now = new Date().toISOString();
      const last = await env.DB.prepare("SELECT MAX(version) AS v FROM message_revisions WHERE message_id=?").bind(messageId).first();
      const nextV = ((last?.v as number) ?? 1) + 1;

      await env.DB.batch([
        env.DB.prepare("UPDATE messages SET content_latest=?, updated_at=? WHERE id=?").bind(content, now, messageId),
        env.DB.prepare("INSERT INTO message_revisions (message_id, version, action, actor_id, content, reason) VALUES (?,?,?,?,?,?)")
          .bind(messageId, nextV, "edit", me.user_id, content, reason || null)
      ]);
      return json({ id: messageId, content, updated_at: now });
    }

    // Recall message
    if (method === "DELETE" && /^\/messages\//.test(url.pathname)) {
      const messageId = url.pathname.split("/")[2];
      let body:any = {}; try { body = await req.json(); } catch {}
      const reason = body?.reason || null;

      const msg = await env.DB.prepare("SELECT sender_id, is_deleted FROM messages WHERE id=?").bind(messageId).first();
      if (!msg) return json({ error: "not found" }, { status: 404 });
      if (!me.is_admin && msg.sender_id !== me.user_id) return json({ error: "forbidden" }, { status: 403 });
      if ((msg.is_deleted as number) === 1) return json({ ok:true });

      const now = new Date().toISOString();
      const last = await env.DB.prepare("SELECT MAX(version) AS v FROM message_revisions WHERE message_id=?").bind(messageId).first();
      const nextV = ((last?.v as number) ?? 1) + 1;

      await env.DB.batch([
        env.DB.prepare("UPDATE messages SET is_deleted=1, content_latest=NULL, updated_at=? WHERE id=?").bind(now, messageId),
        env.DB.prepare("INSERT INTO message_revisions (message_id, version, action, actor_id, content, reason) VALUES (?,?,?,?,?,?)")
          .bind(messageId, nextV, "recall", me.user_id, null, reason)
      ]);
      return json({ id: messageId, recalled_at: now });
    }

    // Admin: revisions for a message
    if (method === "GET" && /^\/admin\/messages\/[^/]+\/revisions$/.test(url.pathname)) {
      if (!me.is_admin) return json({ error: "forbidden" }, { status: 403 });
      const messageId = url.pathname.split("/")[3];
      const rows = await env.DB.prepare(`
        SELECT version, action, actor_id, content, reason, created_at
        FROM message_revisions
        WHERE message_id=? ORDER BY version ASC
      `).bind(messageId).all();
      return json({ revisions: rows.results });
    }

    // Admin: full audit for a chat
    if (method === "GET" && /^\/admin\/chats\/[^/]+\/audit$/.test(url.pathname)) {
      if (!me.is_admin) return json({ error: "forbidden" }, { status: 403 });
      const chatId = url.pathname.split("/")[3];
      const rows = await env.DB.prepare(`
        SELECT r.message_id, r.version, r.action, r.actor_id, r.content, r.reason, r.created_at
        FROM message_revisions r
        JOIN messages m ON m.id = r.message_id
        WHERE m.chat_id=?
        ORDER BY r.created_at ASC
      `).bind(chatId).all();
      return json({ audit: rows.results });
    }

    return json({ error: "not found" }, { status: 404 });
  }
}