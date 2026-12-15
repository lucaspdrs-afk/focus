// Focus: resumo para o widget do iPhone (GET /resumo, sem palavra-passe).
// Só números, horas e nomes de áreas: nunca títulos, notas ou nomes de pessoas,
// porque o endereço do servidor é público. Mesmas regras da vista Hoje da app.

const TZ = "Europe/Lisbon";

export function ymdIn(ms, tz = TZ) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
}
function hmIn(ms, tz = TZ) {
  return new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(ms));
}
const addDay = (ymd, n) => { const d = new Date(ymd + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const daysBetween = (a, b) => Math.round((Date.parse(b + "T12:00:00Z") - Date.parse(a + "T12:00:00Z")) / 86400000);

export function summarize({ tasks, days = {}, focus = [], now = Date.now(), tz = TZ }) {
  const today = ymdIn(now, tz), hm = hmIn(now, tz), hour = Number(hm.slice(0, 2));
  const all = tasks.filter(t => t && typeof t === "object" && t.kind !== "nota");
  const open = all.filter(t => t.status !== "done" && t.status !== "someday");
  const isLate = t => !!t.deadline && t.deadline < today;
  const soon = t => t.deadline && !isLate(t) && daysBetween(today, t.deadline) <= 2;
  const waiting = t => t.status === "waiting";
  const followDue = t => waiting(t) && (!t.followUp || t.followUp <= today);
  const picks = (days[today] && days[today].picks) || [];
  const inToday = t => waiting(t) ? followDue(t)
    : t.status === "doing" || isLate(t) || soon(t) || picks.includes(t.id) || (t.due ? t.due <= today : ((t.priority || 1) >= 3 || !t.list));
  const score = t => {
    let s = (t.priority || 1) * 10;
    if (t.status === "doing") s += 50;
    if (isLate(t)) s += 45;
    if (soon(t)) s += 30;
    if (t.due === today) s += 30;
    if (t.due && t.due < today && !isLate(t)) s += 15;
    if (t.time && t.due === today) { const [H, M] = t.time.split(":").map(Number); if (H * 60 + M - (hour * 60 + Number(hm.slice(3))) < 90) s += 25; }
    s += Math.min((t.snoozes || 0) * 6, 30);
    if (picks.includes(t.id)) s += 60;
    if (followDue(t)) s += 20;
    if (t.status === "inbox") s -= 5;
    return s;
  };
  const list = open.filter(inToday).sort((a, b) => score(b) - score(a));
  const first = list[0];
  const state = t => t.status === "doing" ? "a fazer" : isLate(t) ? "atrasada" : waiting(t) ? "à espera" : t.due && t.due < today ? "de ontem" : "";
  const areas = {};
  for (const t of list) { const a = t.list || "Sem área"; areas[a] = (areas[a] || 0) + 1; }
  const timed = list.filter(t => t.due === today && /^\d\d:\d\d$/.test(t.time || "") && t.time >= hm).map(t => t.time).sort();
  const week = [];
  for (let i = 6; i >= 0; i--) {
    const d = addDay(today, -i);
    week.push({ dia: d, feitas: all.filter(t => t.status === "done" && t.doneDay === d).length });
  }
  const focoMin = focus.filter(f => f && f.day === today).reduce((n, f) => n + (Number(f.minutes) || 0), 0);
  return {
    at: new Date(now).toISOString(),
    dia: today,
    hoje: list.length,
    atrasadas: open.filter(isLate).length,
    feitasHoje: week[6].feitas,
    focoMin,
    agora: first ? { area: first.list || "", hora: first.due === today && first.time ? first.time : "", estado: state(first), passos: Array.isArray(first.steps) ? [first.steps.filter(s => s && s.done).length, first.steps.length] : [0, 0] } : null,
    proxima: timed[0] || "",
    areas: Object.entries(areas).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([nome, n]) => ({ nome: String(nome).slice(0, 24), n })),
    semana: week,
  };
}

export async function resumo(env, now = Date.now()) {
  const { results } = await env.DB.prepare("SELECT coll, id, data FROM docs WHERE coll IN ('tasks', 'days', 'focus') AND data IS NOT NULL").all();
  const tasks = [], days = {}, focus = [];
  for (const r of results) {
    let d; try { d = JSON.parse(r.data); } catch { continue; }
    if (r.coll === "tasks") tasks.push({ ...d, id: r.id });
    else if (r.coll === "days") days[r.id] = d;
    else focus.push(d);
  }
  return summarize({ tasks, days, focus, now });
}
