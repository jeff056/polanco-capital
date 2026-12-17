"use strict";
/* polancocapital — Fase 2: datos reales en Supabase.
   Reglas del reglamento (16–17 dic 2026):
   - Dos dueños (Mapache / Abismel), capital y caja separados, ayuda mutua en Cobros.
   - Una sola deuda activa por cliente en toda la empresa.
   - Escalera RD$5,000 → 10,000 → 15,000 → 20,000 → 25,000. Sin notario hasta RD$25,000.
   - Garantía por niveles. Mora RD$50/semana, 3 días de gracia, tope RD$500, solo modalidad nueva.
   - Interés según cliente: fijo o sobre capital restante. Reserva 10%.
   - Interés cobrado: mitad capital, mitad personal del dueño.
   - Todo necesita aprobación del dueño del capital (lotes 8:00 a. m. / 9:00 p. m.).
   Auth + Postgres + RLS en Supabase (config.js + supabase/schema.sql).
   Escrituras compuestas vía RPC (supabase/fase2-rpc.sql) con respaldo directo
   respetando RLS mientras ese SQL no esté ejecutado. */

const LADDER = [5000, 10000, 15000, 20000, 25000];
const today = () => new Date().toISOString().slice(0, 10);
const money = n => "RD$" + Math.round(Number(n) || 0).toLocaleString("es-DO");
const num = n => Number(n) || 0;
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
function addMonths(dateStr, m) { const d = new Date(dateStr + "T12:00:00"); d.setMonth(d.getMonth() + m); return d.toISOString().slice(0, 10); }
function daysBetween(a, b) { return Math.round((new Date(b + "T12:00:00") - new Date(a + "T12:00:00")) / 86400000); }
function fmtDate(s) { if (!s) return "—"; const d = new Date(String(s).slice(0, 10) + "T12:00:00"); return d.toLocaleDateString("es-DO", { day: "numeric", month: "short", year: "numeric" }); }

/* ---------- Supabase ---------- */
const CFG = window.PC_CONFIG || {};
const sb = (window.supabase && CFG.supabaseUrl)
  ? window.supabase.createClient(CFG.supabaseUrl, CFG.supabasePublishableKey, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }
    })
  : null;

let OWNERS = {};            // uuid -> { id, name }
let state = emptyState();
let currentUser = null;     // uuid del dueño en sesión
let tab = "oficina";
let cobrosFilter = "todos"; // todos | mios
let cajaOwner = null;
let busy = false;

function emptyState() {
  return { cash: {}, clients: [], loans: [], payments: [], approvals: [], audit: [], chat: [] };
}
const clientById = id => state.clients.find(c => c.id === id);
const loanById = id => state.loans.find(l => l.id === id);
const ownerName = id => (OWNERS[id] && OWNERS[id].name) || "Dueño";
const otherOwnerId = () => Object.keys(OWNERS).find(id => id !== currentUser) || null;
const cashOf = id => state.cash[id] || { available: 0, personal: 0 };

function toast(msg) {
  const el = document.getElementById("toast");
  el.textContent = msg; el.classList.remove("hidden");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add("hidden"), 4200);
}
function openModal(html) {
  document.getElementById("modal-body").innerHTML = html;
  document.getElementById("modal").classList.remove("hidden");
}
function closeModal() { document.getElementById("modal").classList.add("hidden"); }
function fail(prefix, error) {
  console.error(prefix, error);
  const msg = (error && (error.message || error.details)) || "error desconocido";
  toast(prefix + ": " + msg);
}
const rpcMissing = e => e && (e.code === "PGRST202" || e.code === "42883" ||
  /function .* does not exist|could not find the function/i.test(e.message || ""));

/* ---------- Carga de datos reales ---------- */
async function loadData() {
  const [profiles, clients, loans, payments, approvals, audit] = await Promise.all([
    sb.from("profiles").select("*"),
    sb.from("clients").select("*").order("created_at", { ascending: false }),
    sb.from("loans").select("*").order("created_at", { ascending: false }),
    sb.from("payments").select("*").order("created_at", { ascending: true }),
    sb.from("approvals").select("*").order("created_at", { ascending: false }),
    sb.from("audit_log").select("*").order("created_at", { ascending: false }).limit(50)
  ]);
  for (const r of [profiles, clients, loans, payments, approvals, audit]) {
    if (r.error) throw r.error;
  }
  OWNERS = {};
  state = emptyState();
  state.chat = loadChat();
  for (const p of profiles.data) {
    OWNERS[p.id] = { id: p.id, name: p.display_name };
    state.cash[p.id] = { available: num(p.cash_available), personal: num(p.personal_accumulated) };
  }
  state.clients = clients.data.map(c => ({
    id: c.id, name: c.full_name, phone: c.phone, address: c.address || "",
    refs: c.references_text || "", traffic: c.traffic_light,
    completed: c.loans_completed || 0, notes: c.notes || "", createdBy: c.created_by
  }));
  state.loans = loans.data.map(l => ({
    id: l.id, clientId: l.client_id, owner: l.owner_id, modality: l.modality,
    principal: num(l.principal), balance: num(l.balance_capital),
    interestPending: num(l.interest_pending), rate: num(l.rate_monthly),
    method: l.interest_method, term: l.term_months || 0, start: l.start_date,
    nextDue: l.next_due_date, guarantee: l.guarantee_type, guarantor: l.guarantor_name || "",
    signed: l.signed_papers, status: l.status,
    moraPaid: num(l.mora_paid), moraForgiven: num(l.mora_forgiven)
  }));
  state.payments = payments.data.map(p => ({
    id: p.id, loanId: p.loan_id, owner: p.owner_id, registeredBy: p.registered_by,
    date: p.paid_at, amount: num(p.amount), mora: num(p.mora_part),
    interest: num(p.interest_part), capital: num(p.capital_part),
    receipt: p.receipt_number, voided: p.voided
  }));
  state.approvals = approvals.data.map(a => ({
    id: a.id, owner: a.owner_id, type: a.type, loanId: a.loan_id, title: a.title,
    detail: a.detail || "", preparedBy: a.prepared_by, verified: a.verified_by,
    status: a.status, date: String(a.created_at).slice(0, 10)
  }));
  state.audit = audit.data.map(a => ({
    id: a.id, date: String(a.created_at).slice(0, 10), actor: a.actor_id,
    action: a.action, detail: a.detail || ""
  }));
  return profiles.data.some(p => p.id === currentUser);
}
async function refresh(goTab) {
  try {
    await loadData();
    if (goTab) tab = goTab;
    render();
  } catch (e) { fail("No se pudieron cargar los datos", e); }
}
async function writeAudit(action, detail) {
  const { error } = await sb.from("audit_log")
    .insert({ actor_id: currentUser, action, detail: detail || null });
  if (error) console.warn("audit_log:", error.message);
}

/* Chat del equipo: notas locales de este móvil (no son datos de la empresa). */
function loadChat() {
  try { return JSON.parse(localStorage.getItem("pc_chat_" + currentUser)) || []; }
  catch (e) { return []; }
}
function saveChat() {
  try { localStorage.setItem("pc_chat_" + currentUser, JSON.stringify(state.chat.slice(-60))); }
  catch (e) { /* sin almacenamiento local */ }
}

