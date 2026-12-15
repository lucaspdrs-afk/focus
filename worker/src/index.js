// Focus: servidor de sincronização (Cloudflare Worker + D1).
// Guarda documentos {coll, id, data} e entrega a cada aparelho o que mudou desde a última vez.
// Acesso só com a palavra-passe guardada no segredo APP_PASSWORD (nunca no código).
// Exceção: /resumo (widget do iPhone) dá só números e áreas, sem títulos — ver resumo.js.

import { resumo } from "./resumo.js";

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
      if (url.pathname === "/google/callback") return await googleCallback(url, env);
      if (url.pathname === "/resumo" && req.method === "GET") return json(await resumo(env));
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
      if (url.pathname.startsWith("/google/")) return await google(url, req, env, json);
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

// ---------- Google Calendar (só leitura) ----------
// O aparelho pede /google/link e abre o endereço devolvido; o Google volta a /google/callback e o servidor
// guarda o "refresh token" na D1 (tabela kv). Depois /google/calendars e /google/events leem os calendários.
// Segredos no Cloudflare: GOOGLE_CLIENT_ID e GOOGLE_CLIENT_SECRET.
const G_SCOPE = "https://www.googleapis.com/auth/calendar.readonly";
const G_API = "https://www.googleapis.com/calendar/v3";
let kvReady = false;
async function kv(env) {
  if (!kvReady) { await env.DB.prepare("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT, exp INTEGER)").run(); kvReady = true; }
  return {
    get: async k => { const r = await env.DB.prepare("SELECT v, exp FROM kv WHERE k = ?").bind(k).first(); return r && (!r.exp || r.exp > Date.now()) ? r.v : null; },
    set: (k, v, ttl) => env.DB.prepare("INSERT INTO kv (k, v, exp) VALUES (?1, ?2, ?3) ON CONFLICT (k) DO UPDATE SET v = excluded.v, exp = excluded.exp").bind(k, v, ttl ? Date.now() + ttl : null).run(),
    del: k => env.DB.prepare("DELETE FROM kv WHERE k = ?").bind(k).run(),
  };
}
const redirectUri = url => url.origin + "/google/callback";
class NotLinked extends Error {}

async function google(url, req, env, json) {
  const store = await kv(env);
  const configured = !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);
  const p = url.pathname;
  if (p === "/google/status") return json({ configured, linked: !!(await store.get("g:refresh")) });
  if (p === "/google/link" && req.method === "POST") {
    if (!configured) return json({ error: "Falta pôr GOOGLE_CLIENT_ID e GOOGLE_CLIENT_SECRET no Cloudflare." }, 503);
    const state = crypto.randomUUID();
    await store.set("g:state:" + state, "1", 15 * 60_000);
    const q = new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, redirect_uri: redirectUri(url), response_type: "code", scope: G_SCOPE, access_type: "offline", prompt: "consent", include_granted_scopes: "true", state });
    return json({ url: "https://accounts.google.com/o/oauth2/v2/auth?" + q });
  }
  if (p === "/google/unlink" && req.method === "POST") {
    const rt = await store.get("g:refresh");
    if (rt) await fetch("https://oauth2.googleapis.com/revoke?token=" + encodeURIComponent(rt), { method: "POST" }).catch(() => {});
    await store.del("g:refresh"); await store.del("g:access");
    return json({ ok: true });
  }
  try {
    if (p === "/google/calendars") {
      const r = await gget(env, store, "/users/me/calendarList?maxResults=250&fields=" + encodeURIComponent("items(id,summary,summaryOverride,accessRole,primary,hidden,selected,deleted)"));
      return json({ calendars: (r.items || []).filter(c => !c.deleted) });
    }
    if (p === "/google/events") {
      const cal = url.searchParams.get("calendarId") || "primary";
      const q = new URLSearchParams({ singleEvents: "true", orderBy: "startTime", maxResults: "250", timeMin: url.searchParams.get("timeMin") || new Date().toISOString(),
        fields: "accessRole,items(id,status,summary,start,end,htmlLink,eventType)" });
      const tmax = url.searchParams.get("timeMax"); if (tmax) q.set("timeMax", tmax);
      const r = await gget(env, store, "/calendars/" + encodeURIComponent(cal) + "/events?" + q);
      return json({ accessRole: r.accessRole, events: (r.items || []).filter(e => e.eventType !== "workingLocation") });
    }
  } catch (e) {
    if (e instanceof NotLinked) return json({ error: "O Google Calendar não está ligado.", code: "not_linked" }, 409);
    throw e;
  }
  return json({ error: "não encontrado" }, 404);
}

async function accessToken(env, store) {
  const cached = await store.get("g:access"); if (cached) return cached;
  const rt = await store.get("g:refresh"); if (!rt) throw new NotLinked();
  const res = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, refresh_token: rt, grant_type: "refresh_token" }) });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) { if (j.error === "invalid_grant") { await store.del("g:refresh"); throw new NotLinked(); } throw new Error("Google: " + (j.error_description || j.error || res.status)); }
  await store.set("g:access", j.access_token, Math.max(60, (j.expires_in || 3600) - 120) * 1000);
  return j.access_token;
}
async function gget(env, store, path) {
  for (let i = 0; i < 2; i++) {
    const res = await fetch(G_API + path, { headers: { authorization: "Bearer " + await accessToken(env, store) } });
    if (res.status === 401 && i === 0) { await store.del("g:access"); continue; }
    const j = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error("Google: " + ((j.error && j.error.message) || res.status));
    return j;
  }
}

async function googleCallback(url, env) {
  const page = (title, msg, status = 200) => new Response(`<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>Focus</title>
<body style="font:17px -apple-system,system-ui,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;background:linear-gradient(#8e9bb8,#e9c9c0);color:#1b1d2a">
<div style="background:rgb(255 255 255 / .55);backdrop-filter:blur(18px);-webkit-backdrop-filter:blur(18px);padding:28px 30px;border-radius:22px;max-width:320px;text-align:center">
<h1 style="font-weight:500;font-size:24px;margin:0 0 8px">${title}</h1><p style="margin:0;opacity:.75">${msg}</p></div></body>`, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
  const store = await kv(env);
  const state = url.searchParams.get("state") || "", code = url.searchParams.get("code");
  if (!state || !(await store.get("g:state:" + state))) return page("Ligação expirou", "Volta à Focus e carrega outra vez em Ligar o Google Calendar.", 400);
  await store.del("g:state:" + state);
  if (!code) return page("Não ficou ligado", "O Google não deu autorização. Podes tentar outra vez na Focus.", 400);
  const res = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code, client_id: env.GOOGLE_CLIENT_ID, client_secret: env.GOOGLE_CLIENT_SECRET, redirect_uri: redirectUri(url), grant_type: "authorization_code" }) });
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.refresh_token) return page("Não ficou ligado", "O Google respondeu: " + String(j.error_description || j.error || "sem autorização permanente").replace(/[<>&]/g, "") + ". Tenta outra vez.", 400);
  await store.set("g:refresh", j.refresh_token);
  if (j.access_token) await store.set("g:access", j.access_token, Math.max(60, (j.expires_in || 3600) - 120) * 1000);
  return page("Google Calendar ligado", "Já podes fechar esta página e voltar à Focus. A Semana passa a mostrar os teus eventos.");
}
