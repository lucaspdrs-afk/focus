// Focus: sincronização entre aparelhos.
// As tarefas ficam sempre guardadas neste aparelho (funciona sem rede) e são enviadas para a nuvem
// (Cloudflare Worker + D1) quando há ligação. Cada aparelho recebe o que os outros mudaram.
// Imita a pequena API de base de dados que a app já usa (collection/doc/onSnapshot/set/add/delete).
(function () {
  const K = { cfg: "focus-sync:cfg", cache: "focus-sync:cache", out: "focus-sync:out", rev: "focus-sync:rev", last: "focus-sync:last" };
  const get = (k, d) => { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } };
  const put = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };
  const del = k => { try { localStorage.removeItem(k); } catch {} };

  let cfg = get(K.cfg, null);            // { url, token }
  let cache = get(K.cache, {});          // { coll: { id: { d: data, u: ms } } }
  let out = get(K.out, []);              // alterações por enviar: [{ coll, id, data, u }]
  let rev = get(K.rev, 0);
  let state = "idle", flushT = null, busy = false, again = false, timer = null;
  const subs = [];                       // { coll, id?, cb }
  const statusSubs = new Set();

  const saveCache = () => put(K.cache, cache);
  const saveOut = () => put(K.out, out);
  const docsOf = coll => Object.entries(cache[coll] || {}).filter(([, v]) => v.d != null)
    .map(([id, v]) => ({ id, exists: true, data: () => JSON.parse(JSON.stringify(v.d)) }));

  let notifyT = null; const dirty = new Set();
  function notify(coll) {
    dirty.add(coll);
    if (notifyT) return;
    notifyT = setTimeout(() => {
      notifyT = null; const cs = [...dirty]; dirty.clear();
      for (const s of subs) if (cs.includes(s.coll)) emit(s);
    }, 0);
  }
  function emit(s) {
    try {
      if (s.id) { const v = (cache[s.coll] || {})[s.id]; const d = v && v.d; s.cb({ id: s.id, exists: d != null, data: () => d == null ? undefined : JSON.parse(JSON.stringify(d)) }); }
      else s.cb({ docs: docsOf(s.coll) });
    } catch (e) { console.error(e); }
  }
  function write(coll, id, data, u) {
    u = u || Date.now();
    (cache[coll] = cache[coll] || {})[id] = { d: data == null ? null : JSON.parse(JSON.stringify(data)), u };
    out = out.filter(c => !(c.coll === coll && c.id === id)); out.push({ coll, id, data: cache[coll][id].d, u });
    saveCache(); saveOut(); notify(coll); schedule(600);
    return Promise.resolve();
  }
  const newId = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  function docRef(coll, id) {
    return {
      id,
      set: data => write(coll, id, data),
      delete: () => write(coll, id, null),
      onSnapshot(cb) { const s = { coll, id, cb }; subs.push(s); setTimeout(() => emit(s), 0); return () => subs.splice(subs.indexOf(s), 1); },
    };
  }
  const db = {
    collection: coll => ({
      doc: id => docRef(coll, id),
      add: data => { const id = newId(); return write(coll, id, data).then(() => ({ id })); },
      onSnapshot(cb) { const s = { coll, cb }; subs.push(s); setTimeout(() => emit(s), 0); return () => subs.splice(subs.indexOf(s), 1); },
    }),
    doc: path => { const [coll, id] = path.split("/"); return docRef(coll, id); },
  };

  function setState(s, msg) { state = s; for (const f of statusSubs) try { f(s, msg); } catch {} }
  async function call(path, opts = {}) {
    const res = await fetch(cfg.url.replace(/\/+$/, "") + path, { ...opts, cache: "no-store", headers: { authorization: "Bearer " + cfg.token, "content-type": "application/json" } });
    let body = null; try { body = await res.json(); } catch {}
    if (!res.ok) { const e = new Error((body && body.error) || "erro " + res.status); e.status = res.status; throw e; }
    return body;
  }
  function schedule(ms) { clearTimeout(flushT); flushT = setTimeout(syncNow, ms); }

  async function syncNow() {
    if (!cfg || state === "auth") return;
    if (busy) { again = true; return; }
    busy = true; setState("syncing");
    try {
      // 1) enviar o que mudou aqui
      while (out.length) {
        const batch = out.slice(0, 200);
        await call("/sync", { method: "POST", body: JSON.stringify({ changes: batch }) });
        out = out.filter(c => !batch.some(b => b.coll === c.coll && b.id === c.id && b.u === c.u)); saveOut();
      }
      // 2) receber o que mudou noutros aparelhos
      let more = true;
      while (more) {
        const r = await call("/sync?since=" + rev);
        for (const d of r.docs) {
          if (out.some(c => c.coll === d.coll && c.id === d.id)) continue; // há uma alteração local mais nova por enviar
          const cur = (cache[d.coll] || {})[d.id];
          if (cur && cur.u > d.u) continue;
          (cache[d.coll] = cache[d.coll] || {})[d.id] = { d: d.data, u: d.u };
          notify(d.coll);
        }
        rev = r.rev; more = r.more; put(K.rev, rev); saveCache();
      }
      put(K.last, Date.now()); setState("ok");
    } catch (e) {
      if (e.status === 401) setState("auth", e.message);
      else setState("offline", e.message);
    } finally {
      busy = false;
      if (again) { again = false; schedule(50); }
    }
  }

  // primeira ligação: envia o que já estava guardado só neste aparelho (sem apagar nada na nuvem)
  function adoptLocal() {
    const L = k => { try { const v = localStorage.getItem("foco:" + k); return v == null ? null : JSON.parse(v); } catch { return null; } };
    const tasks = L("localTasks") || [];
    for (const t of tasks) if (t && t.id) { const { id, ...data } = t; seed("tasks", id, data, t.updatedAt || t.createdAt || 1); }
    for (const f of L("focus") || []) if (f) seed("focus", focusId(f), f, f.at || 1);
    const days = L("days") || {}; for (const k of Object.keys(days)) seed("days", k, days[k], 1);
    const week = L("week"); if (week) seed("settings", "week", week, 1);
    const prefs = L("prefs"); if (prefs) seed("settings", "prefs", prefs, 1);
    saveCache(); saveOut();
  }
  function seed(coll, id, data, u) {
    const cur = (cache[coll] || {})[id]; if (cur && cur.u >= u) return;
    (cache[coll] = cache[coll] || {})[id] = { d: data, u };
    out = out.filter(c => !(c.coll === coll && c.id === id)); out.push({ coll, id, data, u });
  }
  function focusId(f) { const s = [f.day, f.at || "", f.taskId || "", f.minutes].join("|"); let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return "f-" + (f.at || f.day) + "-" + (h >>> 0).toString(36); }

  // copiar o estado da nuvem para o armazenamento local antigo (para nada se perder ao desligar)
  function writeBackLocal() {
    const set = (k, v) => { try { localStorage.setItem("foco:" + k, JSON.stringify(v)); } catch {} };
    set("localTasks", docsOf("tasks").map(d => ({ id: d.id, ...d.data() })));
    set("focus", docsOf("focus").map(d => d.data()));
    const days = {}; for (const d of docsOf("days")) days[d.id] = d.data(); set("days", days);
    const s = cache.settings || {};
    if (s.week && s.week.d) set("week", s.week.d);
    if (s.prefs && s.prefs.d) set("prefs", s.prefs.d);
  }

  async function serverUrl() {
    if (cfg && cfg.url) return cfg.url;
    try { const r = await fetch("sync.json", { cache: "no-store" }); if (r.ok) { const j = await r.json(); if (j && j.url) return j.url; } } catch {}
    return "";
  }

  window.FocusSync = {
    enabled: () => !!(cfg && cfg.url && cfg.token),
    db: () => db,
    state: () => state,
    lastSync: () => get(K.last, 0),
    pending: () => out.length,
    onStatus: f => { statusSubs.add(f); f(state); return () => statusSubs.delete(f); },
    serverUrl,
    focusId,
    syncNow,
    api: (path, opts) => call(path, opts),
    start() {
      if (!this.enabled()) return;
      syncNow();
      clearInterval(timer); timer = setInterval(() => { if (!document.hidden) syncNow(); }, 30000);
      document.addEventListener("visibilitychange", () => { if (!document.hidden) syncNow(); else if (out.length) syncNow(); });
      addEventListener("online", () => syncNow());
      addEventListener("pagehide", () => { if (out.length) syncNow(); });
    },
    async login(url, token) {
      url = String(url || "").trim().replace(/\/+$/, ""); token = String(token || "");
      if (!/^https:\/\/|^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(url)) throw new Error("O endereço do servidor tem de começar por https://");
      const prev = cfg; cfg = { url, token };
      try { await call("/ping"); } catch (e) { cfg = prev; throw e.status === 401 ? new Error("Palavra-passe errada.") : e.status ? e : new Error("Não consegui falar com o servidor. Confirma a ligação à internet."); }
      put(K.cfg, cfg); cache = {}; out = []; rev = 0; put(K.rev, 0);
      adoptLocal();
    },
    logout() { writeBackLocal(); [K.cfg, K.cache, K.out, K.rev, K.last].forEach(del); cfg = null; },
  };
})();