/* ---------- Reglas de negocio ---------- */
function clientLimit(client) { return LADDER[Math.min(client.completed || 0, LADDER.length - 1)]; }
function activeLoanOfClient(clientId) {
  return state.loans.find(l => l.clientId === clientId && (l.status === "activo" || l.status === "pendiente"));
}
function monthlyInterest(loan) {
  const base = loan.method === "fijo" ? loan.principal : loan.balance;
  return Math.round(base * loan.rate / 100);
}
function moraDue(loan) {
  if (loan.modality !== "nueva" || loan.status !== "activo") return 0;
  const late = daysBetween(loan.nextDue, today());
  if (late <= 3) return 0; // 3 días de gracia
  const weeks = Math.ceil((late - 3) / 7);
  return Math.max(0, Math.min(500, weeks * 50) - (loan.moraPaid || 0) - (loan.moraForgiven || 0));
}
function guaranteeRequirement(amount) {
  if (amount <= 5000) return { level: "RD$5,000", text: "Dos papeles firmados + foto de cédula + referencias. Sin fiador.", needs: [] };
  if (amount <= 15000) return { level: "RD$10,000–15,000", text: "Dos papeles + reporte de crédito en vivo. Fiador/garantía solo si Vera marca amarillo.", needs: ["reporte"] };
  if (amount <= 25000) return { level: "RD$20,000–25,000", text: "Fiador solidario obligatorio firmando en el papel, o garantía en mano.", needs: ["fiador_o_garantia"] };
  return { level: "Más de RD$25,000", text: "Solo con garantía real en mano o notario. Si no, bajar el monto o no prestar.", needs: ["garantia_real"] };
}
function ownerStats(owner) {
  const loans = state.loans.filter(l => l.owner === owner && l.status === "activo");
  const inStreet = loans.reduce((s, l) => s + l.balance, 0);
  const pays = state.payments.filter(p => p.owner === owner && !p.voided);
  const capitalRecovered = pays.reduce((s, p) => s + p.capital, 0);
  const interestCollected = pays.reduce((s, p) => s + p.interest, 0);
  const totalCapital = inStreet + cashOf(owner).available;
  const reserve = Math.round(totalCapital * 0.10);
  const lendable = Math.max(0, cashOf(owner).available - reserve);
  const overdue = loans.filter(l => daysBetween(l.nextDue, today()) > 3);
  return { loans, inStreet, capitalRecovered, interestCollected, totalCapital, reserve, lendable, overdue };
}
function nextReceipt() {
  let max = 0;
  for (const p of state.payments) {
    const m = /^PC-(\d+)$/.exec(p.receipt || "");
    if (m) max = Math.max(max, Number(m[1]));
  }
  return "PC-" + String(max + 1).padStart(4, "0");
}

/* ---------- Vistas ---------- */
const view = document.getElementById("view");
function trafficPill(t) {
  const map = { verde: ["green", "🟢 Verde"], amarillo: ["amber", "🟡 Amarillo"], rojo: ["red", "🔴 Rojo"] };
  const m = map[t] || map.amarillo;
  return `<span class="pill ${m[0]}">${m[1]}</span>`;
}
function loanCard(l, showPay) {
  const c = clientById(l.clientId);
  const mora = moraDue(l);
  const late = daysBetween(l.nextDue, today());
  const paidPct = l.principal ? Math.round((1 - l.balance / l.principal) * 100) : 0;
  return `<div class="item">
    <div class="row between"><span class="title">${esc(c ? c.name : "?")}</span>
      <span class="pill ${l.owner === currentUser ? "green" : ""}">Capital de ${esc(ownerName(l.owner))}</span></div>
    <p class="small muted">${l.modality === "vieja" ? "Modalidad vieja · sin cuota fija · sin mora" : `Modalidad nueva · ${l.term} meses`} ·
      interés ${l.rate}% mensual ${l.method === "fijo" ? "fijo" : "sobre capital restante"} · ${esc(l.status)}${l.guarantor ? ` · fiador: ${esc(l.guarantor)}` : ""}</p>
    <div class="progress"><i style="width:${paidPct}%"></i></div>
    <table>
      <tr><td>Saldo capital</td><td><b>${money(l.balance)}</b> de ${money(l.principal)}</td></tr>
      <tr><td>Interés pendiente</td><td>${money(l.interestPending)}</td></tr>
      ${l.modality === "nueva" ? `<tr><td>Mora (RD$50/sem, gracia 3d, tope RD$500)</td><td class="${mora ? "amber" : ""}">${money(mora)}</td></tr>` : ""}
      <tr><td>${l.modality === "vieja" ? "Próximo interés" : "Próxima cuota"}</td>
          <td class="${late > 3 ? "red" : ""}">${fmtDate(l.nextDue)}${late > 0 && l.status === "activo" ? ` · ${late} día(s) de atraso` : ""}</td></tr>
    </table>
    ${showPay && l.status === "activo" ? `<div class="row" style="margin-top:10px">
      <button class="btn primary small" onclick="payForm('${l.id}')">Registrar pago</button>
      <button class="btn small" onclick="reminder('${l.id}')">Mensaje de Rosa</button>
      ${mora > 0 && l.owner === currentUser ? `<button class="btn ghost small" onclick="forgiveMora('${l.id}')">Perdonar mora</button>` : ""}
    </div>` : ""}
  </div>`;
}

function renderOficina() {
  const s = ownerStats(currentUser);
  const other = otherOwnerId();
  const pending = state.approvals.filter(a => a.owner === currentUser && a.status === "pendiente").length;
  const dueToday = state.loans.filter(l => l.status === "activo" && daysBetween(l.nextDue, today()) >= 0);
  view.innerHTML = `
    <h1>Oficina de ${esc(ownerName(currentUser))} 🦝</h1>
    <p class="muted small">Lumen, gerente general: «Esto es lo tuyo.${other ? ` Lo de ${esc(ownerName(other))} va en su caja; en Cobros se ayudan.` : ""}»</p>
    <div class="kpis">
      <div class="kpi"><div class="label">Capital en la calle (tuyo)</div><div class="value">${money(s.inStreet)}</div><div class="sub">${s.loans.length} préstamo(s) activo(s)</div></div>
      <div class="kpi"><div class="label">Disponible para prestar</div><div class="value green">${money(s.lendable)}</div><div class="sub">Caja ${money(cashOf(currentUser).available)} − reserva 10% ${money(s.reserve)}</div></div>
      <div class="kpi"><div class="label">Capital recuperado</div><div class="value">${money(s.capitalRecovered)}</div><div class="sub">Vuelve completo a tu empresa</div></div>
      <div class="kpi"><div class="label">Interés cobrado</div><div class="value">${money(s.interestCollected)}</div><div class="sub">Mitad capital · mitad personal (${money(cashOf(currentUser).personal)})</div></div>
    </div>
    ${pending ? `<div class="card alert"><b>✅ ${pending} aprobación(es) esperando tu sí</b>
      <p class="small muted">Lotes 8:00 a. m. y 9:00 p. m. Nada se ejecuta sin tu aprobación.</p>
      <button class="btn primary small" onclick="go('aprobaciones')">Revisar lote</button></div>` : ""}
    ${s.overdue.length ? `<div class="card alert"><b>⚠️ ${s.overdue.length} atraso(s) tuyo(s)</b>
      <p class="small muted">Rosa preparó recordatorios amables. Sin presión tuya.</p>
      <button class="btn small" onclick="go('cobros')">Ver cobros</button></div>` : ""}
    <h2>Cobros de hoy y vencidos (los dos, para ayudarse)</h2>
    <div class="list">${dueToday.length ? dueToday.map(l => loanCard(l, true)).join("") : `<div class="empty">Nada vence hoy. Paz mental. 🌿</div>`}</div>
    ${other ? `<div class="card"><b>La otra caja, en resumen</b>
      <p class="small muted">${esc(ownerName(other))}: ${money(ownerStats(other).inStreet)} en la calle · ${ownerStats(other).loans.length} activo(s). Su detalle de ganancias es solo suyo.</p></div>` : ""}
    <div class="row"><button class="btn small" onclick="refresh()">↻ Actualizar datos</button></div>
    <p class="small muted">Datos reales sincronizados entre los dos móviles vía Supabase.</p>`;
}

