// Focus: servidor de sincronização (Cloudflare Worker + D1).
// Guarda documentos {coll, id, data} e entrega a cada aparelho o que mudou desde a última vez.
// Acesso só com a palavra-passe guardada no segredo APP_PASSWORD (nunca no código).

const COLLS = new Set(["tasks", "focus", "days", "settings"]);
const MAX_CHANGES = 500, MAX_DOC = 100_000, PAGE = 1000;
const FAIL_WINDOW = 15 * 60_000, FAIL_LIMIT = 10;

export default {
  async fetch(req, env) {
    const cors = corsHeaders(req, env);
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const url = new URL(req.url);
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...cors, "content-type": "application/json", "cache-control": "no-store" } });
    try {
      if (url.pathname === "/") return json({ app: "focus-sync", ok: true });
      const ip = req.headers.get("cf-connecting-ip") || "?";
      const now = Date.now();
      const { n } = await env.DB.prepare("SELECT COUNT(*) AS n FROM fails WHERE ip = ? AND at > ?").bind(ip, now - FAIL_WINDOW).first();
      if (n >= FAIL_LIMIT) return json({ error: "Demasiadas tentativas. Tenta daqui a 15 minutos." }, 429);
      if (!(await authorized(req, env))) {
        await env.DB.batch([
          env.DB.prepare("INSERT INTO fails (ip, at) VALUES (?, ?)").bind(ip, now),
          env.DB.prepare("DELETE FROM fails WHERE at < ?").bind(now - FAIL_WINDOW),
        ]);
        return json({ error: "Palavra-passe errada." }, 401);
      }
      if (url.pathname === "/ping") return json({ ok: true });
      if (url.pathname === "/sync" && req.method === "GET") return json(await pull(env, Number(url.searchParams.get("since")) || 0));
      if (url.pathname === "/sync" && req.method === "POST") return json(await push(env, await req.json()));
      return json({ error: "não encontrado" }, 404);
    } catch (e) {
      return json({ error: String((e && e.message) || e) }, e instanceof BadRequest ? 400 : 500);
    }
  },
};

class BadRequest extends Error {}

function corsHeaders(req, env) {
  const origin = req.headers.get("origin") || "";
  const allowed = String(env.ALLOWED_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean);
  const ok = allowed.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  return ok ? {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "authorization, content-type",
    "access-control-max-age": "86400",
    vary: "origin",
  } : { vary: "origin" };
}

async function authorized(req, env) {
  const secret = env.APP_PASSWORD;
  if (!secret) return false; // sem palavra-passe configurada, ninguém entra
  const m = /^Bearer (.+)$/.exec(req.headers.get("authorization") || "");
  if (!m) return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([crypto.subtle.digest("SHA-256", enc.encode(m[1])), crypto.subtle.digest("SHA-256", enc.encode(secret))]);
  return crypto.subtle.timingSafeEqual(a, b);
}

async function pull(env, since) {
  const { results } = await env.DB.prepare("SELECT coll, id, data, updated_at, rev FROM docs WHERE rev > ? ORDER BY rev LIMIT ?").bind(since, PAGE + 1).all();
  const more = results.length > PAGE;
  const rows = more ? results.slice(0, PAGE) : results;
  const top = rows.length ? rows[rows.length - 1].rev : (await env.DB.prepare("SELECT COALESCE(MAX(rev), 0) AS r FROM docs").first()).r;
  return { rev: top, more, docs: rows.map(r => ({ coll: r.coll, id: r.id, u: r.updated_at, data: r.data == null ? null : JSON.parse(r.data) })) };
}

async function push(env, body) {
  const changes = body && body.changes;
  if (!Array.isArray(changes) || changes.length > MAX_CHANGES) throw new BadRequest("pedido inválido");
  const stmts = [];
  for (const c of changes) {
    if (!c || !COLLS.has(c.coll) || typeof c.id !== "string" || !c.id || c.id.length > 120) throw new BadRequest("documento inválido");
    const u = Number(c.u);
    if (!Number.isFinite(u) || u < 0) throw new BadRequest("data inválida");
    const data = c.data == null ? null : JSON.stringify(c.data);
    if (data && data.length > MAX_DOC) throw new BadRequest("documento demasiado grande");
    // fica a versão mais recente (pela hora da alteração no aparelho)
    stmts.push(env.DB.prepare(
      `INSERT INTO docs (coll, id, data, updated_at, rev) VALUES (?1, ?2, ?3, ?4, (SELECT COALESCE(MAX(rev), 0) + 1 FROM docs))
       ON CONFLICT (coll, id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at, rev = excluded.rev
       WHERE excluded.updated_at >= docs.updated_at`
    ).bind(c.coll, c.id, data, Math.round(u)));
  }
  if (stmts.length) await env.DB.batch(stmts);
  return { ok: true, n: stmts.length };
}