function renderAprobaciones() {
  const mine = state.approvals.filter(a => a.owner === currentUser);
  const pending = mine.filter(a => a.status === "pendiente");
  const done = mine.filter(a => a.status !== "pendiente").slice(0, 8);
  view.innerHTML = `<h1>Aprobaciones de ${esc(ownerName(currentUser))}</h1>
    <p class="muted small">Lotes 8:00 a. m. y 9:00 p. m. Cada tarjeta: quién preparó, qué verificó Lumen. Solo apruebas lo de tu capital.</p>
    <div class="list">${pending.length ? pending.map(a => `<div class="item">
      <div class="row between"><span class="title">${esc(a.title)}</span><span class="pill amber">Pendiente</span></div>
      <p class="small">${esc(a.detail)}</p>
      <p class="small muted">Preparó: ${esc(a.preparedBy)} · verificó ${esc(a.verified)} · ${fmtDate(a.date)}</p>
      <div class="row">
        <button class="btn primary small" onclick="decideApproval('${a.id}','aprobada')">Aprobar</button>
        <button class="btn danger small" onclick="decideApproval('${a.id}','rechazada')">Rechazar</button>
        <button class="btn ghost small" onclick="decideApproval('${a.id}','cambiar')">Cambiar</button>
      </div></div>`).join("") : `<div class="empty">Lote vacío. Nada espera tu sí. ✅</div>`}</div>
    ${done.length ? `<h2>Historial reciente</h2><div class="list">${done.map(a => `<div class="item">
      <span class="title">${esc(a.title)}</span> <span class="pill ${a.status === "aprobada" ? "green" : a.status === "cambiar" ? "amber" : "red"}">${esc(a.status)}</span>
      <p class="small muted">${fmtDate(a.date)} · preparó ${esc(a.preparedBy)}</p></div>`).join("")}</div>` : ""}`;
}

function renderClientes() {
  view.innerHTML = `<div class="row between"><h1>Clientes</h1>
    <button class="btn primary small" onclick="clientForm()">+ Cliente</button></div>
    <p class="muted small">Expediente de Pepe · semáforo de Vera · escalera de confianza. Historial compartido entre los dos.</p>
    <div class="list">${state.clients.length ? state.clients.map(c => {
      const active = activeLoanOfClient(c.id);
      return `<div class="item">
        <div class="row between"><span class="title">${esc(c.name)}</span>${trafficPill(c.traffic)}</div>
        <p class="small muted">${esc(c.phone)} · ${esc(c.address || "")}</p>
        <p class="small">Escalera: límite <b>${money(clientLimit(c))}</b> · préstamos saldados: ${c.completed || 0}
        ${active ? `<br><span class="amber">Deuda ${esc(active.status)} con ${esc(ownerName(active.owner))}: ${money(active.balance)} — no puede deberle al otro.</span>` : `<br><span class="green">Sin deuda activa.</span>`}</p>
        <div class="row"><button class="btn small" onclick="loanForm('${c.id}')">Nuevo préstamo</button></div>
      </div>`; }).join("") : `<div class="empty">Aún no hay clientes. Pepe abre el primer expediente con «+ Cliente». 🗂️</div>`}</div>`;
}

function renderPrestamos() {
  const mine = state.loans.filter(l => l.owner === currentUser);
  const others = state.loans.filter(l => l.owner !== currentUser);
  const other = otherOwnerId();
  view.innerHTML = `<div class="row between"><h1>Préstamos</h1>
    <button class="btn primary small" onclick="loanForm()">+ Préstamo</button></div>
    <p class="muted small">Solo se presta del capital recuperado. Sin capital disponible (tras la reserva), no hay préstamo nuevo.</p>
    <h2>Con tu capital</h2>
    <div class="list">${mine.length ? mine.map(l => loanCard(l, true)).join("") : `<div class="empty">Sin préstamos tuyos todavía.</div>`}</div>
    ${other ? `<h2>Con capital de ${esc(ownerName(other))} <span class="small muted">(puedes ayudar en Cobros)</span></h2>
    <div class="list">${others.length ? others.map(l => loanCard(l, true)).join("") : `<div class="empty">Sin préstamos del otro todavía.</div>`}</div>` : ""}`;
}

function renderCobros() {
  let loans = state.loans.filter(l => l.status === "activo");
  if (cobrosFilter === "mios") loans = loans.filter(l => l.owner === currentUser);
  loans.sort((a, b) => daysBetween(b.nextDue, today()) - daysBetween(a.nextDue, today()));
  view.innerHTML = `<h1>Cobros — Rosa 📅</h1>
    <p class="muted small">Aquí se ayudan: cualquiera registra el pago del otro y queda anotado quién lo hizo. El dinero entra a la caja del dueño del préstamo.</p>
    <div class="seg">
      <button class="${cobrosFilter === "todos" ? "active" : ""}" onclick="cobrosFilter='todos';render()">Los dos</button>
      <button class="${cobrosFilter === "mios" ? "active" : ""}" onclick="cobrosFilter='mios';render()">Solo míos</button>
    </div>
    <div class="list">${loans.length ? loans.map(l => loanCard(l, true)).join("") : `<div class="empty">Sin cobros activos.</div>`}</div>`;
}

function renderCaja() {
  const owner = cajaOwner || currentUser;
  const other = otherOwnerId();
  const s = ownerStats(owner);
  const isMine = owner === currentUser;
  const pays = isMine ? state.payments.filter(p => p.owner === owner).slice().reverse() : [];
  view.innerHTML = `<h1>Caja — Clara 🧾</h1>
    <div class="seg">
      <button class="${isMine ? "active" : ""}" onclick="cajaOwner='${currentUser}';render()">Mi caja</button>
      ${other ? `<button class="${!isMine ? "active" : ""}" onclick="cajaOwner='${other}';render()">Caja de ${esc(ownerName(other))}</button>` : ""}
    </div>
    ${!isMine ? `<div class="card"><b>Resumen de la caja de ${esc(ownerName(owner))}</b>
      <p class="small muted">Capital en la calle: ${money(s.inStreet)} · ${s.loans.length} préstamo(s) activo(s).
      El detalle de su caja y ganancias es privado; en Cobros sí puedes ayudarle a registrar pagos.</p></div>` : `
    <div class="kpis">
      <div class="kpi"><div class="label">En caja</div><div class="value">${money(cashOf(owner).available)}</div></div>
      <div class="kpi"><div class="label">Reserva 10% (no se presta)</div><div class="value amber">${money(s.reserve)}</div><div class="sub">Sobre capital total ${money(s.totalCapital)}</div></div>
      <div class="kpi"><div class="label">Disponible para prestar</div><div class="value green">${money(s.lendable)}</div></div>
      <div class="kpi"><div class="label">Parte personal acumulada</div><div class="value">${money(cashOf(owner).personal)}</div><div class="sub">Mitad del interés cobrado</div></div>
      <div class="kpi"><div class="label">Capital en la calle</div><div class="value">${money(s.inStreet)}</div></div>
      <div class="kpi"><div class="label">Capital recuperado</div><div class="value">${money(s.capitalRecovered)}</div><div class="sub">Interés cobrado ${money(s.interestCollected)}</div></div>
    </div>
    <div class="card"><b>Capital recuperado en tu caja</b>
      <p class="small muted">Ajusta aquí el dinero real que tienes disponible para prestar (capital que ya recuperaste).
      Clara lo usa con la reserva del 10% para decirte cuánto puedes prestar. Queda registrado en auditoría.</p>
      <form onsubmit="return adjustCash(event)">
        <label class="field">En caja ahora (RD$)
          <input name="amount" type="number" min="0" step="1" value="${Math.round(cashOf(owner).available)}" required></label>
        <label class="field">Motivo<input name="reason" placeholder="Ej.: capital recuperado al cargar la cartera" required></label>
        <button class="btn primary">Guardar ajuste de caja</button>
      </form></div>
    <h2>Pagos y recibos</h2>
    <div class="list">${pays.length ? pays.map(p => {
      const l = loanById(p.loanId); const c = l ? clientById(l.clientId) : null;
      return `<div class="item"><div class="row between"><span class="title">${money(p.amount)} — ${esc(c ? c.name : "?")}</span>
        <span class="pill">${esc(p.receipt)}</span></div>
        <p class="small muted">${fmtDate(p.date)} · registró ${esc(ownerName(p.registeredBy))}${p.voided ? " · ANULADO" : ""}</p>
        <p class="small">Capital ${money(p.capital)} · Interés ${money(p.interest)} (mitad capital / mitad personal) · Mora ${money(p.mora)}</p>
        <button class="btn small" onclick="showReceipt('${p.id}')">Ver recibo</button></div>`;
    }).join("") : `<div class="empty">Sin pagos todavía.</div>`}</div>`}`;
}

const TEAM = [
  ["🦝", "Lumen — Gerente General", "Verifico todo y presento los lotes de 8:00 a. m. y 9:00 p. m."],
  ["🔎", "Vera — Analista", "Investigo clientes y entrego semáforo verde, amarillo o rojo."],
  ["📄", "Norma — Contratos", "Preparo los dos papeles. Sin firma, no se entrega dinero."],
  ["💬", "Rosa — Cobros", "Recordatorios amables y graduales. Tú nunca persigues a nadie."],
  ["🧾", "Clara — Pagos y recibos", "Reparto cada pago: capital, interés y mora. Dos cajas separadas."],
  ["🗂️", "Pepe — Secretario", "Expediente de cada cliente: datos, referencias, firmas y garantías."]
];
function teamMessages() {
  const s = ownerStats(currentUser);
  const pending = state.approvals.filter(a => a.owner === currentUser && a.status === "pendiente").length;
  const msgs = [
    ["🦝", "Lumen", `${ownerName(currentUser)}: tienes ${money(s.lendable)} disponible para prestar tras la reserva, y ${pending} aprobación(es) en tu lote.`],
    ["💬", "Rosa", s.overdue.length ? `Tienes ${s.overdue.length} atraso(s). Revisa Cobros y aprueba los recordatorios amables.` : "Sin atrasos graves hoy. Los recordatorios van suaves, como acordamos."],
    ["🧾", "Clara", `Tu caja: ${money(cashOf(currentUser).available)}. Reserva 10%: ${money(s.reserve)}. Tu parte personal acumulada: ${money(cashOf(currentUser).personal)}.`],
    ["🔎", "Vera", "Cliente nuevo empieza en RD$5,000. Desde RD$10,000 pido ver el reporte de crédito en vivo."],
    ["📄", "Norma", "Máximo dos papeles hasta RD$25,000. Desde RD$20,000, fiador solidario o garantía en mano."],
    ["🗂️", "Pepe", `Tengo ${state.clients.length} expediente(s) guardados. Un cliente no puede deberle a los dos a la vez.`]
  ];
  return msgs.concat(state.chat.map(m => m.me ? ["🙂", ownerName(currentUser), m.text, true] : [m.icon, m.name, m.text]));
}
function renderEquipo() {
  view.innerHTML = `<h1>Equipo</h1>
    <div class="list">${TEAM.map(t => `<div class="item"><span class="title">${t[0]} ${t[1]}</span>
      <p class="small muted">${t[2]}</p></div>`).join("")}</div>
    <h2>Chat de la oficina</h2>
    <div class="chat">${teamMessages().map(m => `<div class="msg ${m[3] ? "me" : ""}">
      <div class="who">${m[0]}</div><div class="bubble"><div class="name">${esc(m[1])}</div>${esc(m[2])}</div></div>`).join("")}</div>
    <form class="chat-form" onsubmit="return sendChat(event)">
      <input id="chat-input" placeholder="Pregunta: caja, cobros, aprobaciones…" autocomplete="off">
      <button class="btn primary">Enviar</button>
    </form>
    ${state.audit.length ? `<h2>Actividad reciente (auditoría)</h2>
    <div class="list">${state.audit.slice(0, 10).map(a => `<div class="item">
      <span class="title">${esc(a.action)}</span>
      <p class="small muted">${esc(ownerName(a.actor))} · ${fmtDate(a.date)}${a.detail ? " · " + esc(a.detail) : ""}</p></div>`).join("")}</div>` : ""}`;
}

function renderReglamento() {
  const rules = [
    ["Filtro principal", "Cada regla protege tu bien económico y tu paz mental a la vez."],
    ["Dos dueños, dos cajas", "Mapache y Abismel prestan cada uno con su capital. Se ayudan en Cobros; nadie aprueba ni saca dinero de la caja del otro sin su sí registrado. Préstamo entre socios se anota con monto y fecha."],
    ["Una sola deuda por cliente", "Nunca dos préstamos a la vez, ni uno con cada dueño."],
    ["Escalera de confianza", "Cliente nuevo máximo RD$5,000 → 10,000 → 15,000 → 20,000 → 25,000 según pague bien y completo. Nadie sube debiendo."],
    ["Dos papeles, sin notario hasta RD$25,000", "Solicitud/autorización + contrato-pagaré. Quien no firma ni acepta las reglas, puede ir con otro prestamista."],
    ["Garantía por niveles", "RD$5,000: papeles + cédula + referencias. RD$10,000–15,000: + reporte en vivo. RD$20,000–25,000: fiador solidario o garantía. Más de RD$25,000: garantía real en mano o notario."],
    ["Interés según el cliente", "Fijo o sobre capital restante, porcentaje acomodado al caso, escrito en los papeles y sin cambios a mitad del préstamo."],
    ["Mora suave", "RD$50 por semana de atraso, 3 días de gracia, tope RD$500 por cuota, perdonable por el dueño. Solo préstamos nuevos; la modalidad vieja no recibe mora."],
    ["Capital que rota", "Sin dinero fresco por ahora: solo se presta del capital recuperado. Todo el capital devuelto vuelve a la empresa. Reserva del 10% que no se presta."],
    ["Interés partido", "Del interés cobrado, mitad aumenta el capital del dueño y mitad es para su uso personal."],
    ["Aprobaciones", "Todo necesita el sí del dueño del capital, en lotes 8:00 a. m. y 9:00 p. m. Fuera del lote solo urgencias de dinero. Cierre mensual el día 1."],
    ["Modalidades", "Vieja: sin cuota fija, interés mensual, abonos según podían, sin mora. Nueva: cuotas a plazo definido. Conviven sin migración forzada."],
    ["Honestidad legal", "Dos papeles privados prueban la deuda, sin la fuerza ejecutoria inmediata de un pagaré notarial. Prestar solo capital propio; nunca captar ahorros de terceros."]
  ];
  view.innerHTML = `<h1>Reglamento 📜</h1>
    <p class="muted small">La empresa no se sale de aquí sin aprobación del dueño.</p>
    <div class="list">${rules.map(r => `<div class="item"><span class="title">${r[0]}</span><p class="small muted">${r[1]}</p></div>`).join("")}</div>
    <div class="card"><b>Tu sesión</b>
      <p class="small muted">Entras como ${esc(ownerName(currentUser))}. Los datos viven en Supabase y se sincronizan entre los dos móviles.</p>
      <div class="row">
        <button class="btn small" onclick="refresh()">↻ Actualizar datos</button>
        <button class="btn danger small" onclick="signOut()">Cerrar sesión</button>
      </div></div>`;
}

function render() {
  document.querySelectorAll(".tab").forEach(b => b.classList.toggle("active", b.dataset.tab === tab));
  const pending = state.approvals.filter(a => a.owner === currentUser && a.status === "pendiente").length;
  const badge = document.getElementById("badge-aprob");
  badge.textContent = pending; badge.classList.toggle("hidden", !pending);
  document.getElementById("user-chip").textContent = "👤 " + ownerName(currentUser) + " · salir";
  ({ oficina: renderOficina, aprobaciones: renderAprobaciones, clientes: renderClientes,
     prestamos: renderPrestamos, cobros: renderCobros, caja: renderCaja,
     equipo: renderEquipo, reglamento: renderReglamento })[tab]();
  window.scrollTo(0, 0);
}
function go(t) { tab = t; render(); }

/* ---------- Acciones (escrituras reales) ---------- */
async function decideApproval(id, decision) {
  const a = state.approvals.find(x => x.id === id);
  if (!a || a.owner !== currentUser) return toast("Solo el dueño del capital aprueba lo suyo.");
  if (busy) return; busy = true;
  try {
    const rpc = await sb.rpc("decide_approval", { p_approval_id: id, p_decision: decision });
    if (rpc.error && !rpcMissing(rpc.error)) throw rpc.error;
    if (rpc.error) { // respaldo directo (RLS: solo tu capital)
      const upd = await sb.from("approvals")
        .update({ status: decision, decided_at: new Date().toISOString() }).eq("id", id).select();
      if (upd.error) throw upd.error;
      if (!upd.data.length) throw new Error("RLS no permitió decidir esta aprobación");
      if (a.type === "prestamo" && a.loanId) {
        const l = loanById(a.loanId);
        if (l && decision === "aprobada") {
          if (cashOf(currentUser).available < l.principal)
            throw new Error("Tu caja no cubre el desembolso; ajusta tu caja primero");
          const lu = await sb.from("loans").update({ status: "activo" }).eq("id", l.id).select();
          if (lu.error) throw lu.error;
          const pu = await sb.from("profiles")
            .update({ cash_available: cashOf(currentUser).available - l.principal })
            .eq("id", currentUser).select();
          if (pu.error) throw pu.error;
        } else if (l && decision === "rechazada") {
          const lu = await sb.from("loans").update({ status: "rechazado" }).eq("id", l.id).select();
          if (lu.error) throw lu.error;
        }
      }
      await writeAudit(`${decision === "aprobada" ? "Aprobó" : decision === "rechazada" ? "Rechazó" : "Pidió cambiar"}: ${a.title}`, "");
    }
    await refresh();
    toast(decision === "aprobada" ? "Aprobado y registrado ✅"
      : decision === "rechazada" ? "Rechazado y registrado"
      : "Anotado: Lumen lo ajusta y vuelve en el próximo lote.");
  } catch (e) { fail("No se pudo decidir", e); }
  busy = false;
}

function clientForm() {
  openModal(`<h2>Nuevo cliente — expediente de Pepe</h2>
    <form onsubmit="return saveClient(event)">
      <label class="field">Nombre completo<input name="name" required></label>
      <label class="field">Teléfono / WhatsApp<input name="phone" required inputmode="tel"></label>
      <label class="field">Dirección<input name="address"></label>
      <label class="field">Referencias<input name="refs" placeholder="Nombre y teléfono"></label>
      <label class="field">Semáforo de Vera
        <select name="traffic"><option value="verde">🟢 Verde</option>
        <option value="amarillo" selected>🟡 Amarillo (sin verificar)</option>
        <option value="rojo">🔴 Rojo</option></select></label>
      <p class="small muted">Cliente nuevo empieza en máximo RD$5,000. Se guarda solo fecha y conclusión de la verificación de crédito, nunca su clave.</p>
      <button class="btn primary big">Guardar cliente</button>
    </form>`);
}
async function saveClient(ev) {
  ev.preventDefault();
  if (busy) return false; busy = true;
  const f = new FormData(ev.target);
  try {
    const { data, error } = await sb.from("clients").insert({
      full_name: f.get("name").trim(), phone: f.get("phone").trim(),
      address: f.get("address").trim() || null,
      references_text: f.get("refs").trim() || null,
      traffic_light: f.get("traffic"), created_by: currentUser
    }).select().single();
    if (error) throw error;
    await writeAudit("Pepe abrió expediente", data.full_name);
    closeModal(); await refresh("clientes"); toast("Cliente guardado 🗂️");
  } catch (e) { fail("No se pudo guardar el cliente", e); }
  busy = false;
  return false;
}

function loanForm(clientId) {
  if (!state.clients.length) return toast("Primero registra un cliente en Clientes. 🗂️");
  const options = state.clients.map(c =>
    `<option value="${c.id}" ${c.id === clientId ? "selected" : ""}>${esc(c.name)} — límite ${money(clientLimit(c))}</option>`).join("");
  openModal(`<h2>Nuevo préstamo con tu capital</h2>
    <p class="small muted">Dueño del capital: <b>${esc(ownerName(currentUser))}</b>. Queda pendiente de tu aprobación en el lote; Norma prepara los dos papeles y sin firma no se entrega.</p>
    <form onsubmit="return saveLoan(event)">
      <label class="field">Cliente<select name="clientId" required onchange="loanWarnings(this.form)">${options}</select></label>
      <label class="field">Monto (RD$)<input name="amount" type="number" min="500" step="100" required oninput="loanWarnings(this.form)"></label>
      <div id="loan-warnings"></div>
      <label class="field">Modalidad
        <select name="modality"><option value="nueva">Nueva — cuotas a plazo</option>
        <option value="vieja">Vieja — interés mensual, abonos según pueda, sin mora</option></select></label>
      <label class="field">Plazo (meses, modalidad nueva)<input name="term" type="number" min="1" max="24" value="3"></label>
      <label class="field">Interés mensual % (según cliente)<input name="rate" type="number" min="0" max="50" step="0.5" value="10" required></label>
      <label class="field">Método de interés
        <select name="method"><option value="restante">Sobre capital restante</option>
        <option value="fijo">Fijo sobre monto inicial</option></select></label>
      <label class="field">Garantía / respaldo
        <select name="guarantee">
          <option value="papeles">Dos papeles + foto de cédula + referencias</option>
          <option value="reporte">Lo anterior + reporte de crédito en vivo</option>
          <option value="fiador">Fiador solidario firmando</option>
          <option value="garantia_mano">Garantía en mano</option>
          <option value="garantia_real">Garantía real en mano / notario</option>
        </select></label>
      <label class="field">Nombre del fiador (si aplica)<input name="guarantor"></label>
      <label class="checkline"><input type="checkbox" name="signed" required>
        <span>El cliente acepta firmar los dos papeles y las reglas. Si no, bien puede ir con otro prestamista.</span></label>
      <button class="btn primary big">Enviar a aprobación</button>
    </form>`);
}
function loanWarnings(form) {
  const amount = Number(form.amount.value) || 0;
  const c = clientById(form.clientId.value);
  const s = ownerStats(currentUser);
  const req = guaranteeRequirement(amount);
  let html = "";
  if (amount > 0) html += `<div class="card ${req.needs.length ? "alert" : "good"} small"><b>Garantía ${req.level}:</b> ${req.text}</div>`;
  if (c && amount > clientLimit(c)) html += `<div class="card alert small">⚠️ Supera su escalera (${money(clientLimit(c))}). Solo con garantía real en mano y tu aprobación consciente como excepción.</div>`;
  if (amount > s.lendable) html += `<div class="card alert small">⚠️ Supera tu disponible tras reserva (${money(s.lendable)}). Regla: solo se presta del capital recuperado. Ajusta tu caja en Caja si ya recuperaste más.</div>`;
  if (c && activeLoanOfClient(c.id)) html += `<div class="card alert small">⛔ Ya tiene deuda activa con ${esc(ownerName(activeLoanOfClient(c.id).owner))}. Una sola deuda por cliente.</div>`;
  document.getElementById("loan-warnings").innerHTML = html;
}
async function saveLoan(ev) {
  ev.preventDefault();
  if (busy) return false;
  const f = new FormData(ev.target);
  const client = clientById(f.get("clientId"));
  const amount = Number(f.get("amount"));
  const guarantee = f.get("guarantee");
  const req = guaranteeRequirement(amount);
  const active = activeLoanOfClient(client.id);
  if (active) { toast(`⛔ Ya debe a ${ownerName(active.owner)}. Una sola deuda activa.`); return false; }
  if (amount > clientLimit(client) && guarantee !== "garantia_real") { toast("⛔ Supera su escalera sin garantía real en mano."); return false; }
  if (req.needs.includes("fiador_o_garantia") && !["fiador", "garantia_mano", "garantia_real"].includes(guarantee)) {
    toast("⛔ Desde RD$20,000: fiador solidario o garantía en mano."); return false;
  }
  if (req.needs.includes("garantia_real") && guarantee !== "garantia_real") {
    toast("⛔ Más de RD$25,000 solo con garantía real en mano o notario."); return false;
  }
  if (amount > ownerStats(currentUser).lendable) {
    toast(`⛔ Solo tienes ${money(ownerStats(currentUser).lendable)} disponible tras la reserva.`); return false;
  }
  busy = true;
  const modality = f.get("modality");
  const loanRow = {
    client_id: client.id, owner_id: currentUser, modality,
    principal: amount, balance_capital: amount,
    rate_monthly: Number(f.get("rate")), interest_method: f.get("method"),
    term_months: modality === "nueva" ? (Number(f.get("term")) || 3) : null,
    start_date: today(), next_due_date: addMonths(today(), 1),
    guarantee_type: guarantee, guarantor_name: (f.get("guarantor") || "").trim() || null,
    signed_papers: true, status: "pendiente"
  };
  loanRow.interest_pending = Math.round(amount * loanRow.rate_monthly / 100);
  const title = `Préstamo ${money(amount)} a ${client.name}`;
  const detail = `${modality === "vieja" ? "Modalidad vieja" : `Modalidad nueva, ${loanRow.term_months} meses`} · interés ${loanRow.rate_monthly}% mensual ${loanRow.interest_method === "fijo" ? "fijo" : "sobre capital restante"} · garantía: ${guarantee}. Interés mensual aprox. ${money(loanRow.interest_pending)}.`;
  try {
    const rpc = await sb.rpc("create_loan_request", {
      p_client_id: loanRow.client_id, p_modality: modality, p_principal: amount,
      p_rate_monthly: loanRow.rate_monthly, p_interest_method: loanRow.interest_method,
      p_term_months: loanRow.term_months, p_next_due_date: loanRow.next_due_date,
      p_guarantee_type: guarantee, p_guarantor_name: loanRow.guarantor_name,
      p_interest_pending: loanRow.interest_pending, p_title: title, p_detail: detail
    });
    if (rpc.error && !rpcMissing(rpc.error)) throw rpc.error;
    if (rpc.error) { // respaldo directo
      const ins = await sb.from("loans").insert(loanRow).select().single();
      if (ins.error) throw ins.error;
      const ap = await sb.from("approvals").insert({
        owner_id: currentUser, type: "prestamo", loan_id: ins.data.id, title, detail,
        prepared_by: "Vera + Norma", verified_by: "Lumen verificó escalera, garantía y capital disponible"
      });
      if (ap.error) throw ap.error;
      await writeAudit("Solicitud de préstamo creada", `${client.name} ${money(amount)}`);
    }
    closeModal(); await refresh("aprobaciones"); toast("En tu lote de aprobación ✅");
  } catch (e) {
    fail(e && e.code === "23505" ? "⛔ Ese cliente ya tiene una deuda activa" : "No se pudo crear el préstamo", e);
  }
  busy = false;
  return false;
}

function payForm(loanId) {
  const l = loanById(loanId); const c = clientById(l.clientId);
  const mora = moraDue(l);
  const suggested = mora + l.interestPending + (l.modality === "nueva" && l.term ? Math.ceil(l.principal / l.term) : 0);
  openModal(`<h2>Registrar pago — Clara 🧾</h2>
    <p class="small muted">${esc(c.name)} · capital de ${esc(ownerName(l.owner))}${l.owner !== currentUser ? ` · registras tú ayudando en Cobros` : ""}</p>
    <table>
      <tr><td>Mora debida</td><td>${money(mora)}</td></tr>
      <tr><td>Interés pendiente</td><td>${money(l.interestPending)}</td></tr>
      <tr><td>Saldo capital</td><td>${money(l.balance)}</td></tr>
    </table>
    <form onsubmit="return savePayment(event,'${l.id}')">
      <label class="field">Monto recibido (RD$)
        <input name="amount" type="number" min="1" step="1" value="${suggested || ""}" required oninput="paySplit('${l.id}', this.value)"></label>
      <div id="pay-split" class="card small"></div>
      <p class="small muted">Reparto de Clara: primero mora, luego interés, luego capital. Del interés, mitad a capital y mitad personal de ${esc(ownerName(l.owner))}. Ningún pago se borra: se anula con motivo.</p>
      <button class="btn primary big">Registrar y generar recibo</button>
    </form>`);
  paySplit(loanId, suggested);
}
function splitPayment(l, amount) {
  let rest = Math.max(0, Number(amount) || 0);
  const mora = Math.min(rest, moraDue(l)); rest -= mora;
  const interest = Math.min(rest, l.interestPending); rest -= interest;
  const capital = Math.min(rest, l.balance); rest -= capital;
  return { mora, interest, capital, extra: rest };
}
function paySplit(loanId, amount) {
  const l = loanById(loanId); const s = splitPayment(l, amount);
  const el = document.getElementById("pay-split");
  if (el) el.innerHTML = `<b>Reparto:</b> mora ${money(s.mora)} · interés ${money(s.interest)} · capital ${money(s.capital)}` +
    (s.extra ? `<br><span class="amber">Sobran ${money(s.extra)} sobre la deuda total.</span>` : "");
}
async function savePayment(ev, loanId) {
  ev.preventDefault();
  if (busy) return false;
  const l = loanById(loanId);
  const amount = Number(new FormData(ev.target).get("amount"));
  const s = splitPayment(l, amount);
  if (s.extra > 0) { toast("El monto supera mora + interés + capital."); return false; }
  busy = true;
  try {
    let receipt = nextReceipt();
    let paymentId = null;
    for (let attempt = 0; attempt < 3 && !paymentId; attempt++) {
      const rpc = await sb.rpc("register_payment", {
        p_loan_id: loanId, p_amount: amount, p_mora: s.mora,
        p_interest: s.interest, p_capital: s.capital, p_receipt: receipt
      });
      if (!rpc.error) { paymentId = rpc.data; break; }
      if (rpcMissing(rpc.error)) { paymentId = await directPayment(l, amount, s, receipt); break; }
      if (rpc.error.code === "23505") { await loadData(); receipt = nextReceipt(); continue; }
      throw rpc.error;
    }
    closeModal();
    await refresh();
    const p = state.payments.find(x => x.receipt === receipt);
    if (p) showReceipt(p.id); else toast("Pago registrado ✅");
  } catch (e) { fail("No se pudo registrar el pago", e); }
  busy = false;
  return false;
}
/* Respaldo sin RPC: con RLS, el dueño actualiza préstamo y caja; si registra
   el otro dueño ayudando, el pago queda insertado con registered_by y el
   saldo/caja se ajustan al ejecutar supabase/fase2-rpc.sql (ver README). */
async function directPayment(l, amount, s, receipt) {
  const ins = await sb.from("payments").insert({
    loan_id: l.id, owner_id: l.owner, registered_by: currentUser, paid_at: today(),
    amount, mora_part: s.mora, interest_part: s.interest, capital_part: s.capital,
    receipt_number: receipt
  }).select().single();
  if (ins.error) throw ins.error;
  if (l.owner !== currentUser) {
    toast("Pago registrado ayudando en Cobros. El saldo y la caja del dueño se ajustan con el RPC de fase 2.");
    await writeAudit(`Registró pago ${money(amount)} ayudando en Cobros`, receipt);
    return ins.data.id;
  }
  const newBalance = l.balance - s.capital;
  let newInterest = l.interestPending - s.interest;
  let nextDue = l.nextDue, moraPaid = (l.moraPaid || 0) + s.mora, moraForgiven = l.moraForgiven || 0;
  let status = l.status;
  if (newBalance <= 0 && newInterest <= 0) {
    status = "saldado";
    const c = clientById(l.clientId);
    if (c) await sb.from("clients").update({ loans_completed: (c.completed || 0) + 1 }).eq("id", c.id);
  } else if (newInterest <= 0) {
    nextDue = addMonths(l.nextDue, 1); moraPaid = 0; moraForgiven = 0;
    newInterest = monthlyInterest({ ...l, balance: newBalance });
  }
  const lu = await sb.from("loans").update({
    balance_capital: newBalance, interest_pending: newInterest, next_due_date: nextDue,
    mora_paid: moraPaid, mora_forgiven: moraForgiven, status
  }).eq("id", l.id).select();
  if (lu.error) throw lu.error;
  const pu = await sb.from("profiles").update({
    cash_available: cashOf(currentUser).available + s.capital + s.interest / 2 + s.mora,
    personal_accumulated: cashOf(currentUser).personal + s.interest / 2
  }).eq("id", currentUser).select();
  if (pu.error) throw pu.error;
  await writeAudit(`Registró pago ${money(amount)}`, `${clientById(l.clientId)?.name || ""} · ${receipt}`);
  return ins.data.id;
}
function showReceipt(paymentId) {
  const p = state.payments.find(x => x.id === paymentId);
  if (!p) return;
  const l = loanById(p.loanId); const c = l ? clientById(l.clientId) : null;
  openModal(`<div class="receipt">
      <div class="r-brand">polanco<span>capital</span> PC↗</div>
      <p>Recibo ${esc(p.receipt)} · ${fmtDate(p.date)}</p>
      <p>Recibido de: <b>${esc(c ? c.name : "?")}</b><br>Monto: <b>${money(p.amount)}</b></p>
      <p>Capital ${money(p.capital)} · Interés ${money(p.interest)} · Mora ${money(p.mora)}<br>
      Saldo pendiente: <b>${money(l ? l.balance + l.interestPending : 0)}</b></p>
      <p>Registró: ${esc(ownerName(p.registeredBy))} · Capital de ${esc(ownerName(p.owner))}<br>
      Préstamos claros, sin vueltas. Gracias.</p>
    </div>
    <div class="row" style="margin-top:14px">
      <button class="btn primary grow" onclick="copyReceipt('${p.id}')">Copiar para WhatsApp</button>
      <button class="btn grow" onclick="closeModal()">Cerrar</button>
    </div>`);
}
function copyReceipt(paymentId) {
  const p = state.payments.find(x => x.id === paymentId);
  const l = loanById(p.loanId); const c = clientById(l.clientId);
  const text = `polancocapital PC↗\nRecibo ${p.receipt} · ${fmtDate(p.date)}\nRecibido: ${money(p.amount)} de ${c.name}.\nTu saldo pendiente queda en ${money(l.balance + l.interestPending)}. Gracias.`;
  if (navigator.clipboard) navigator.clipboard.writeText(text).then(() => toast("Recibo copiado 📋"));
  else toast(text);
}
function reminder(loanId) {
  const l = loanById(loanId); const c = clientById(l.clientId);
  const late = daysBetween(l.nextDue, today());
  const cuota = l.interestPending + (l.modality === "nueva" && l.term ? Math.ceil(l.principal / l.term) : 0) + moraDue(l);
  const text = late > 3
    ? `Hola ${c.name}, tu cuota venció el ${fmtDate(l.nextDue)} y tu saldo es ${money(l.balance + l.interestPending + moraDue(l))}. Si tuviste un inconveniente, dime qué día puedes abonar y lo dejamos anotado.`
    : `Hola ${c.name}, te recuerdo que tu cuota de ${money(cuota)} vence el ${fmtDate(l.nextDue)}. Cualquier cosa me avisas. Gracias.`;
  openModal(`<h2>Mensaje de Rosa 💬</h2>
    <div class="card">${esc(text)}</div>
    <p class="small muted">Amable y gradual. Sale tras la aprobación del dueño en su lote.</p>
    <div class="row"><button class="btn primary grow" id="copy-reminder">Copiar mensaje</button>
    <button class="btn grow" onclick="closeModal()">Cerrar</button></div>`);
  document.getElementById("copy-reminder").addEventListener("click", () => {
    if (navigator.clipboard) navigator.clipboard.writeText(text).then(() => toast("Mensaje copiado 📋"));
  });
}
async function forgiveMora(loanId) {
  const l = loanById(loanId);
  if (l.owner !== currentUser) return toast("Solo el dueño perdona la mora de su préstamo.");
  const mora = moraDue(l);
  if (!mora || busy) return;
  busy = true;
  try {
    const rpc = await sb.rpc("forgive_mora", { p_loan_id: loanId, p_amount: mora });
    if (rpc.error && !rpcMissing(rpc.error)) throw rpc.error;
    if (rpc.error) {
      const upd = await sb.from("loans")
        .update({ mora_forgiven: (l.moraForgiven || 0) + mora }).eq("id", loanId).select();
      if (upd.error) throw upd.error;
      if (!upd.data.length) throw new Error("RLS no permitió perdonar esta mora");
      await writeAudit(`Perdonó mora ${money(mora)}`, clientById(l.clientId)?.name || "");
    }
    await refresh();
    toast(`Mora de ${money(mora)} perdonada y registrada 💚`);
  } catch (e) { fail("No se pudo perdonar la mora", e); }
  busy = false;
}
async function adjustCash(ev) {
  ev.preventDefault();
  if (busy) return false; busy = true;
  const f = new FormData(ev.target);
  const amount = Number(f.get("amount"));
  try {
    const upd = await sb.from("profiles")
      .update({ cash_available: amount }).eq("id", currentUser).select();
    if (upd.error) throw upd.error;
    if (!upd.data.length) throw new Error("RLS no permitió ajustar tu caja");
    await writeAudit(`Ajustó su caja a ${money(amount)}`, f.get("reason").trim());
    await refresh("caja");
    toast("Caja actualizada 🧾");
  } catch (e) { fail("No se pudo ajustar la caja", e); }
  busy = false;
  return false;
}
function sendChat(ev) {
  ev.preventDefault();
  const input = document.getElementById("chat-input");
  const text = input.value.trim(); if (!text) return false;
  state.chat.push({ me: true, text });
  const q = text.toLowerCase();
  const s = ownerStats(currentUser);
  let reply = ["🦝", "Lumen", "Anotado. Pregúntame por caja, cobros o aprobaciones y te respondo con los datos reales de la oficina."];
  if (q.includes("caja") || q.includes("capital") || q.includes("disponible"))
    reply = ["🧾", "Clara", `Tu caja tiene ${money(cashOf(currentUser).available)}; tras la reserva del 10% puedes prestar ${money(s.lendable)}. Tu parte personal acumulada: ${money(cashOf(currentUser).personal)}.`];
  else if (q.includes("cobr") || q.includes("atras"))
    reply = ["💬", "Rosa", s.overdue.length ? `Tienes ${s.overdue.length} atraso(s). Revisa Cobros; los recordatorios amables están preparados.` : "Sin atrasos graves. Cobros al día. 🌿"];
  else if (q.includes("aprob"))
    reply = ["🦝", "Lumen", `Tienes ${state.approvals.filter(a => a.owner === currentUser && a.status === "pendiente").length} aprobación(es) esperando tu sí en el lote.`];
  state.chat.push({ icon: reply[0], name: reply[1], text: reply[2] });
  saveChat(); renderEquipo();
  return false;
}

/* ---------- Acceso real (Supabase Auth) ---------- */
const loginEl = document.getElementById("login");
const appEl = document.getElementById("app");
const loginError = document.getElementById("login-error");
const loginLoading = document.getElementById("login-loading");

function showLogin(message) {
  currentUser = null;
  appEl.classList.add("hidden");
  loginEl.classList.remove("hidden");
  loginLoading.classList.add("hidden");
  if (message) loginError.textContent = message;
}
async function enterApp(user) {
  currentUser = user.id;
  loginError.textContent = "";
  loginLoading.classList.remove("hidden");
  try {
    const hasProfile = await loadData();
    if (!hasProfile) {
      showLogin("Tu cuenta existe, pero tu perfil de dueño aún no está creado en la empresa. " +
        "Pide que inserten tu fila en profiles con tu UUID y vuelve a entrar.");
      return;
    }
    cajaOwner = currentUser;
    loginEl.classList.add("hidden");
    appEl.classList.remove("hidden");
    go("oficina");
    toast("Bienvenido/a, " + ownerName(currentUser) + " 🦝");
  } catch (e) {
    showLogin("No se pudieron cargar los datos: " + ((e && e.message) || e));
  } finally {
    loginLoading.classList.add("hidden");
  }
}
async function signOut() {
  try { await sb.auth.signOut(); } catch (e) { /* sesión local se limpia igual */ }
  state = emptyState(); OWNERS = {};
  showLogin("");
  toast("Sesión cerrada. Hasta el próximo lote. 🦝");
}

document.getElementById("login-form").addEventListener("submit", async ev => {
  ev.preventDefault();
  if (!sb) { loginError.textContent = "No cargó Supabase. Revisa tu conexión y recarga."; return; }
  const email = document.getElementById("login-email").value.trim();
  const password = document.getElementById("login-password").value;
  loginError.textContent = "";
  loginLoading.classList.remove("hidden");
  const { data, error } = await sb.auth.signInWithPassword({ email, password });
  loginLoading.classList.add("hidden");
  if (error) {
    loginError.textContent = /invalid login credentials/i.test(error.message)
      ? "Correo o clave incorrectos. Revisa y vuelve a intentar."
      : /email not confirmed/i.test(error.message)
        ? "Tu correo aún no está confirmado. Revisa tu bandeja de entrada."
        : error.message;
    return;
  }
  await enterApp(data.user);
});

document.getElementById("set-password-form").addEventListener("submit", async ev => {
  ev.preventDefault();
  const err = document.getElementById("set-password-error");
  const p1 = document.getElementById("new-password").value;
  const p2 = document.getElementById("new-password-2").value;
  if (p1 !== p2) { err.textContent = "Las claves no coinciden."; return; }
  const { data, error } = await sb.auth.updateUser({ password: p1 });
  if (error) { err.textContent = error.message; return; }
  history.replaceState(null, "", location.pathname);
  document.getElementById("set-password-form").classList.add("hidden");
  document.getElementById("login-form").classList.remove("hidden");
  await enterApp(data.user);
});

document.getElementById("user-chip").addEventListener("click", () => {
  if (confirm("¿Cerrar sesión en este móvil?")) signOut();
});
document.querySelectorAll(".tab").forEach(b => b.addEventListener("click", () => go(b.dataset.tab)));
document.getElementById("modal-close").addEventListener("click", closeModal);
document.getElementById("modal").addEventListener("click", e => { if (e.target.id === "modal") closeModal(); });

(async function init() {
  if (!sb) {
    loginError.textContent = "No cargó la librería de Supabase (CDN). Revisa tu conexión y recarga.";
    return;
  }
  // Enlace de invitación/recuperación: crear la clave propia antes de entrar.
  const hash = new URLSearchParams(location.hash.replace(/^#/, ""));
  const type = hash.get("type");
  const { data: { session } } = await sb.auth.getSession();
  if (session && (type === "invite" || type === "recovery" || type === "signup")) {
    document.getElementById("login-form").classList.add("hidden");
    document.getElementById("set-password-form").classList.remove("hidden");
    return;
  }
  if (session) await enterApp(session.user);
  sb.auth.onAuthStateChange((event, sess) => {
    if (event === "SIGNED_OUT") showLogin("");
    if (event === "PASSWORD_RECOVERY" && sess) {
      appEl.classList.add("hidden");
      loginEl.classList.remove("hidden");
      document.getElementById("login-form").classList.add("hidden");
      document.getElementById("set-password-form").classList.remove("hidden");
    }
  });
})();

if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}
