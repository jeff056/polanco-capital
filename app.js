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
   Fase 3 (jurado): cartera vieja sin tocar caja, interés acumulado por
   fecha, anulación con reversa, idempotencia, cédula anti-duplicados,
   semáforo/checklist exigidos, respaldo exportable. Escrituras SOLO vía RPC
   (supabase/fase3-criticos.sql); sin respaldo directo de dinero. */

const LADDER = [5000, 10000, 15000, 20000, 25000];
/* Fecha de negocio SIEMPRE en America/Santo_Domingo (igual que pc_today() en SQL),
   aunque el móvil esté en otra zona. en-CA da YYYY-MM-DD. */
const today = () => new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Santo_Domingo", year: "numeric", month: "2-digit", day: "2-digit"
}).format(new Date());
const dateDO = ts => new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Santo_Domingo", year: "numeric", month: "2-digit", day: "2-digit"
}).format(new Date(ts));
const hourDO = () => Number(new Intl.DateTimeFormat("en-GB", {
  timeZone: "America/Santo_Domingo", hour: "2-digit", hourCycle: "h23"
}).format(new Date()));
/* Centavos visibles cuando existen (el motor cobra a centavos). */
const money = n => { const v = Number(n) || 0;
  return "RD$" + v.toLocaleString("es-DO", { minimumFractionDigits: Number.isInteger(v) ? 0 : 2, maximumFractionDigits: 2 }); };
const round2 = v => Math.round(v * 100 + 1e-9) / 100;
const num = n => Number(n) || 0;
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
/* Suma meses con clamp y ANCLA de día: 31 ene +1 = 28 feb, +2 = 31 mar
   (sin deriva). anchorDay = día original del vencimiento (loans.due_day). */
function addMonths(dateStr, m, anchorDay) {
  const [y, mo, d] = String(dateStr).slice(0, 10).split("-").map(Number);
  const anchor = anchorDay || d;
  const total = (y * 12 + (mo - 1)) + m;
  const ny = Math.floor(total / 12), nm = total % 12;
  const last = new Date(Date.UTC(ny, nm + 1, 0)).getUTCDate();
  const nd = Math.min(anchor, last);
  return `${ny}-${String(nm + 1).padStart(2, "0")}-${String(nd).padStart(2, "0")}`;
}
function normalizeCedula(v) { return String(v || "").replace(/\D/g, ""); }
function fmtCedula(v) {
  const d = normalizeCedula(v);
  return d.length === 11 ? `${d.slice(0,3)}-${d.slice(3,10)}-${d.slice(10)}` : (v || "—");
}
function newIdempotencyKey() {
  if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, c => {
    const r = Math.random() * 16 | 0;
    return (c === "x" ? r : (r & 0x3 | 0x8)).toString(16);
  });
}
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
/* En documentos legales va el nombre real, nunca el apodo. */
const legalOwnerName = id => ownerName(id) === "Mapache" ? "Jefry Polanco Reyes" : ownerName(id);
const otherOwnerId = () => Object.keys(OWNERS).find(id => id !== currentUser) || null;
const cashOf = id => state.cash[id] || { available: 0, personal: 0 };

function toast(msg) {
  const el = document.getElementById("toast");
  el.textContent = msg; el.classList.remove("hidden");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add("hidden"), 4200);
}
function openModal(html, wide) {
  document.querySelector(".modal-card").classList.toggle("wide", !!wide);
  document.getElementById("modal-body").innerHTML = html;
  document.getElementById("modal").classList.remove("hidden");
}
function closeModal() { document.getElementById("modal").classList.add("hidden"); }
function fail(prefix, error) {
  console.error(prefix, error);
  const msg = (error && (error.message || error.details)) || "error desconocido";
  toast(prefix + ": " + msg);
}

/* ---------- Carga de datos reales ---------- */
async function loadData() {
  const [directory, myProfile, clients, loans, payments, approvals, audit] = await Promise.all([
    sb.from("owner_directory").select("id,display_name"),
    sb.from("profiles").select("*").eq("id", currentUser),
    sb.from("clients").select("*").order("created_at", { ascending: false }),
    sb.from("loans").select("*").order("created_at", { ascending: false }),
    sb.from("payments").select("*").order("created_at", { ascending: true }),
    sb.from("approvals").select("*").order("created_at", { ascending: false }),
    sb.from("audit_log").select("*").order("created_at", { ascending: false }).limit(50)
  ]);
  for (const r of [directory, myProfile, clients, loans, payments, approvals, audit]) {
    if (r.error) throw r.error;
  }
  OWNERS = {};
  state = emptyState();
  state.chat = loadChat();
  for (const p of directory.data) OWNERS[p.id] = { id: p.id, name: p.display_name };
  /* Privacidad fase 4: solo MI caja llega al navegador; la del otro no. */
  for (const p of myProfile.data) {
    state.cash[p.id] = { available: num(p.cash_available), personal: num(p.personal_accumulated) };
  }
  state.clients = clients.data.map(c => ({
    id: c.id, name: c.full_name, cedula: c.cedula || "", phone: c.phone, address: c.address || "",
    refs: c.references_text || "", traffic: c.traffic_light,
    creditCheckedAt: c.credit_checked_at || "",
    completed: c.loans_completed || 0, notes: c.notes || "", createdBy: c.created_by
  }));
  state.loans = loans.data.map(l => ({
    id: l.id, clientId: l.client_id, owner: l.owner_id, modality: l.modality,
    principal: num(l.principal), balance: num(l.balance_capital),
    interestPending: num(l.interest_pending),
    interestAccruedThrough: l.interest_accrued_through || l.next_due_date,
    rate: num(l.rate_monthly),
    method: l.interest_method, term: l.term_months || 0, start: l.start_date,
    nextDue: l.next_due_date, guarantee: l.guarantee_type, guarantor: l.guarantor_name || "",
    signed: l.signed_papers, status: l.status, origin: l.origin || "nuevo",
    dueDay: l.due_day || Number(String(l.next_due_date).slice(8, 10)),
    guaranteeDescription: l.guarantee_description || "",
    creditCheckedAt: l.credit_checked_at || "",
    historySummary: l.history_summary || "",
    moraPaid: num(l.mora_paid), moraForgiven: num(l.mora_forgiven)
  }));
  state.payments = payments.data.map(p => ({
    id: p.id, loanId: p.loan_id, owner: p.owner_id, registeredBy: p.registered_by,
    date: p.paid_at, amount: num(p.amount), mora: num(p.mora_part),
    interest: num(p.interest_part), capital: num(p.capital_part),
    receipt: p.receipt_number, voided: p.voided, voidReason: p.void_reason || "",
    idempotencyKey: p.idempotency_key || ""
  }));
  state.approvals = approvals.data.map(a => ({
    id: a.id, owner: a.owner_id, type: a.type, loanId: a.loan_id, title: a.title,
    detail: a.detail || "", preparedBy: a.prepared_by, verified: a.verified_by,
    status: a.status, date: dateDO(a.created_at)
  }));
  state.audit = audit.data.map(a => ({
    id: a.id, date: dateDO(a.created_at), actor: a.actor_id,
    action: a.action, detail: a.detail || ""
  }));
  return myProfile.data.some(p => p.id === currentUser);
}
async function refresh(goTab) {
  try {
    await loadData();
    if (goTab) tab = goTab;
    render();
  } catch (e) { fail("No se pudieron cargar los datos", e); }
}
/* Solo eventos de lista blanca (exportar/pagaré). La auditoría de dinero la
   escriben las RPC por dentro: la app no puede inventar acciones. */
async function writeAudit(action, detail) {
  const { error } = await sb.rpc("log_client_event", { p_action: action, p_detail: detail || null });
  if (error) console.warn("audit_log:", error.message);
}
/* Confirmación formal antes de mover dinero o decidir. */
function confirmAction(title, message, confirmLabel) {
  return new Promise(resolve => {
    openModal(`<h2>${esc(title)}</h2><p class="small">${esc(message)}</p>
      <div class="row">
        <button class="btn primary grow" id="confirm-yes">${esc(confirmLabel || "Sí, confirmar")}</button>
        <button class="btn grow" id="confirm-no">Cancelar</button>
      </div>`);
    document.getElementById("confirm-yes").onclick = () => { closeModal(); resolve(true); };
    document.getElementById("confirm-no").onclick = () => { closeModal(); resolve(false); };
  });
}

/* Chat del equipo: notas locales de este móvil (no son datos de la empresa). */
function loadChat() {
  try { return JSON.parse(localStorage.getItem("pc_chat_" + currentUser)) || []; }
  catch (e) { return []; }
}
function saveChat() {
  try { localStorage.setItem("pc_chat_" + currentUser, JSON.stringify(state.chat.filter(m => !m.transient).slice(-60))); }
  catch (e) { /* sin almacenamiento local */ }
}

/* ---------- Reglas de negocio ---------- */
function clientLimit(client) { return LADDER[Math.min(client.completed || 0, LADDER.length - 1)]; }
function activeLoanOfClient(clientId) {
  return state.loans.find(l => l.clientId === clientId && (l.status === "activo" || l.status === "pendiente"));
}
function monthlyInterest(loan) {
  const base = loan.method === "fijo" ? loan.principal : loan.balance;
  return Math.round(base * loan.rate + 1e-9) / 100; /* round(...,2) igual que pc_monthly_interest */
}
/* Interés por fecha: interestPending es lo acumulado hasta
   interestAccruedThrough; se suman los períodos mensuales completos
   vencidos después de esa fecha. RD$10,000 al 10% con 6 meses sin pagar:
   1,000 guardado + 5 períodos = RD$6,000. */
function periodsAfter(through, asOf, anchorDay) {
  if (!through || !asOf) return 0;
  let n = 0;
  while (n < 600 && addMonths(through, n + 1, anchorDay) <= asOf) n++;
  return n;
}
function effectiveInterest(loan, asOf) {
  if (!loan || loan.status !== "activo") return loan ? loan.interestPending : 0;
  return loan.interestPending +
    periodsAfter(loan.interestAccruedThrough, asOf || today(), loan.dueDay) * monthlyInterest(loan);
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
  const reserve = Math.round(totalCapital * 10) / 100; /* round(...,2) como SQL */
  const lendable = Math.max(0, cashOf(owner).available - reserve);
  const overdue = loans.filter(l => daysBetween(l.nextDue, today()) > 3);
  return { loans, inStreet, capitalRecovered, interestCollected, totalCapital, reserve, lendable, overdue };
}
function isLatestPayment(p) {
  return !state.payments.some(x => x.loanId === p.loanId && !x.voided &&
    state.payments.indexOf(x) > state.payments.indexOf(p));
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
  const map = { verde: ["green", "Verde"], amarillo: ["amber", "Amarillo"], rojo: ["red", "Rojo"] };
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
      <tr><td>Interés acumulado a hoy</td><td>${money(effectiveInterest(l))}</td></tr>
      ${l.modality === "nueva" ? `<tr><td>Mora (RD$50/sem, gracia 3d, tope RD$500)</td><td class="${mora ? "amber" : ""}">${money(mora)}</td></tr>` : ""}
      <tr><td>${l.modality === "vieja" ? "Próximo interés" : "Próxima cuota"}</td>
          <td class="${late > 3 ? "red" : ""}">${fmtDate(l.nextDue)}${late > 0 && l.status === "activo" ? ` · ${late} día(s) de atraso` : ""}</td></tr>
    </table>
    ${l.historySummary ? `<p class="small muted">Historial cargado: ${esc(l.historySummary)}</p>` : ""}
    ${l.guaranteeDescription ? `<p class="small muted">Garantía en custodia: ${esc(l.guaranteeDescription)}</p>` : ""}
    ${(l.status === "borrador" || l.status === "pendiente") && l.owner === currentUser ? `<div class="row" style="margin-top:10px">
      ${l.status === "borrador" ? `<button class="btn primary small" onclick="loanForm('${l.clientId}','${l.id}')">Editar y reenviar</button>` : ""}
      <button class="btn danger small" onclick="cancelLoanRequest('${l.id}')">Cancelar solicitud</button>
    </div>` : ""}
    ${showPay && l.status === "activo" ? `<div class="row" style="margin-top:10px">
      <button class="btn primary small" onclick="payForm('${l.id}')">Registrar pago</button>
      <button class="btn small" onclick="reminder('${l.id}')">Mensaje de Rosa</button>
      ${mora > 0 && l.owner === currentUser ? `<button class="btn ghost small" onclick="forgiveMora('${l.id}')">Perdonar mora</button>` : ""}
      ${l.owner === currentUser ? `<button class="btn ghost small" onclick="correctLoanForm('${l.id}')">Corregir deuda</button>` : ""}
    </div>` : ""}
  </div>`;
}

function lastExportAt() {
  try { return localStorage.getItem("pc_last_export_" + currentUser) || ""; } catch (e) { return ""; }
}
function exportReminderCard() {
  const last = lastExportAt();
  const days = last ? daysBetween(last, today()) : null;
  if (last && days < 7) return "";
  return `<div class="card alert"><b>Respaldo de la empresa</b>
    <p class="small muted">${last ? `Tu último respaldo fue hace ${days} día(s).` : "Nunca has exportado un respaldo."}
    El plan gratuito no garantiza copias: descarga el respaldo semanal y guárdalo fuera de la app.</p>
    <button class="btn primary small" onclick="exportBackup()">Exportar respaldo ahora</button></div>`;
}
function puestaEnMarchaCard(s) {
  const cash = cashOf(currentUser).available;
  const hasClients = state.clients.length > 0;
  const hasLoans = state.loans.some(l => l.owner === currentUser);
  if (cash > 0 && hasClients && hasLoans && lastExportAt()) return "";
  const libre = s.lendable;
  return `<div class="card"><b>Puesta en marcha de tu caja</b>
    <p class="small muted">Reconciliación de tu capital: disponible libre ${money(libre)}
    + reserva 10% ${money(s.reserve)} + capital en la calle ${money(s.inStreet)}
    = capital total ${money(s.totalCapital)}. La reserva vive dentro de tu caja y no se presta.</p>
    <table>
      <tr><td>${hasClients ? "✓" : "1."} Clientes con cédula</td><td>${state.clients.length} expediente(s)</td></tr>
      <tr><td>${hasLoans ? "✓" : "2."} Cartera cargada</td><td>${s.loans.length} préstamo(s) activo(s) tuyos</td></tr>
      <tr><td>${cash > 0 ? "✓" : "3."} Caja inicial ajustada</td><td>${money(cash)} en caja</td></tr>
      <tr><td>${lastExportAt() ? "✓" : "4."} Primer respaldo exportado</td><td>${lastExportAt() ? fmtDate(lastExportAt()) : "pendiente"}</td></tr>
    </table>
    <div class="row">
      <button class="btn primary small" onclick="clientForm()">+ Cliente con cédula</button>
      <button class="btn primary small" onclick="loadExistingForm()">Cargar cartera vieja</button>
      <button class="btn small" onclick="go('caja')">Ajustar mi caja</button>
      <button class="btn small" onclick="exportBackup()">Exportar respaldo</button>
    </div>
    <p class="small muted">Cargar cartera vieja no descuenta tu caja ni crea capital ficticio:
    el dinero de esos préstamos salió antes de la app.</p></div>`;
}
function renderOficina() {
  const s = ownerStats(currentUser);
  const other = otherOwnerId();
  const pending = state.approvals.filter(a => a.owner === currentUser && a.status === "pendiente").length;
  const dueToday = state.loans.filter(l => l.status === "activo" && daysBetween(l.nextDue, today()) >= 0);
  view.innerHTML = `
    <div class="eyebrow">Polanco Capital · Oficina</div><h1>Oficina de ${esc(ownerName(currentUser))}</h1><hr class="rule">
    <p class="muted small">Lumen, gerente general: «Esto es lo tuyo.${other ? ` Lo de ${esc(ownerName(other))} va en su caja; en Cobros se ayudan.` : ""}»</p>
    <div class="kpis">
      <div class="kpi"><div class="label">Capital en la calle (tuyo)</div><div class="value">${money(s.inStreet)}</div><div class="sub">${s.loans.length} préstamo(s) activo(s)</div></div>
      <div class="kpi"><div class="label">Disponible para prestar</div><div class="value green">${money(s.lendable)}</div><div class="sub">Caja ${money(cashOf(currentUser).available)} − reserva 10% ${money(s.reserve)}</div></div>
      <div class="kpi"><div class="label">Capital recuperado</div><div class="value">${money(s.capitalRecovered)}</div><div class="sub">Vuelve completo a tu empresa</div></div>
      <div class="kpi"><div class="label">Interés cobrado</div><div class="value">${money(s.interestCollected)}</div><div class="sub">Mitad capital · mitad personal (${money(cashOf(currentUser).personal)})</div></div>
    </div>
    ${puestaEnMarchaCard(s)}
    ${exportReminderCard()}
    ${pending ? `<div class="card alert"><b>${pending} aprobación(es) esperando tu sí</b>
      <p class="small muted">Lotes 8:00 a. m. y 9:00 p. m. Nada se ejecuta sin tu aprobación.</p>
      <button class="btn primary small" onclick="go('aprobaciones')">Revisar lote</button></div>` : ""}
    ${s.overdue.length ? `<div class="card alert"><b>${s.overdue.length} atraso(s) tuyo(s)</b>
      <p class="small muted">Rosa preparó recordatorios amables. Sin presión tuya.</p>
      <button class="btn small" onclick="go('cobros')">Ver cobros</button></div>` : ""}
    <h2>Cobros de hoy y vencidos (los dos, para ayudarse)</h2>
    <div class="list">${dueToday.length ? dueToday.map(l => loanCard(l, true)).join("") : `<div class="empty">Nada vence hoy. Paz mental.</div>`}</div>
    ${other ? `<div class="card"><b>La otra caja, en resumen</b>
      <p class="small muted">${esc(ownerName(other))}: ${money(ownerStats(other).inStreet)} en la calle · ${ownerStats(other).loans.length} activo(s). Su detalle de ganancias es solo suyo.</p></div>` : ""}
    <div class="row"><button class="btn small" onclick="refresh()">Actualizar datos</button></div>
    <p class="small muted">Datos reales sincronizados entre los dos móviles vía Supabase.</p>`;
}

function renderAprobaciones() {
  const mine = state.approvals.filter(a => a.owner === currentUser);
  const pending = mine.filter(a => a.status === "pendiente");
  const done = mine.filter(a => a.status !== "pendiente").slice(0, 8);
  view.innerHTML = `<div class="eyebrow">Lote de decisión</div><h1>Aprobaciones de ${esc(ownerName(currentUser))}</h1>
    <p class="muted small">Lotes 8:00 a. m. y 9:00 p. m. Cada tarjeta: quién preparó, qué verificó Lumen. Solo apruebas lo de tu capital.</p>
    <div class="list">${pending.length ? pending.map(a => `<div class="item">
      <div class="row between"><span class="title">${esc(a.title)}</span><span class="pill amber">Pendiente</span></div>
      <p class="small">${esc(a.detail)}</p>
      <p class="small muted">Preparó: ${esc(a.preparedBy)} · verificó ${esc(a.verified)} · ${fmtDate(a.date)}</p>
      <div class="row">
        <button class="btn primary small" onclick="decideApproval('${a.id}','aprobada')">Aprobar</button>
        <button class="btn danger small" onclick="decideApproval('${a.id}','rechazada')">Rechazar</button>
        <button class="btn ghost small" onclick="decideApproval('${a.id}','cambiar')">Cambiar</button>
      </div></div>`).join("") : `<div class="empty">Lote vacío. Nada espera tu sí.</div>`}</div>
    ${done.length ? `<h2>Historial reciente</h2><div class="list">${done.map(a => `<div class="item">
      <span class="title">${esc(a.title)}</span> <span class="pill ${a.status === "aprobada" ? "green" : a.status === "cambiar" ? "amber" : "red"}">${esc(a.status)}</span>
      <p class="small muted">${fmtDate(a.date)} · preparó ${esc(a.preparedBy)}</p></div>`).join("")}</div>` : ""}`;
}

function renderClientes() {
  view.innerHTML = `<div class="eyebrow">Expedientes · Pepe y Vera</div><div class="row between"><h1>Clientes</h1>
    <button class="btn primary small" onclick="clientForm()">+ Cliente</button></div>
    <p class="muted small">Expediente de Pepe · semáforo de Vera · escalera de confianza. Historial compartido entre los dos.</p>
    <div class="list">${state.clients.length ? state.clients.map(c => {
      const active = activeLoanOfClient(c.id);
      return `<div class="item">
        <div class="row between"><span class="title">${esc(c.name)}</span>${trafficPill(c.traffic)}</div>
        <p class="small muted">Cédula ${esc(fmtCedula(c.cedula))} · ${esc(c.phone)} · ${esc(c.address || "")}
        ${c.creditCheckedAt ? ` · reporte verificado ${fmtDate(c.creditCheckedAt)}` : ""}</p>
        ${normalizeCedula(c.cedula).length !== 11 ? `<p class="small amber">Falta su cédula: sin cédula no se le puede prestar ni cargar deuda.</p>` : ""}
        <p class="small">Escalera: límite <b>${money(clientLimit(c))}</b> · préstamos saldados: ${c.completed || 0}
        ${active ? `<br><span class="amber">Deuda ${esc(active.status)} con ${esc(ownerName(active.owner))}: ${money(active.balance)} — no puede deberle al otro.</span>` : `<br><span class="green">Sin deuda activa.</span>`}</p>
        <div class="row"><button class="btn small" onclick="loanForm('${c.id}')">Nuevo préstamo</button>
        <button class="btn small" onclick="loadExistingForm('${c.id}')">Cargar deuda vieja</button>
        <button class="btn ghost small" onclick="editClientForm('${c.id}')">${normalizeCedula(c.cedula).length === 11 ? "Editar cédula/semáforo" : "Completar cédula"}</button></div>
      </div>`; }).join("") : `<div class="empty">Aún no hay clientes. Pepe abre el primer expediente con «+ Cliente».</div>`}</div>`;
}

function renderPrestamos() {
  const mine = state.loans.filter(l => l.owner === currentUser);
  const others = state.loans.filter(l => l.owner !== currentUser);
  const other = otherOwnerId();
  view.innerHTML = `<div class="eyebrow">Cartera · Norma prepara los papeles</div>
    <div class="row between"><h1>Préstamos</h1>
    <div class="row"><button class="btn primary small" onclick="openPagareForm()">Crear pagaré</button>
    <button class="btn small" onclick="loadExistingForm()">Cargar cartera vieja</button>
    <button class="btn primary small" onclick="loanForm()">+ Préstamo</button></div></div><hr class="rule">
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
  view.innerHTML = `<div class="eyebrow">Cobros · Rosa</div><h1>Cobros</h1><hr class="rule">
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
  view.innerHTML = `<div class="eyebrow">Caja · Clara</div><h1>Caja</h1><hr class="rule">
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
    <div class="card"><b>Respaldo exportable</b>
      <p class="small muted">Descarga JSON completo de la empresa y CSV de clientes, préstamos y pagos.
      Guárdalo fuera del móvil (correo, nube o computadora). Hazlo cada semana.</p>
      <div class="row"><button class="btn primary small" onclick="exportBackup()">Exportar respaldo</button>
      <button class="btn small" onclick="exportCsvs()">Exportar CSV</button></div>
      <p class="small muted">Último respaldo en este móvil: ${lastExportAt() ? fmtDate(lastExportAt()) : "nunca"}.</p></div>
    <h2>Pagos y recibos</h2>
    <div class="list">${pays.length ? pays.map(p => {
      const l = loanById(p.loanId); const c = l ? clientById(l.clientId) : null;
      return `<div class="item"><div class="row between"><span class="title">${money(p.amount)} — ${esc(c ? c.name : "?")}</span>
        <span class="pill">${esc(p.receipt)}</span></div>
        <p class="small muted">${fmtDate(p.date)} · registró ${esc(ownerName(p.registeredBy))}${p.voided ? " · ANULADO" : ""}</p>
        <p class="small">Capital ${money(p.capital)} · Interés ${money(p.interest)} (mitad capital / mitad personal) · Mora ${money(p.mora)}</p>
        <div class="row"><button class="btn small" onclick="showReceipt('${p.id}')">Ver recibo</button>
        ${!p.voided && p.owner === currentUser && isLatestPayment(p)
          ? `<button class="btn danger small" onclick="voidPaymentForm('${p.id}')">Anular pago</button>` : ""}
        </div>${p.voided && p.voidReason ? `<p class="small muted">Motivo de anulación: ${esc(p.voidReason)}</p>` : ""}</div>`;
    }).join("") : `<div class="empty">Sin pagos todavía.</div>`}</div>`}`;
}

const TEAM = [
  ["L", "Lumen — Gerente General", "Tu mapache informático. Coordino al equipo, verifico todo y te presento los lotes de 8:00 a. m. y 9:00 p. m."],
  ["V", "Vera — Analista", "Seria y directa: investigo clientes y entrego semáforo verde, amarillo o rojo."],
  ["N", "Norma — Contratos y pagarés", "Formal y precisa: preparo los dos papeles y el contrato-pagaré. Sin firma, no se entrega dinero."],
  ["R", "Rosa — Cobros", "Amable y cálida: recordatorios suaves y graduales. Tú nunca persigues a nadie."],
  ["C", "Clara — Pagos y recibos", "Ordenada, números exactos: reparto cada pago y llevo las dos cajas por separado."],
  ["P", "Pepe — Secretario", "Servicial: guardo el expediente de cada cliente, referencias, firmas y garantías."]
];
let scrollChatNext = false;
function teamMessages() {
  return state.chat.map(m => m.me
    ? [(ownerName(currentUser)[0] || "Y").toUpperCase(), ownerName(currentUser), m.text, true]
    : [(/^[A-Z]$/.test(m.icon || "") ? m.icon : (m.name || "L")[0].toUpperCase()), m.name, m.text, false, m.actions || []]);
}
function renderEquipo() {
  view.innerHTML = `<div class="eyebrow">Polanco Capital · Personal</div><h1>Equipo</h1><hr class="rule">
    <div class="list">${TEAM.map(t => `<div class="item employee"><div class="initial">${t[0]}</div>
      <div class="grow"><span class="title">${t[1]}</span>
      <p class="small muted">${t[2]}</p>
      <div class="row"><button class="btn small" onclick="quickChat('Hola ${t[1].split(" —")[0]}')">Hablar con ${t[1].split(" —")[0]}</button>
      ${t[0] === "N" ? `<button class="btn primary small" onclick="openPagareForm()">Crear pagaré</button>` : ""}</div>
      </div></div>`).join("")}</div>
    <h2>Chat de la oficina</h2>
    <p class="small muted">Háblale al equipo como en una oficina de verdad: saluda, conversa o pide trabajo. Por ejemplo: «hola», «Rosa, ¿cómo van los cobros?» o «Norma, crea un pagaré».</p>
    <div class="quick-row">
      <button class="btn small" onclick="quickChat('Hola equipo')">Saludar al equipo</button>
      <button class="btn small" onclick="quickChat('Norma, crea un pagaré')">Crear un pagaré</button>
      <button class="btn small" onclick="quickChat('¿Cómo va mi caja?')">Mi caja</button>
      <button class="btn small" onclick="quickChat('¿Qué cobros tengo hoy?')">Cobros de hoy</button>
      <button class="btn small" onclick="quickChat('¿Qué puedes hacer?')">Ayuda</button>
    </div>
    <div class="chat" id="chat-box">${teamMessages().map(m => `<div class="msg ${m[3] ? "me" : ""}">
      <div class="who">${esc(m[0])}</div><div class="bubble"><div class="name">${esc(m[1])}</div>${esc(m[2])}
      ${m[4] && m[4].length ? `<div class="actions">${m[4].map(a =>
        `<button class="btn primary small" onclick="${a[1]}">${esc(a[0])}</button>`).join("")}</div>` : ""}
      </div></div>`).join("")}
      ${typingWho ? `<div class="msg typing"><div class="who">${esc(typingWho.icon)}</div>
        <div class="bubble"><div class="name">${esc(typingWho.name)}</div>
        <span class="typing-text">escribiendo<span class="dots"><span>.</span><span>.</span><span>.</span></span></span></div></div>` : ""}
    </div>
    <form class="chat-form" onsubmit="return sendChat(event)">
      <input id="chat-input" placeholder="Saluda o pide algo: hola, Norma crea un pagaré, mi caja…" autocomplete="off">
      <button class="btn primary">Enviar</button>
    </form>
    ${state.audit.length ? `<h2>Actividad reciente (auditoría)</h2>
    <div class="list">${state.audit.slice(0, 10).map(a => `<div class="item">
      <span class="title">${esc(a.action)}</span>
      <p class="small muted">${esc(ownerName(a.actor))} · ${fmtDate(a.date)}${a.detail ? " · " + esc(a.detail) : ""}</p></div>`).join("")}</div>` : ""}`;
  if (!welcomeShown) {
    welcomeShown = true;
    setTimeout(() => queueReplies(buildWelcomeReplies(chatContext()), true), 400);
  }
  if (scrollChatNext) {
    scrollChatNext = false;
    requestAnimationFrame(() => {
      const box = document.getElementById("chat-box");
      const last = box && box.lastElementChild;
      if (last) last.scrollIntoView({ behavior: "smooth", block: "center" });
      const input = document.getElementById("chat-input");
      if (input) input.focus({ preventScroll: true });
    });
  }
}
function quickChat(text) {
  const input = document.getElementById("chat-input");
  if (input) { input.value = text; }
  return sendChat({ preventDefault() {} });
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
  view.innerHTML = `<div class="eyebrow">Polanco Capital</div><h1>Reglamento</h1><hr class="rule">
    <p class="muted small">La empresa no se sale de aquí sin aprobación del dueño.</p>
    <div class="list">${rules.map(r => `<div class="item"><span class="title">${r[0]}</span><p class="small muted">${r[1]}</p></div>`).join("")}</div>
    <div class="card"><b>Tu sesión</b>
      <p class="small muted">Entras como ${esc(ownerName(currentUser))}. Los datos viven en Supabase y se sincronizan entre los dos móviles.</p>
      <div class="row">
        <button class="btn primary small" onclick="exportBackup()">Exportar respaldo</button>
        <button class="btn small" onclick="refresh()">Actualizar datos</button>
        <button class="btn danger small" onclick="signOut()">Cerrar sesión</button>
      </div></div>`;
}

const MAS_TABS = ["aprobaciones", "clientes", "equipo", "reglamento"];
function render() {
  document.querySelectorAll(".tab").forEach(b => b.classList.toggle("active",
    b.dataset.tab === tab || (b.dataset.tab === "mas" && MAS_TABS.includes(tab))));
  const pending = state.approvals.filter(a => a.owner === currentUser && a.status === "pendiente").length;
  const badge = document.getElementById("badge-aprob");
  badge.textContent = pending; badge.classList.toggle("hidden", !pending);
  document.getElementById("user-chip").textContent = ownerName(currentUser) + " · salir";
  ({ oficina: renderOficina, aprobaciones: renderAprobaciones, clientes: renderClientes,
     prestamos: renderPrestamos, cobros: renderCobros, caja: renderCaja,
     equipo: renderEquipo, reglamento: renderReglamento })[tab]();
  window.scrollTo(0, 0);
}
function go(t) { tab = t; render(); }
function openMas() {
  const pending = state.approvals.filter(a => a.owner === currentUser && a.status === "pendiente").length;
  const item = (t, label, sub) => `<button class="mas-item ${tab === t ? "active" : ""}" onclick="closeModal();go('${t}')">
    <span>${label}</span><small>${sub}</small></button>`;
  openModal(`<h2>Más</h2><div class="mas-list">
    ${item("aprobaciones", "Aprobaciones" + (pending ? ` (${pending})` : ""), "Lotes 8:00 a. m. y 9:00 p. m.")}
    ${item("clientes", "Clientes", "Expedientes de Pepe y semáforo de Vera")}
    ${item("equipo", "Equipo", "Chat con Lumen, Vera, Norma, Rosa, Clara y Pepe")}
    ${item("reglamento", "Reglamento", "Las reglas de la empresa")}
  </div>`);
}

/* ---------- Acciones (escrituras reales) ---------- */
async function decideApproval(id, decision) {
  const a = state.approvals.find(x => x.id === id);
  if (!a || a.owner !== currentUser) return toast("Solo el dueño del capital aprueba lo suyo.");
  const labels = { aprobada: "Aprobar y desembolsar", rechazada: "Rechazar", cambiar: "Devolver a edición" };
  const ok = await confirmAction(labels[decision] + " — ¿seguro?",
    decision === "aprobada" ? `Se activa «${a.title}» y el desembolso sale de tu caja.`
    : decision === "rechazada" ? `Se rechaza «${a.title}». El cliente queda libre.`
    : `«${a.title}» vuelve a borrador editable en Préstamos. El cliente no queda bloqueado.`,
    labels[decision]);
  if (!ok || busy) return;
  busy = true;
  try {
    const rpc = await sb.rpc("decide_approval", { p_approval_id: id, p_decision: decision });
    if (rpc.error) throw rpc.error;
    await refresh(decision === "cambiar" ? "prestamos" : undefined);
    toast(decision === "aprobada" ? "Aprobado y registrado"
      : decision === "rechazada" ? "Rechazado y registrado"
      : "Devuelto a edición: corrígelo en Préstamos y reenvíalo.");
  } catch (e) { fail("No se pudo decidir", e); }
  busy = false;
}
async function cancelLoanRequest(loanId) {
  const l = loanById(loanId);
  if (!l || l.owner !== currentUser) return;
  const ok = await confirmAction("Cancelar solicitud",
    "La solicitud se cancela sin desembolsar y el cliente queda libre.", "Sí, cancelar");
  if (!ok || busy) return;
  busy = true;
  try {
    const rpc = await sb.rpc("cancel_loan_request", { p_loan_id: loanId });
    if (rpc.error) throw rpc.error;
    await refresh("prestamos"); toast("Solicitud cancelada");
  } catch (e) { fail("No se pudo cancelar", e); }
  busy = false;
}

function cedulaWarning(input) {
  const d = normalizeCedula(input.value);
  const dup = state.clients.find(c => normalizeCedula(c.cedula) === d && d.length === 11);
  const el = document.getElementById("cedula-warning");
  if (el) el.innerHTML = dup
    ? `<div class="card alert small">Esa cédula ya es de <b>${esc(dup.name)}</b>. Es el mismo cliente: no lo dupliques, usa su expediente.</div>`
    : d && d.length !== 11 ? `<div class="card alert small">La cédula debe tener 11 dígitos (llevas ${d.length}).</div>` : "";
}
function clientForm() {
  openModal(`<h2>Nuevo cliente — expediente de Pepe</h2>
    <form onsubmit="return saveClient(event)">
      <label class="field">Nombre completo<input name="name" required></label>
      <label class="field">Cédula (obligatoria, 11 dígitos)
        <input name="cedula" required inputmode="numeric" placeholder="000-0000000-0" oninput="cedulaWarning(this)"></label>
      <div id="cedula-warning"></div>
      <label class="field">Teléfono / WhatsApp<input name="phone" required inputmode="tel"></label>
      <label class="field">Dirección<input name="address"></label>
      <label class="field">Referencias<input name="refs" placeholder="Nombre y teléfono"></label>
      <label class="field">Semáforo de Vera
        <select name="traffic"><option value="verde">Verde</option>
        <option value="amarillo" selected>Amarillo (sin verificar)</option>
        <option value="rojo">Rojo — no se le presta</option></select></label>
      <label class="field">Reporte de crédito verificado en vivo (fecha, si ya se vio)
        <input name="creditCheckedAt" type="date"></label>
      <p class="small muted">Cliente nuevo empieza en máximo RD$5,000. La cédula evita duplicados que rompan
      la regla de una sola deuda. Se guarda solo fecha y conclusión del reporte, nunca su clave.</p>
      <button class="btn primary big">Guardar cliente</button>
    </form>`);
}
async function saveClient(ev) {
  ev.preventDefault();
  if (busy) return false;
  const f = new FormData(ev.target);
  const cedula = normalizeCedula(f.get("cedula"));
  if (cedula.length !== 11) { toast("Cédula obligatoria: 11 dígitos."); return false; }
  const dup = state.clients.find(c => normalizeCedula(c.cedula) === cedula);
  if (dup) { toast(`Esa cédula ya es de ${dup.name}. No lo dupliques.`); return false; }
  busy = true;
  try {
    const rpc = await sb.rpc("create_client", {
      p_full_name: f.get("name").trim(), p_cedula: f.get("cedula").trim(),
      p_phone: f.get("phone").trim(), p_address: f.get("address").trim() || null,
      p_references: f.get("refs").trim() || null, p_traffic: f.get("traffic"),
      p_credit_checked_at: f.get("creditCheckedAt") || null, p_notes: null
    });
    if (rpc.error) throw rpc.error;
    closeModal(); await refresh("clientes"); toast("Cliente guardado en el expediente de Pepe");
  } catch (e) { fail("No se pudo guardar el cliente", e); }
  busy = false;
  return false;
}
function editClientForm(clientId) {
  const c = clientById(clientId);
  if (!c) return;
  openModal(`<h2>Expediente de ${esc(c.name)}</h2>
    <form onsubmit="return saveClientEdit(event,'${c.id}')">
      <label class="field">Cédula (11 dígitos)
        <input name="cedula" required inputmode="numeric" value="${esc(fmtCedula(c.cedula) === "—" ? "" : fmtCedula(c.cedula))}"
        placeholder="000-0000000-0" oninput="cedulaWarning(this)"></label>
      <div id="cedula-warning"></div>
      <label class="field">Semáforo de Vera
        <select name="traffic">
          <option value="verde" ${c.traffic === "verde" ? "selected" : ""}>Verde</option>
          <option value="amarillo" ${c.traffic === "amarillo" ? "selected" : ""}>Amarillo</option>
          <option value="rojo" ${c.traffic === "rojo" ? "selected" : ""}>Rojo — no se le presta</option>
        </select></label>
      <label class="field">Reporte de crédito verificado en vivo (fecha)
        <input name="creditCheckedAt" type="date" value="${esc(c.creditCheckedAt || "")}"></label>
      <button class="btn primary big">Guardar expediente</button>
    </form>`);
}
async function saveClientEdit(ev, clientId) {
  ev.preventDefault();
  if (busy) return false;
  const f = new FormData(ev.target);
  const cedula = normalizeCedula(f.get("cedula"));
  if (cedula.length !== 11) { toast("Cédula obligatoria: 11 dígitos."); return false; }
  const dup = state.clients.find(c => c.id !== clientId && normalizeCedula(c.cedula) === cedula);
  if (dup) { toast(`Esa cédula ya es de ${dup.name}.`); return false; }
  busy = true;
  try {
    const rpc = await sb.rpc("update_client", {
      p_client_id: clientId, p_cedula: f.get("cedula").trim(),
      p_traffic: f.get("traffic"), p_credit_checked_at: f.get("creditCheckedAt") || null
    });
    if (rpc.error) throw rpc.error;
    closeModal(); await refresh("clientes"); toast("Expediente actualizado");
  } catch (e) { fail("No se pudo actualizar", e); }
  busy = false;
  return false;
}
/* Checklist de garantía por nivel (UI; el servidor lo vuelve a exigir). */
function checklistFields(c) {
  return `<fieldset class="checklist"><legend>Checklist de Norma y Vera</legend>
    <label class="checkline"><input type="checkbox" name="cedulaPhoto" required>
      <span>Foto de cédula recibida y guardada en el expediente</span></label>
    <label class="checkline"><input type="checkbox" name="refsConfirmed" required>
      <span>Referencias confirmadas</span></label>
    <label class="field">Reporte de crédito verificado en vivo (fecha; obligatorio desde RD$5,001)
      <input name="creditCheckedAt" type="date" value="${esc((c && c.creditCheckedAt) || "")}"></label>
    <label class="field">Descripción de la garantía en custodia (si hay)
      <input name="guaranteeDescription" placeholder="Ej.: matrícula y acto de venta originales…"></label>
  </fieldset>`;
}
function validateChecklist(amount, client, guarantee, guarantor, f, existing) {
  if (!existing && client.traffic === "rojo") return "Vera marcó rojo: no se le presta a este cliente.";
  if (normalizeCedula(client.cedula).length !== 11) return "El cliente no tiene cédula: complétala en Clientes primero.";
  if (!f.get("cedulaPhoto")) return "Checklist: falta foto de cédula recibida.";
  if (!f.get("refsConfirmed")) return "Checklist: faltan referencias confirmadas.";
  if (!f.get("signed")) return "Sin firma de los dos papeles no se entrega dinero.";
  if (amount > 5000 && !f.get("creditCheckedAt"))
    return "Desde RD$5,001 el checklist exige reporte de crédito verificado en vivo (fecha).";
  if (amount > 25000 && guarantee !== "garantia_real")
    return "Más de RD$25,000 solo con garantía real en mano o notario.";
  if (amount >= 20000 && amount <= 25000 && !["fiador","garantia_mano","garantia_real"].includes(guarantee))
    return "Desde RD$20,000: fiador solidario o garantía en mano.";
  if (!existing && client.traffic === "amarillo" && amount > 5000 &&
      !["fiador","garantia_mano","garantia_real"].includes(guarantee))
    return "Vera marcó amarillo: desde RD$5,001 exige fiador o garantía.";
  if (guarantee === "fiador" && !guarantor) return "Falta el nombre del fiador solidario.";
  if (["garantia_mano","garantia_real"].includes(guarantee) &&
      !(f.get("guaranteeDescription") || "").trim())
    return "Describe la garantía que queda en custodia.";
  return "";
}

function guaranteeOptions(selected) {
  const opts = [
    ["papeles", "Dos papeles + foto de cédula + referencias"],
    ["reporte", "Lo anterior + reporte de crédito en vivo"],
    ["fiador", "Fiador solidario firmando"],
    ["garantia_mano", "Garantía en mano"],
    ["garantia_real", "Garantía real en mano / notario"]
  ];
  return opts.map(o => `<option value="${o[0]}" ${o[0] === selected ? "selected" : ""}>${o[1]}</option>`).join("");
}
function loanForm(clientId, editLoanId) {
  if (!state.clients.length) return toast("Primero registra un cliente en Clientes.");
  const edit = editLoanId ? loanById(editLoanId) : null;
  const options = state.clients.map(c =>
    `<option value="${c.id}" ${c.id === (clientId || (edit && edit.clientId)) ? "selected" : ""}>${esc(c.name)} — límite ${money(clientLimit(c))} · ${esc(c.traffic)}</option>`).join("");
  const c0 = clientById(clientId || (edit && edit.clientId)) || state.clients[0];
  openModal(`<h2>${edit ? "Corregir solicitud" : "Nuevo préstamo"} con tu capital</h2>
    <p class="small muted">Dueño del capital: <b>${esc(ownerName(currentUser))}</b>. Queda pendiente de tu aprobación en el lote; Norma prepara los dos papeles y sin firma no se entrega.</p>
    <form onsubmit="return saveLoan(event${edit ? `,'${edit.id}'` : ""})">
      <label class="field">Cliente<select name="clientId" required ${edit ? "disabled" : ""} onchange="loanClientPicked(this.form)">${options}</select></label>
      ${edit ? `<input type="hidden" name="clientId" value="${edit.clientId}">` : ""}
      <label class="field">Monto (RD$)<input name="amount" type="number" min="500" step="100" required
        value="${edit ? Math.round(edit.principal) : ""}" oninput="loanWarnings(this.form)"></label>
      <div id="loan-warnings"></div>
      <label class="field">Modalidad
        <select name="modality">
          <option value="nueva" ${edit && edit.modality === "nueva" ? "selected" : ""}>Nueva — cuotas a plazo</option>
          <option value="vieja" ${edit && edit.modality === "vieja" ? "selected" : ""}>Vieja — interés mensual, abonos según pueda, sin mora</option>
        </select></label>
      <label class="field">Plazo (meses, modalidad nueva)<input name="term" type="number" min="1" max="24" value="${edit && edit.term ? edit.term : 3}"></label>
      <label class="field">Interés mensual % (según cliente)<input name="rate" type="number" min="0" max="50" step="0.5" value="${edit ? edit.rate : 10}" required></label>
      <label class="field">Método de interés
        <select name="method">
          <option value="restante" ${!edit || edit.method === "restante" ? "selected" : ""}>Sobre capital restante</option>
          <option value="fijo" ${edit && edit.method === "fijo" ? "selected" : ""}>Fijo sobre monto inicial</option>
        </select></label>
      <label class="field">Garantía / respaldo
        <select name="guarantee" onchange="loanWarnings(this.form)">${guaranteeOptions(edit ? edit.guarantee : "papeles")}</select></label>
      <label class="field">Nombre del fiador (si aplica)<input name="guarantor" value="${esc(edit ? edit.guarantor : "")}"></label>
      ${checklistFields(c0)}
      <label class="checkline"><input type="checkbox" name="signed" required>
        <span>El cliente acepta firmar los dos papeles y las reglas. Si no, bien puede ir con otro prestamista.</span></label>
      <button class="btn primary big">${edit ? "Reenviar a aprobación" : "Enviar a aprobación"}</button>
    </form>`);
  const form = document.querySelector("#modal-body form");
  if (form) {
    if (edit) {
      form.guaranteeDescription.value = edit.guaranteeDescription || "";
      if (edit.creditCheckedAt) form.creditCheckedAt.value = edit.creditCheckedAt;
    }
    loanWarnings(form);
  }
}
function loanClientPicked(form) {
  const c = clientById(form.clientId.value);
  if (c && form.creditCheckedAt) form.creditCheckedAt.value = c.creditCheckedAt || "";
  loanWarnings(form);
}
function loanWarnings(form) {
  const amount = Number(form.amount.value) || 0;
  const c = clientById(form.clientId.value);
  const s = ownerStats(currentUser);
  const req = guaranteeRequirement(amount);
  let html = "";
  if (amount > 0) html += `<div class="card ${req.needs.length ? "alert" : "good"} small"><b>Garantía ${req.level}:</b> ${req.text}</div>`;
  if (c && c.traffic === "rojo") html += `<div class="card alert small"><b>Vera marcó rojo:</b> no se le presta a este cliente.</div>`;
  if (c && c.traffic === "amarillo" && amount > 5000) html += `<div class="card alert small"><b>Amarillo:</b> desde RD$5,001 exige fiador o garantía, además del reporte en vivo.</div>`;
  if (c && normalizeCedula(c.cedula).length !== 11) html += `<div class="card alert small">Este cliente no tiene cédula registrada. Complétala en Clientes antes de prestar.</div>`;
  if (c && amount > clientLimit(c)) html += `<div class="card alert small">Supera su escalera (${money(clientLimit(c))}). Solo con garantía real en mano y tu aprobación consciente como excepción.</div>`;
  if (amount > s.lendable) html += `<div class="card alert small">Supera tu disponible tras reserva (${money(s.lendable)}). Regla: solo se presta del capital recuperado. Ajusta tu caja en Caja si ya recuperaste más.</div>`;
  if (c && activeLoanOfClient(c.id)) html += `<div class="card alert small">Ya tiene deuda activa con ${esc(ownerName(activeLoanOfClient(c.id).owner))}. Una sola deuda por cliente.</div>`;
  const el = document.getElementById("loan-warnings");
  if (el) el.innerHTML = html;
}
async function saveLoan(ev, editLoanId) {
  ev.preventDefault();
  if (busy) return false;
  const f = new FormData(ev.target);
  const client = clientById(f.get("clientId"));
  const amount = Number(f.get("amount"));
  const guarantee = f.get("guarantee");
  const guarantor = (f.get("guarantor") || "").trim();
  const active = activeLoanOfClient(client.id);
  if (active && active.id !== editLoanId) { toast(`Ya debe a ${ownerName(active.owner)}. Una sola deuda activa.`); return false; }
  const checkError = validateChecklist(amount, client, guarantee, guarantor, f, false);
  if (checkError) { toast(checkError); return false; }
  if (amount > clientLimit(client) && guarantee !== "garantia_real") { toast("Supera su escalera sin garantía real en mano."); return false; }
  if (amount > ownerStats(currentUser).lendable) {
    toast(`Solo tienes ${money(ownerStats(currentUser).lendable)} disponible tras la reserva.`); return false;
  }
  busy = true;
  const modality = f.get("modality");
  const term = modality === "nueva" ? (Number(f.get("term")) || 3) : null;
  const rate = Number(f.get("rate"));
  const title = `Préstamo ${money(amount)} a ${client.name}`;
  const detail = `${modality === "vieja" ? "Modalidad vieja" : `Modalidad nueva, ${term} meses`} · interés ${rate}% mensual ${f.get("method") === "fijo" ? "fijo" : "sobre capital restante"} · semáforo ${client.traffic} · garantía: ${guarantee}. Interés mensual aprox. ${money(round2(amount * rate / 100))}.`;
  const params = {
    p_modality: modality, p_principal: amount, p_rate_monthly: rate,
    p_interest_method: f.get("method"), p_term_months: term,
    p_next_due_date: addMonths(today(), 1), p_guarantee_type: guarantee,
    p_guarantor_name: guarantor || null,
    p_guarantee_description: (f.get("guaranteeDescription") || "").trim() || null,
    p_credit_checked_at: f.get("creditCheckedAt") || null,
    p_cedula_photo: !!f.get("cedulaPhoto"),
    p_references_confirmed: !!f.get("refsConfirmed"),
    p_signed_papers: !!f.get("signed"),
    p_title: title, p_detail: detail
  };
  try {
    const rpc = editLoanId
      ? await sb.rpc("update_loan_request", { p_loan_id: editLoanId, ...params })
      : await sb.rpc("create_loan_request", { p_client_id: client.id, ...params });
    if (rpc.error) throw rpc.error;
    closeModal(); await refresh("aprobaciones"); toast("En tu lote de aprobación");
  } catch (e) {
    fail(e && e.code === "23505" ? "Ese cliente ya tiene una deuda activa" : "No se pudo crear el préstamo", e);
  }
  busy = false;
  return false;
}

/* ---------- Carga inicial / cartera vieja ---------- */
function loadExistingForm(clientId) {
  if (!state.clients.length) return toast("Primero registra el cliente con su cédula en Clientes.");
  const options = state.clients.map(c =>
    `<option value="${c.id}" ${c.id === clientId ? "selected" : ""}>${esc(c.name)} · cédula ${esc(fmtCedula(c.cedula))}</option>`).join("");
  const c0 = clientById(clientId) || state.clients[0];
  openModal(`<h2>Cargar cartera vieja — deuda que ya existe</h2>
    <p class="small muted">Para préstamos que diste antes de la app. Queda <b>activo de una vez</b>,
    <b>sin descontar tu caja</b> y sin crear capital ficticio: ese dinero salió antes.
    Tu caja se ajusta aparte con el capital que ya recuperaste.</p>
    <form onsubmit="return saveExistingLoan(event)">
      <label class="field">Cliente<select name="clientId" required onchange="loanClientPicked(this.form)">${options}</select></label>
      <div class="form-grid">
        <label class="field">Monto original (RD$)<input name="principal" type="number" min="100" step="100" required oninput="existingInterestHint(this.form)"></label>
        <label class="field">Saldo capital HOY (RD$)<input name="balance" type="number" min="100" step="100" required oninput="existingInterestHint(this.form)"></label>
        <label class="field">Interés acumulado A HOY (RD$)
          <input name="interestAccumulated" type="number" min="0" step="1" required>
          <span class="small muted">Incluyendo el período que vence en el próximo vencimiento.</span></label>
        <label class="field">Interés mensual %<input name="rate" type="number" min="0" max="50" step="0.5" value="10" required oninput="existingInterestHint(this.form)"></label>
        <label class="field">Modalidad
          <select name="modality">
            <option value="vieja">Vieja — interés mensual, sin mora</option>
            <option value="nueva">Nueva — cuotas a plazo, mora suave</option>
          </select></label>
        <label class="field">Método de interés
          <select name="method"><option value="restante">Sobre capital restante</option>
          <option value="fijo">Fijo sobre monto inicial</option></select></label>
        <label class="field">Fecha en que prestaste<input name="startDate" type="date" required oninput="existingInterestHint(this.form)"></label>
        <label class="field">Próximo vencimiento<input name="nextDue" type="date" value="${addMonths(today(), 1)}" required oninput="existingInterestHint(this.form)"></label>
        <label class="field">Plazo meses (si es nueva)<input name="term" type="number" min="1" max="36"></label>
        <label class="field">Garantía / respaldo
          <select name="guarantee">${guaranteeOptions("papeles")}</select></label>
        <label class="field">Nombre del fiador (si aplica)<input name="guarantor"></label>
      </div>
      <div id="existing-hint"></div>
      <label class="field">Historial resumido
        <textarea name="history" rows="3" placeholder="Ej.: prestado en septiembre, ha pagado 3 meses de interés, abonó RD$2,000 al capital, se atrasó en noviembre…"></textarea></label>
      ${checklistFields(c0)}
      <label class="checkline"><input type="checkbox" name="signed" required>
        <span>Hay papel firmado o acuerdo claro de esta deuda y acepto cargarla tal como está hoy.</span></label>
      <button class="btn primary big">Cargar deuda existente</button>
    </form>`, true);
}
function existingInterestHint(form) {
  const el = document.getElementById("existing-hint");
  if (!el) return;
  const principal = Number(form.principal.value) || 0;
  const balance = Number(form.balance.value) || 0;
  const rate = Number(form.rate.value) || 0;
  const monthly = round2((form.method.value === "fijo" ? principal : balance) * rate / 100);
  let periods = 0;
  if (form.startDate.value && form.nextDue.value) {
    while (periods < 600 && addMonths(form.startDate.value, periods + 1) <= form.nextDue.value) periods++;
  }
  el.innerHTML = monthly ? `<div class="card good small">Interés de un mes: <b>${money(monthly)}</b>.
    ${periods ? `Desde que prestaste hasta el próximo vencimiento hay ${periods} período(s): si no ha pagado interés, el acumulado sería aprox. <b>${money(monthly * periods)}</b>. Ajusta el acumulado a lo que de verdad debe hoy.` : ""}
    De aquí en adelante la app suma un mes de interés por cada mes que pase sin pagar.</div>` : "";
}
async function saveExistingLoan(ev) {
  ev.preventDefault();
  if (busy) return false;
  const f = new FormData(ev.target);
  const client = clientById(f.get("clientId"));
  const balance = Number(f.get("balance"));
  const guarantee = f.get("guarantee");
  const guarantor = (f.get("guarantor") || "").trim();
  if (activeLoanOfClient(client.id)) { toast("Ese cliente ya tiene una deuda activa en la app."); return false; }
  const checkError = validateChecklist(balance, client, guarantee, guarantor, f, true);
  if (checkError) { toast(checkError); return false; }
  const ok = await confirmAction("Cargar deuda vieja",
    `${client.name}: saldo ${money(balance)} + interés acumulado ${money(Number(f.get("interestAccumulated")))}. ` +
    "Queda activa sin descontar tu caja. Revisa que los números sean los de hoy.",
    "Sí, cargar");
  if (!ok) return false;
  busy = true;
  try {
    const rpc = await sb.rpc("load_existing_loan", {
      p_client_id: client.id, p_modality: f.get("modality"),
      p_principal: Number(f.get("principal")), p_balance: balance,
      p_interest_accumulated: Number(f.get("interestAccumulated")),
      p_rate_monthly: Number(f.get("rate")), p_interest_method: f.get("method"),
      p_term_months: f.get("term") ? Number(f.get("term")) : null,
      p_start_date: f.get("startDate"), p_next_due_date: f.get("nextDue"),
      p_guarantee_type: guarantee, p_guarantor_name: guarantor || null,
      p_guarantee_description: (f.get("guaranteeDescription") || "").trim() || null,
      p_credit_checked_at: f.get("creditCheckedAt") || null,
      p_cedula_photo: !!f.get("cedulaPhoto"),
      p_references_confirmed: !!f.get("refsConfirmed"),
      p_signed_papers: !!f.get("signed"),
      p_history_summary: (f.get("history") || "").trim() || null
    });
    if (rpc.error) throw rpc.error;
    closeModal(); await refresh("prestamos");
    toast("Cartera cargada. Tu caja no se tocó.");
  } catch (e) { fail("No se pudo cargar la deuda", e); }
  busy = false;
  return false;
}

/* Un UUID por intento, persistido en este móvil: se reutiliza al reabrir,
   reintentar o recargar tras un fallo, hasta que el pago entra. */
const pendingPayKeys = (() => { try { return JSON.parse(localStorage.getItem("pc_pay_keys") || "{}"); } catch (e) { return {}; } })();
function savePayKeys() { try { localStorage.setItem("pc_pay_keys", JSON.stringify(pendingPayKeys)); } catch (e) {} }
function payForm(loanId) {
  const l = loanById(loanId); const c = clientById(l.clientId);
  const mora = moraDue(l);
  const interest = effectiveInterest(l);
  const suggested = mora + interest + (l.modality === "nueva" && l.term ? Math.ceil(l.principal / l.term) : 0);
  const capped = Math.min(suggested, mora + interest + l.balance);
  openModal(`<h2>Registrar pago — Clara</h2>
    <p class="small muted">${esc(c.name)} · capital de ${esc(ownerName(l.owner))}${l.owner !== currentUser ? ` · registras tú ayudando en Cobros` : ""}</p>
    <table>
      <tr><td>Mora debida</td><td>${money(mora)}</td></tr>
      <tr><td>Interés acumulado a hoy</td><td>${money(interest)}</td></tr>
      <tr><td>Saldo capital</td><td>${money(l.balance)}</td></tr>
      <tr><td><b>Deuda total hoy</b></td><td><b>${money(mora + interest + l.balance)}</b></td></tr>
    </table>
    <form onsubmit="return savePayment(event,'${l.id}')">
      <input type="hidden" name="idempotencyKey" value="${pendingPayKeys[loanId] || (pendingPayKeys[loanId] = newIdempotencyKey(), savePayKeys(), pendingPayKeys[loanId])}">
      <label class="field">Monto recibido (RD$)
        <input name="amount" type="number" min="0.01" step="0.01" value="${capped || ""}" required oninput="paySplit('${l.id}', this.value)"></label>
      <div id="pay-split" class="card small"></div>
      <p class="small muted">Reparto de Clara: primero mora, luego interés acumulado, luego capital.
      Del interés, mitad a capital y mitad personal de ${esc(ownerName(l.owner))}.
      Si tocas dos veces o el otro móvil registra lo mismo, la clave de idempotencia evita duplicarlo.
      Ningún pago se borra: el dueño lo anula con motivo y se revierte todo.</p>
      <button class="btn primary big">Registrar y generar recibo</button>
    </form>`);
  paySplit(loanId, capped);
}
function splitPayment(l, amount) {
  let rest = Math.max(0, Number(amount) || 0);
  const mora = Math.min(rest, moraDue(l)); rest -= mora;
  const interest = Math.min(rest, effectiveInterest(l)); rest -= interest;
  const capital = Math.min(rest, l.balance); rest -= capital;
  return { mora, interest, capital, extra: rest };
}
function paySplit(loanId, amount) {
  const l = loanById(loanId); const s = splitPayment(l, amount);
  const el = document.getElementById("pay-split");
  if (el) el.innerHTML = `<b>Reparto:</b> mora ${money(s.mora)} · interés ${money(s.interest)} · capital ${money(s.capital)}` +
    (s.extra ? `<br><span class="amber">Sobran ${money(s.extra)} sobre la deuda total de hoy.</span>` : "");
}
async function savePayment(ev, loanId) {
  ev.preventDefault();
  if (busy) return false;
  const l = loanById(loanId);
  const f = new FormData(ev.target);
  const amount = Number(f.get("amount"));
  const s = splitPayment(l, amount);
  if (s.extra > 0) { toast("El monto supera mora + interés acumulado + capital."); return false; }
  const ok = await confirmAction("Registrar pago",
    `${money(amount)} de ${clientById(l.clientId).name}: mora ${money(s.mora)}, interés ${money(s.interest)}, capital ${money(s.capital)}. Entra a la caja de ${ownerName(l.owner)}.`,
    "Sí, registrar");
  if (!ok) return false;
  busy = true;
  try {
    const rpc = await sb.rpc("register_payment", {
      p_loan_id: loanId, p_amount: amount, p_mora: s.mora,
      p_interest: s.interest, p_capital: s.capital,
      p_idempotency_key: f.get("idempotencyKey")
    });
    if (rpc.error) throw rpc.error;
    delete pendingPayKeys[loanId]; savePayKeys();
    closeModal();
    await refresh();
    const p = state.payments.find(x => x.id === rpc.data) ||
      state.payments.find(x => x.idempotencyKey === f.get("idempotencyKey"));
    if (p) showReceipt(p.id); else toast("Pago registrado");
  } catch (e) { fail("No se pudo registrar el pago", e); }
  busy = false;
  return false;
}
function voidPaymentForm(paymentId) {
  const p = state.payments.find(x => x.id === paymentId);
  if (!p) return;
  const l = loanById(p.loanId); const c = l ? clientById(l.clientId) : null;
  openModal(`<h2>Anular pago ${esc(p.receipt)}</h2>
    <p class="small">${money(p.amount)} de ${esc(c ? c.name : "?")} · ${fmtDate(p.date)}<br>
    Capital ${money(p.capital)} · interés ${money(p.interest)} · mora ${money(p.mora)}</p>
    <p class="small muted">La anulación revierte todo: saldo, interés acumulado, tu caja, tu parte
    personal, mora y escalera si ese pago saldó el préstamo. El recibo queda marcado ANULADO,
    nunca se borra. Solo se puede anular el pago más reciente del préstamo.</p>
    <form onsubmit="return voidPayment(event,'${p.id}')">
      <label class="field">Motivo de la anulación
        <input name="reason" required placeholder="Ej.: monto digitado mal, era RD$2,000"></label>
      <button class="btn danger big">Anular y revertir</button>
    </form>`);
}
async function voidPayment(ev, paymentId) {
  ev.preventDefault();
  if (busy) return false;
  const reason = new FormData(ev.target).get("reason").trim();
  const ok = await confirmAction("Anular pago",
    "Se revierte el dinero completo y el préstamo vuelve a como estaba antes de ese pago.",
    "Sí, anular");
  if (!ok) return false;
  busy = true;
  try {
    const rpc = await sb.rpc("void_payment", { p_payment_id: paymentId, p_reason: reason });
    if (rpc.error) throw rpc.error;
    closeModal(); await refresh("caja"); toast("Pago anulado y revertido");
  } catch (e) { fail("No se pudo anular", e); }
  busy = false;
  return false;
}
/* Corregir deuda activa: solo para errores de escritura al crear/cargar.
   No mueve dinero ni toca pagos/caja; queda en auditoría antes→después.
   No cambia los papeles firmados: si lo pactado cambia, papel nuevo. */
function correctLoanForm(loanId) {
  const l = loanById(loanId);
  if (!l || l.owner !== currentUser || l.status !== "activo") return;
  const c = clientById(l.clientId);
  openModal(`<h2>Corregir deuda — ${esc(c ? c.name : "?")}</h2>
    <p class="small muted">Solo para corregir un <b>error de escritura</b> al crear o cargar
    la deuda. Queda registrado en auditoría con el antes y el después, y no toca los pagos
    ya registrados ni tu caja. <b>No cambia los papeles firmados</b>: si lo pactado con el
    cliente cambia, eso es un acuerdo nuevo con papel nuevo, no una corrección.</p>
    <form onsubmit="return saveCorrectLoan(event,'${l.id}')">
      <div class="form-grid">
        <label class="field">Monto original (RD$)
          <input name="principal" type="number" min="0.01" step="0.01" value="${l.principal}" required></label>
        <label class="field">Saldo capital HOY (RD$)
          <input name="balance" type="number" min="0" step="0.01" value="${l.balance}" required></label>
        <label class="field">Interés acumulado A HOY (RD$)
          <input name="interestPending" type="number" min="0" step="0.01" value="${round2(effectiveInterest(l))}" required>
          <span class="small muted">Incluyendo el período que vence en el próximo vencimiento.</span></label>
        <label class="field">Interés mensual %
          <input name="rate" type="number" min="0" max="50" step="0.5" value="${l.rate}" required></label>
        <label class="field">Método de interés
          <select name="method">
            <option value="restante" ${l.method === "restante" ? "selected" : ""}>Sobre capital restante</option>
            <option value="fijo" ${l.method === "fijo" ? "selected" : ""}>Fijo sobre monto inicial</option>
          </select></label>
        <label class="field">Modalidad
          <select name="modality">
            <option value="vieja" ${l.modality === "vieja" ? "selected" : ""}>Vieja — interés mensual, sin mora</option>
            <option value="nueva" ${l.modality === "nueva" ? "selected" : ""}>Nueva — cuotas a plazo, mora suave</option>
          </select></label>
        <label class="field">Plazo meses (si es nueva)
          <input name="term" type="number" min="1" max="36" value="${l.term || ""}"></label>
        <label class="field">Próximo vencimiento
          <input name="nextDue" type="date" value="${l.nextDue}" required></label>
      </div>
      <label class="field">Motivo de la corrección
        <input name="reason" required placeholder="Ej.: cargué saldo RD$8,000 y era RD$6,000"></label>
      <p class="small muted">Saldo e interés en cero no se acepta: eso es saldar, y se hace
      registrando el pago final para que Clara emita el recibo.</p>
      <button class="btn primary big">Corregir deuda</button>
    </form>`, true);
}
async function saveCorrectLoan(ev, loanId) {
  ev.preventDefault();
  if (busy) return false;
  const l = loanById(loanId);
  const f = new FormData(ev.target);
  const principal = Number(f.get("principal"));
  const balance = Number(f.get("balance"));
  const interestPending = Number(f.get("interestPending"));
  const reason = (f.get("reason") || "").trim();
  if (!reason) { toast("La corrección necesita motivo."); return false; }
  if (balance > principal) { toast("El saldo no puede superar el monto original."); return false; }
  if (balance === 0 && interestPending === 0) {
    toast("Saldo e interés en cero es saldar: registra el pago final."); return false;
  }
  const ok = await confirmAction("Corregir deuda",
    `${clientById(l.clientId).name}: saldo ${money(l.balance)} → ${money(balance)}, ` +
    `interés acumulado ${money(effectiveInterest(l))} → ${money(interestPending)}. ` +
    "Queda en auditoría con tu motivo. No se tocan pagos ni caja, y no cambia los papeles firmados.",
    "Sí, corregir");
  if (!ok) return false;
  busy = true;
  try {
    const rpc = await sb.rpc("correct_loan", {
      p_loan_id: loanId, p_principal: principal, p_balance: balance,
      p_interest_pending: interestPending, p_rate_monthly: Number(f.get("rate")),
      p_interest_method: f.get("method"), p_modality: f.get("modality"),
      p_term_months: f.get("term") ? Number(f.get("term")) : null,
      p_next_due_date: f.get("nextDue"), p_reason: reason
    });
    if (rpc.error) throw rpc.error;
    closeModal(); await refresh("prestamos");
    toast("Deuda corregida y registrada en auditoría.");
  } catch (e) { fail("No se pudo corregir la deuda", e); }
  busy = false;
  return false;
}

/* ---------- Clara: recibo formal imprimible / PDF ---------- */
function receiptDocumentHtml(p, l, c) {
  const saldo = l ? l.balance + effectiveInterest(l) : 0;
  const modalidad = !l ? "—" : l.modality === "vieja"
    ? "Modalidad vieja · sin cuota fija · sin mora"
    : `Modalidad nueva · plazo ${l.term || "—"} mes(es) · interés ${l.rate}% mensual ${l.method === "fijo" ? "fijo" : "sobre capital restante"}`;
  const signBlock = (name, role) => `<div class="sign">
      <div>${esc(name || "________________________")}</div>
      <div class="role">${role}</div></div>`;
  return `<div class="doc">
    <div class="doc-head">
      <div class="doc-brand"><span class="doc-mark">PC</span> <b>Polanco</b> Capital</div>
      <div class="doc-slogan">Préstamos claros, sin vueltas.</div>
      <div class="doc-meta"><span>Recibo No.: <b>${esc(p.receipt)}</b></span>
      <span>San Francisco de Macorís, República Dominicana</span>
      <span>Fecha: <b>${fmtDate(p.date)}</b></span></div>
    </div>
    <h2>Recibo de pago</h2>
    ${p.voided ? `<div class="voided-stamp">ANULADO</div>` : ""}
    <p>Recibimos de <b>${esc(c ? c.name : "—")}</b>${c && c.phone ? `, teléfono/WhatsApp ${esc(c.phone)}` : ""},
    la suma de <b>${money(p.amount)}</b> (<b>${esc(montoEnLetras(p.amount))}</b>),
    por concepto de pago a su préstamo en Polanco Capital.</p>
    <div class="amount-box"><span>Monto recibido</span><b>${money(p.amount)}</b></div>
    <h3>Reparto del pago</h3>
    <table>
      <tr><th>Concepto</th><th>Monto</th></tr>
      <tr><td>Capital</td><td>${money(p.capital)}</td></tr>
      <tr><td>Interés</td><td>${money(p.interest)}</td></tr>
      <tr><td>Mora</td><td>${money(p.mora)}</td></tr>
      <tr><td><b>Total recibido</b></td><td><b>${money(p.amount)}</b></td></tr>
    </table>
    <h3>Estado del préstamo</h3>
    <table>
      <tr><td>Préstamo</td><td>${l ? `Capital original ${money(l.principal)} · ${esc(modalidad)}` : "—"}</td></tr>
      <tr><td>Saldo de capital pendiente</td><td>${money(l ? l.balance : 0)}</td></tr>
      <tr><td>Interés acumulado pendiente</td><td>${money(l ? effectiveInterest(l) : 0)}</td></tr>
      <tr><td><b>Saldo pendiente tras el pago</b></td>
        <td><b>${l && l.status === "saldado" ? money(0) + " · Préstamo saldado" : money(saldo)}</b></td></tr>
      ${l && l.status !== "saldado" ? `<tr><td>Próximo vencimiento</td><td>${fmtDate(l.nextDue)}</td></tr>` : ""}
      <tr><td>Dueño del capital</td><td>${esc(legalOwnerName(p.owner))}</td></tr>
      <tr><td>Pago registrado por</td><td>${esc(legalOwnerName(p.registeredBy))}</td></tr>
    </table>
    <p>Este recibo acredita el pago indicado y su reparto entre capital, interés y mora.
    Conserve este documento como comprobante. Gracias por su pago puntual.</p>
    <div class="sign-grid">
      ${signBlock(legalOwnerName(p.registeredBy), "Recibido por — firma")}
      ${signBlock(c ? c.name : "", "Cliente — firma")}
    </div>
    <p class="doc-foot">Polanco Capital · Recibo ${esc(p.receipt)} · ${fmtDate(p.date)} ·
    Préstamos claros, sin vueltas.</p>
  </div>`;
}
function showReceipt(paymentId) {
  const p = state.payments.find(x => x.id === paymentId);
  if (!p) return;
  const l = loanById(p.loanId); const c = l ? clientById(l.clientId) : null;
  openModal(`<div class="no-print">
      <div class="eyebrow">Clara · Pagos y recibos</div>
      <h2>Recibo ${esc(p.receipt)}</h2>
      <p class="small muted">Recibo formal de Clara. Imprímelo o guárdalo en PDF para entregarlo al cliente,
      o cópialo para WhatsApp.</p>
      <div class="row">
        <button class="btn primary grow" onclick="window.print()">Imprimir / Guardar PDF</button>
        <button class="btn grow" onclick="copyReceipt('${p.id}')">Copiar para WhatsApp</button>
        <button class="btn ghost grow" onclick="closeModal()">Cerrar</button>
      </div>
    </div>
    <div class="doc-wrap" id="print-area">${receiptDocumentHtml(p, l, c)}</div>`, true);
}
function copyReceipt(paymentId) {
  const p = state.payments.find(x => x.id === paymentId);
  const l = loanById(p.loanId); const c = clientById(l.clientId);
  const text = `Polanco Capital\nRecibo ${p.receipt} · ${fmtDate(p.date)}\nRecibido: ${money(p.amount)} de ${c.name}.\nTu saldo pendiente queda en ${money(l.balance + effectiveInterest(l))}. Gracias.`;
  if (navigator.clipboard) navigator.clipboard.writeText(text).then(() => toast("Recibo copiado"));
  else toast(text);
}
function reminder(loanId) {
  const l = loanById(loanId); const c = clientById(l.clientId);
  const late = daysBetween(l.nextDue, today());
  const cuota = effectiveInterest(l) + (l.modality === "nueva" && l.term ? Math.ceil(l.principal / l.term) : 0) + moraDue(l);
  const text = late > 3
    ? `Hola ${c.name}, tu cuota venció el ${fmtDate(l.nextDue)} y tu saldo es ${money(l.balance + effectiveInterest(l) + moraDue(l))}. Si tuviste un inconveniente, dime qué día puedes abonar y lo dejamos anotado.`
    : `Hola ${c.name}, te recuerdo que tu cuota de ${money(cuota)} vence el ${fmtDate(l.nextDue)}. Cualquier cosa me avisas. Gracias.`;
  openModal(`<h2>Mensaje de Rosa</h2>
    <div class="card">${esc(text)}</div>
    <p class="small muted">Amable y gradual. Sale tras la aprobación del dueño en su lote.</p>
    <div class="row"><button class="btn primary grow" id="copy-reminder">Copiar mensaje</button>
    <button class="btn grow" onclick="closeModal()">Cerrar</button></div>`);
  document.getElementById("copy-reminder").addEventListener("click", () => {
    if (navigator.clipboard) navigator.clipboard.writeText(text).then(() => toast("Mensaje copiado"));
  });
}
async function forgiveMora(loanId) {
  const l = loanById(loanId);
  if (l.owner !== currentUser) return toast("Solo el dueño perdona la mora de su préstamo.");
  const mora = moraDue(l);
  if (!mora || busy) return;
  const ok = await confirmAction("Perdonar mora",
    `Perdonas ${money(mora)} de mora a ${clientById(l.clientId).name}. Queda registrado en auditoría.`,
    "Sí, perdonar");
  if (!ok) return;
  busy = true;
  try {
    const rpc = await sb.rpc("forgive_mora", { p_loan_id: loanId, p_amount: mora });
    if (rpc.error) throw rpc.error;
    await refresh();
    toast(`Mora de ${money(mora)} perdonada y registrada`);
  } catch (e) { fail("No se pudo perdonar la mora", e); }
  busy = false;
}
async function adjustCash(ev) {
  ev.preventDefault();
  if (busy) return false;
  const f = new FormData(ev.target);
  const amount = Number(f.get("amount"));
  const reason = f.get("reason").trim();
  const ok = await confirmAction("Ajustar tu caja",
    `Tu caja pasa de ${money(cashOf(currentUser).available)} a ${money(amount)}. Motivo: ${reason}`,
    "Sí, guardar");
  if (!ok) return false;
  busy = true;
  try {
    const rpc = await sb.rpc("adjust_cash", { p_amount: amount, p_reason: reason });
    if (rpc.error) throw rpc.error;
    await refresh("caja");
    toast("Caja actualizada");
  } catch (e) { fail("No se pudo ajustar la caja", e); }
  busy = false;
  return false;
}

/* ---------- Respaldo exportable (JSON + CSV) ---------- */
function downloadFile(name, content, type) {
  const blob = new Blob([content], { type: type || "application/octet-stream" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
async function fetchBackupData() {
  const tables = ["owner_directory", "profiles", "clients", "loans", "guarantees", "payments",
    "approvals", "partner_loans", "audit_log"]; /* profiles/audit/approvals: RLS devuelve solo lo mío */
  const out = {};
  for (const t of tables) {
    const { data, error } = await sb.from(t).select("*");
    if (error) throw error;
    out[t] = data;
  }
  return out;
}
function buildBackupJson(data, exportedBy) {
  return JSON.stringify({
    app: "Polanco Capital", version: "fase4",
    exported_at: new Date().toISOString(), exported_by: exportedBy || null,
    note: "Respaldo completo. Guardar fuera del móvil. Contiene datos de clientes: tratar como privado.",
    data
  }, null, 2);
}
function toCsv(rows) {
  if (!rows || !rows.length) return "";
  const cols = [...new Set(rows.flatMap(r => Object.keys(r)))];
  const cell = v => {
    if (v === null || v === undefined) return "";
    const t = String(v);
    return /[",\n]/.test(t) ? '"' + t.replace(/"/g, '""') + '"' : t;
  };
  return [cols.join(",")].concat(rows.map(r => cols.map(c => cell(r[c])).join(","))).join("\n");
}
async function exportBackup() {
  if (busy) return;
  const ok = await confirmAction("Exportar respaldo",
    "Se descarga un JSON con clientes, préstamos y pagos de los dos, y TU caja, TUS aprobaciones y TU auditoría (la caja del otro es privada). " +
    "Guárdalo fuera del móvil: correo, nube o computadora. Contiene datos privados de clientes.",
    "Descargar respaldo");
  if (!ok) return;
  busy = true;
  try {
    const data = await fetchBackupData();
    downloadFile(`polanco-capital-respaldo-${today()}.json`,
      buildBackupJson(data, ownerName(currentUser)), "application/json");
    try { localStorage.setItem("pc_last_export_" + currentUser, today()); } catch (e) {}
    await writeAudit("Exportó respaldo JSON", today());
    render();
    toast("Respaldo descargado. Guárdalo fuera del móvil.");
  } catch (e) { fail("No se pudo exportar", e); }
  busy = false;
}
async function exportCsvs() {
  if (busy) return;
  busy = true;
  try {
    const data = await fetchBackupData();
    for (const t of ["clients", "loans", "payments"]) {
      downloadFile(`polanco-capital-${t}-${today()}.csv`, toCsv(data[t]), "text/csv");
    }
    try { localStorage.setItem("pc_last_export_" + currentUser, today()); } catch (e) {}
    await writeAudit("Exportó CSV", today());
    render();
    toast("CSV descargados: clientes, préstamos y pagos.");
  } catch (e) { fail("No se pudo exportar CSV", e); }
  busy = false;
}
/* ---------- Norma: generador de pagarés (dos papeles) ---------- */
function numeroALetras(n) {
  n = Math.round(Math.abs(Number(n) || 0));
  if (n === 0) return "cero";
  const u = ["", "uno", "dos", "tres", "cuatro", "cinco", "seis", "siete", "ocho", "nueve",
    "diez", "once", "doce", "trece", "catorce", "quince", "dieciséis", "diecisiete", "dieciocho", "diecinueve"];
  const d = ["", "", "veinte", "treinta", "cuarenta", "cincuenta", "sesenta", "setenta", "ochenta", "noventa"];
  const c = ["", "ciento", "doscientos", "trescientos", "cuatrocientos", "quinientos",
    "seiscientos", "setecientos", "ochocientos", "novecientos"];
  function menor1000(x) {
    if (x === 100) return "cien";
    let out = c[Math.floor(x / 100)];
    const r = x % 100;
    if (r) {
      let part;
      if (r < 20) part = u[r];
      else if (r < 30) part = r === 20 ? "veinte" : "veinti" + u[r - 20];
      else part = d[Math.floor(r / 10)] + (r % 10 ? " y " + u[r % 10] : "");
      out = out ? out + " " + part : part;
    }
    return out;
  }
  let out = "";
  const millones = Math.floor(n / 1000000);
  const miles = Math.floor((n % 1000000) / 1000);
  const resto = n % 1000;
  if (millones) out += (millones === 1 ? "un millón" : menor1000(millones) + " millones");
  if (miles) out += (out ? " " : "") + (miles === 1 ? "mil" : menor1000(miles) + " mil");
  if (resto) out += (out ? " " : "") + menor1000(resto);
  return out;
}
function montoEnLetras(n) {
  let letras = numeroALetras(n);
  letras = letras.replace("veintiuno mil", "veintiún mil").replace("veintiuno millones", "veintiún millones");
  if (letras.endsWith("uno")) letras = letras.slice(0, -3) + "un";
  return letras.charAt(0).toUpperCase() + letras.slice(1) + " pesos dominicanos";
}
function addDays(dateStr, days) {
  const [y, m, d] = String(dateStr).slice(0, 10).split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return t.toISOString().slice(0, 10);
}
/* Tabla de cuotas: capital en partes iguales + interés fijo o sobre restante.
   Frecuencia mensual (interés completo), quincenal (mitad) o semanal (cuarta parte). */
function cuotaSchedule({ principal, rate, method, termMonths, frequency, firstDue }) {
  const perMonth = frequency === "quincenal" ? 2 : frequency === "semanal" ? 4 : 1;
  const count = Math.max(1, Math.round(termMonths * perMonth));
  const periodRate = rate / perMonth;
  const capitalBase = Math.floor(principal / count);
  let balance = principal;
  const rows = [];
  for (let i = 0; i < count; i++) {
    const capital = i === count - 1 ? balance : capitalBase;
    const base = method === "fijo" ? principal : balance;
    const interest = round2(base * periodRate / 100);
    const date = frequency === "mensual" ? addMonths(firstDue, i)
      : addDays(firstDue, i * (frequency === "quincenal" ? 15 : 7));
    rows.push({ n: i + 1, date, capital, interest, total: capital + interest, balanceAfter: balance - capital });
    balance -= capital;
  }
  return rows;
}
function pagareWarnings(form) {
  const amount = Number(form.amount.value) || 0;
  const guarantee = form.guarantee.value;
  const req = guaranteeRequirement(amount);
  let html = "";
  if (amount > 0) html += `<div class="notice"><b>Garantía ${req.level}:</b> ${req.text}</div>`;
  if (amount > 25000 && guarantee !== "garantia_real")
    html += `<div class="card alert small">Más de RD$25,000 solo procede con garantía real en mano o notario. Ajusta la garantía o baja el monto a RD$25,000.</div>`;
  if (amount >= 20000 && amount <= 25000 && !["fiador", "garantia_mano", "garantia_real"].includes(guarantee))
    html += `<div class="card alert small">Desde RD$20,000 el reglamento exige fiador solidario o garantía en mano.</div>`;
  const el = document.getElementById("pagare-warnings");
  if (el) el.innerHTML = html;
}
function openPagareForm(prefillClientId) {
  const clientOptions = [`<option value="">— Escribir nombre libre abajo —</option>`]
    .concat(state.clients.map(c =>
      `<option value="${c.id}" ${c.id === prefillClientId ? "selected" : ""}>${esc(c.name)}${c.phone ? " · " + esc(c.phone) : ""}</option>`)).join("");
  const ownerOptions = Object.keys(OWNERS).map(id =>
    `<option value="${id}" ${id === currentUser ? "selected" : ""}>${esc(ownerName(id))}</option>`).join("");
  const firstDue = addMonths(today(), 1);
  openModal(`<div class="eyebrow">Norma · Contratos y pagarés</div>
    <h2>Crear pagaré</h2>
    <p class="small muted">Norma prepara los dos papeles: (1) solicitud y autorización de verificación y
    (2) contrato-pagaré con tabla de cuotas, listos para imprimir y firmar.</p>
    <form onsubmit="return generatePagare(event)">
      <label class="field">Cliente registrado (opcional)
        <select name="clientId" onchange="pagareClientPicked(this.form)">${clientOptions}</select></label>
      <div class="form-grid">
        <label class="field">Nombre del cliente / deudor<input name="clientName" required placeholder="Nombre completo"></label>
        <label class="field">Cédula del cliente (obligatoria)<input name="clientCedula" required inputmode="numeric" placeholder="000-0000000-0"></label>
        <label class="field">Teléfono / WhatsApp<input name="clientPhone" inputmode="tel"></label>
        <label class="field">Dirección (domicilio de notificaciones)<input name="clientAddress"></label>
        <label class="field">Monto del préstamo (RD$)<input name="amount" type="number" min="100" step="100" required
          placeholder="Ej.: 5000" oninput="pagareWarnings(this.form)"></label>
        <label class="field">Interés mensual %<input name="rate" type="number" min="0" max="50" step="0.5" value="10" required></label>
        <label class="field">Método de interés
          <select name="method"><option value="restante">Sobre capital restante</option>
          <option value="fijo">Fijo sobre monto inicial</option></select></label>
        <label class="field">Plazo (meses)<input name="term" type="number" min="1" max="36" value="3" required></label>
        <label class="field">Frecuencia de pago
          <select name="frequency"><option value="mensual">Mensual</option>
          <option value="quincenal">Quincenal</option><option value="semanal">Semanal</option></select></label>
        <label class="field">Fecha de la primera cuota<input name="firstDue" type="date" value="${firstDue}" required></label>
        <label class="field">Garantía / respaldo
          <select name="guarantee" onchange="pagareWarnings(this.form)">
            <option value="papeles">Dos papeles + foto de cédula + referencias</option>
            <option value="reporte">Lo anterior + reporte de crédito en vivo</option>
            <option value="fiador">Fiador solidario firmando</option>
            <option value="garantia_mano">Garantía en mano</option>
            <option value="garantia_real">Garantía real en mano / notario</option>
          </select></label>
        <label class="field">Descripción de la garantía (si hay)
          <input name="guaranteeDetail" placeholder="Ej.: matrícula y acto de venta originales de motocicleta…"></label>
        <label class="field">Fiador solidario — nombre<input name="guarantorName" placeholder="Si aplica"></label>
        <label class="field">Fiador solidario — cédula<input name="guarantorCedula" placeholder="Si aplica"></label>
        <label class="field">Dueño del capital (acreedor)
          <select name="ownerId">${ownerOptions}</select></label>
        <label class="field">Cédula del acreedor (opcional)<input name="ownerCedula"></label>
        <label class="field">Referencias del cliente<input name="refs" placeholder="Nombre y teléfono"></label>
        <label class="field">Ingresos / ocupación (solicitud)<input name="income" placeholder="Ej.: empleo, negocio, monto aprox."></label>
      </div>
      <div id="pagare-warnings"></div>
      <div class="notice">Documento privado entre las partes: prueba la deuda y las condiciones acordadas,
      pero no tiene la fuerza ejecutoria inmediata de un pagaré notarial en acto auténtico.
      Se recomienda una revisión legal única de la plantilla antes de usarla de forma habitual.</div>
      <button class="btn primary big">Generar los dos papeles</button>
    </form>`, true);
  const form = document.querySelector("#modal-body form");
  if (prefillClientId && form) pagareClientPicked(form);
}
function pagareClientPicked(form) {
  const c = clientById(form.clientId.value);
  if (!c) return;
  form.clientName.value = c.name || "";
  form.clientCedula.value = fmtCedula(c.cedula) === "—" ? "" : fmtCedula(c.cedula);
  form.clientPhone.value = c.phone || "";
  form.clientAddress.value = c.address || "";
  form.refs.value = c.refs || "";
}
const GUARANTEE_LABEL = {
  papeles: "dos papeles firmados, foto de cédula y referencias",
  reporte: "dos papeles firmados, foto de cédula, referencias y reporte de crédito verificado en vivo",
  fiador: "fiador solidario firmando en este mismo documento",
  garantia_mano: "garantía entregada en mano al acreedor",
  garantia_real: "garantía real entregada en mano al acreedor"
};
function generatePagare(ev) {
  ev.preventDefault();
  const f = new FormData(ev.target);
  const amount = Number(f.get("amount"));
  const guarantee = f.get("guarantee");
  const guarantorName = (f.get("guarantorName") || "").trim();
  if (normalizeCedula(f.get("clientCedula")).length !== 11) {
    toast("Cédula del cliente obligatoria: 11 dígitos para los dos papeles."); return false;
  }
  if (["garantia_mano","garantia_real"].includes(guarantee) && !(f.get("guaranteeDetail") || "").trim()) {
    toast("Describe la garantía que queda en custodia."); return false;
  }
  if (amount > 25000 && guarantee !== "garantia_real") {
    toast("Más de RD$25,000 solo con garantía real en mano o notario."); return false;
  }
  if (amount >= 20000 && amount <= 25000 && !["fiador", "garantia_mano", "garantia_real"].includes(guarantee)) {
    toast("Desde RD$20,000: fiador solidario o garantía en mano."); return false;
  }
  if (guarantee === "fiador" && !guarantorName) {
    toast("Falta el nombre del fiador solidario."); return false;
  }
  const data = {
    clientName: f.get("clientName").trim(), clientCedula: (f.get("clientCedula") || "").trim(),
    clientPhone: (f.get("clientPhone") || "").trim(), clientAddress: (f.get("clientAddress") || "").trim(),
    amount, rate: Number(f.get("rate")), method: f.get("method"),
    term: Number(f.get("term")), frequency: f.get("frequency"), firstDue: f.get("firstDue"),
    guarantee, guaranteeDetail: (f.get("guaranteeDetail") || "").trim(),
    guarantorName, guarantorCedula: (f.get("guarantorCedula") || "").trim(),
    ownerName: legalOwnerName(f.get("ownerId")), ownerCedula: (f.get("ownerCedula") || "").trim(),
    refs: (f.get("refs") || "").trim(), income: (f.get("income") || "").trim(),
    folio: "PC-PAG-" + today().replace(/-/g, "") + "-" + String(Date.now()).slice(-4),
    date: today()
  };
  const html = pagareDocumentHtml(data);
  openModal(`<div class="no-print">
      <div class="eyebrow">Norma · Documentos listos</div>
      <h2>Pagaré ${esc(data.folio)}</h2>
      <p class="small muted">Revisa los dos papeles. Imprímelos o guárdalos en PDF y fírmenlos antes de entregar el dinero.
      Sin firma, no se entrega.</p>
      <div class="notice">Aviso: documento privado entre las partes. Se recomienda revisión legal de la plantilla.</div>
      <div class="row">
        <button class="btn primary grow" onclick="window.print()">Imprimir / Guardar PDF</button>
        <button class="btn grow" onclick="openPagareForm()">Editar datos</button>
        <button class="btn ghost grow" onclick="closeModal()">Cerrar</button>
      </div>
    </div>
    <div class="doc-wrap" id="print-area">${html}</div>`, true);
  writeAudit("Norma generó pagaré", `${data.folio} · ${data.clientName} · ${money(amount)}`);
  return false;
}
function pagareDocumentHtml(d) {
  const rows = cuotaSchedule({ principal: d.amount, rate: d.rate, method: d.method,
    termMonths: d.term, frequency: d.frequency, firstDue: d.firstDue });
  const totalInterest = rows.reduce((s, r) => s + r.interest, 0);
  const totalPay = rows.reduce((s, r) => s + r.total, 0);
  const freqLabel = { mensual: "mensual", quincenal: "quincenal", semanal: "semanal" }[d.frequency];
  const methodLabel = d.method === "fijo"
    ? "fijo, calculado sobre el monto inicial del préstamo"
    : "calculado sobre el capital restante en cada período";
  const head = `<div class="doc-head">
      <div class="doc-brand"><b>Polanco</b> Capital</div>
      <div class="doc-slogan">Préstamos claros, sin vueltas.</div>
      <div class="doc-meta"><span>Folio: <b>${esc(d.folio)}</b></span>
      <span>San Francisco de Macorís, República Dominicana</span>
      <span>Fecha: <b>${fmtDate(d.date)}</b></span></div>
    </div>`;
  const fill = v => `<span class="fill">${esc(v || "________________________")}</span>`;
  const signBlock = (name, cedula, role) => `<div class="sign">
      <div>${esc(name || "________________________")}${cedula ? " · Cédula " + esc(cedula) : ""}</div>
      <div class="role">${role}</div></div>`;
  return `<div class="doc">${head}
    <h2>Papel 1 · Solicitud de préstamo y autorización de verificación</h2>
    <p>Yo, ${fill(d.clientName)}, portador(a) de la cédula de identidad y electoral No. ${fill(d.clientCedula)},
    domiciliado(a) en ${fill(d.clientAddress)}, teléfono/WhatsApp ${fill(d.clientPhone)}, solicito a
    <b>${esc(d.ownerName)}</b> un préstamo por la suma de <b>${money(d.amount)}</b>
    (${esc(montoEnLetras(d.amount))}), bajo las condiciones que constan en el contrato-pagaré de este mismo folio.</p>
    <p><b>Ingresos / ocupación declarados:</b> ${fill(d.income)}</p>
    <p><b>Referencias:</b> ${fill(d.refs)}</p>
    <p><b>Autorización.</b> Autorizo expresamente al acreedor a verificar mi historial y referencias de crédito,
    incluyendo la revisión en vivo de mi reporte de crédito cuando el monto lo requiera conforme a su reglamento,
    y a conservar copia de mi cédula y de los documentos de garantía en mi expediente, únicamente para fines de
    evaluación y administración de este préstamo.</p>
    <p>Declaro que la información suministrada es verdadera y que acepto las reglas del acreedor, incluyendo
    una sola deuda activa por cliente y la mora pactada en el contrato-pagaré.</p>
    <div class="sign-grid">
      ${signBlock(d.clientName, d.clientCedula, "Solicitante — firma")}
    </div>
    <div class="page-break">— Papel 2 —</div>
    ${head}
    <h2>Papel 2 · Contrato-pagaré</h2>
    <p><b>Entre:</b> de una parte, <b>${esc(d.ownerName)}</b>${d.ownerCedula ? ", cédula No. " + esc(d.ownerCedula) : ""},
    en lo adelante <b>EL ACREEDOR</b>; y de la otra parte, <b>${esc(d.clientName)}</b>,
    cédula No. ${fill(d.clientCedula)}, domiciliado(a) en ${fill(d.clientAddress)},
    teléfono ${fill(d.clientPhone)}, en lo adelante <b>EL DEUDOR</b>${d.guarantorName
      ? `; y <b>${esc(d.guarantorName)}</b>${d.guarantorCedula ? ", cédula No. " + esc(d.guarantorCedula) : ""}, en calidad de <b>FIADOR SOLIDARIO</b>` : ""}.</p>
    <h3>Primero · Reconocimiento de deuda</h3>
    <p>EL DEUDOR reconoce deber a EL ACREEDOR la suma de <b>${money(d.amount)}</b>
    (<b>${esc(montoEnLetras(d.amount))}</b>), recibida en calidad de préstamo en la fecha de este documento,
    y se obliga a pagarla en la forma pactada a continuación.</p>
    <h3>Segundo · Interés</h3>
    <p>El préstamo devengará un interés de <b>${d.rate}% mensual</b>, ${methodLabel}. El interés total estimado
    según la tabla de cuotas es de <b>${money(totalInterest)}</b>. La tasa y el método quedan fijos durante
    toda la vida del préstamo y no podrán cambiarse sin acuerdo escrito de ambas partes.</p>
    <h3>Tercero · Plazo y tabla de cuotas</h3>
    <p>Plazo de <b>${d.term} mes(es)</b>, con pagos de frecuencia <b>${freqLabel}</b> según la tabla siguiente.
    Primera cuota: <b>${fmtDate(d.firstDue)}</b>. Total a pagar: <b>${money(totalPay)}</b>
    (capital ${money(d.amount)} + interés ${money(totalInterest)}).</p>
    <table><tr><th>Cuota</th><th>Fecha</th><th>Capital</th><th>Interés</th><th>Total cuota</th><th>Saldo capital</th></tr>
    ${rows.map(r => `<tr><td>${r.n}</td><td>${fmtDate(r.date)}</td><td>${money(r.capital)}</td>
      <td>${money(r.interest)}</td><td><b>${money(r.total)}</b></td><td>${money(r.balanceAfter)}</td></tr>`).join("")}
    </table>
    <h3>Cuarto · Mora por atraso</h3>
    <p>Si una cuota no se paga en su fecha, EL DEUDOR pagará una mora de <b>RD$50 por cada semana de atraso</b>,
    con <b>tres (3) días de gracia</b> contados desde el vencimiento y un <b>tope de RD$500 por cuota vencida</b>.
    EL ACREEDOR podrá perdonar la mora, total o parcialmente, dejándolo registrado.</p>
    <h3>Quinto · Garantía</h3>
    <p>Respaldo de esta obligación: <b>${esc(GUARANTEE_LABEL[d.guarantee] || d.guarantee)}</b>${d.guaranteeDetail
      ? `. Detalle: ${esc(d.guaranteeDetail)}` : ""}. ${d.guaranteeDetail || ["garantia_mano", "garantia_real"].includes(d.guarantee)
      ? "Los documentos u objetos entregados en garantía quedarán en custodia de EL ACREEDOR y serán devueltos contra firma de recibido al saldarse la deuda por completo."
      : "EL DEUDOR acepta que sin la firma de estos dos papeles el préstamo no se entrega."}</p>
    ${d.guarantorName ? `<h3>Sexto · Fiador solidario</h3>
    <p><b>${esc(d.guarantorName)}</b> se constituye en fiador solidario de EL DEUDOR y responde solidariamente
    por el capital, los intereses y la mora de este préstamo, renunciando al beneficio de excusión, por lo que
    EL ACREEDOR podrá reclamarle directamente el pago en caso de incumplimiento.</p>` : ""}
    <h3>${d.guarantorName ? "Séptimo" : "Sexto"} · Incumplimiento</h3>
    <p>El atraso reiterado o el incumplimiento de este contrato facultará a EL ACREEDOR a exigir el saldo total
    pendiente, a no otorgar nuevos préstamos a EL DEUDOR hasta ponerse al día y a ejercer las acciones legales
    que correspondan para el cobro de la deuda, con cargo de los gastos razonables de cobro.</p>
    <h3>${d.guarantorName ? "Octavo" : "Séptimo"} · Domicilio de notificaciones</h3>
    <p>Para todos los fines de este contrato, EL DEUDOR fija su domicilio en la dirección indicada al inicio
    de este documento${d.clientPhone ? ` y su teléfono/WhatsApp ${esc(d.clientPhone)}` : ""}, donde serán válidas
    las notificaciones y recordatorios de pago.</p>
    <p>Hecho y firmado en San Francisco de Macorís, República Dominicana, el ${fmtDate(d.date)}, en dos (2)
    papeles: solicitud-autorización y este contrato-pagaré.</p>
    <div class="sign-grid">
      ${signBlock(d.clientName, d.clientCedula, "El deudor — firma")}
      ${d.guarantorName ? signBlock(d.guarantorName, d.guarantorCedula, "Fiador solidario — firma") : ""}
      ${signBlock(d.ownerName, d.ownerCedula, "El acreedor — firma")}
    </div>
  </div>`;
}


/* === MOTOR DE CONVERSACIÓN DEL EQUIPO (local, sin API ni costo) ===
   Funciones puras: reciben texto + contexto con datos reales ya formateados
   y devuelven respuestas en personaje. Cada empleado tiene voz propia. */
const EMPLOYEES = {
  lumen: { icon: "L", name: "Lumen", role: "Gerente General",
    bio: "Soy Lumen, tu gerente y mapache informático de la oficina. Coordino al equipo, verifico cada número y te presento las aprobaciones en los lotes de 8:00 a. m. y 9:00 p. m. Nada se mueve sin tu sí." },
  vera: { icon: "V", name: "Vera", role: "Analista",
    bio: "Soy Vera, la analista. Investigo clientes con su autorización, reviso el reporte de crédito en vivo y entrego semáforo: verde, amarillo o rojo. Recomiendo monto y garantía; quien decide es el dueño del capital." },
  norma: { icon: "N", name: "Norma", role: "Contratos y pagarés",
    bio: "Soy Norma, encargada de contratos y pagarés. Preparo los dos papeles con precisión: solicitud y autorización, y contrato-pagaré con monto en letras, cuotas, mora y firmas. Sin firma, no se entrega dinero." },
  rosa: { icon: "R", name: "Rosa", role: "Cobros",
    bio: "Soy Rosa, llevo los cobros con cariño y sin presión. Recuerdo fechas, preparo mensajes amables y anoto promesas de pago, para que tú nunca tengas que perseguir a nadie." },
  clara: { icon: "C", name: "Clara", role: "Pagos y recibos",
    bio: "Soy Clara, llevo pagos, recibos y las dos cajas, cada una por separado. Cada pago lo reparto exacto: mora, interés y capital, con su recibo numerado." },
  pepe: { icon: "P", name: "Pepe", role: "Secretario y archivero",
    bio: "Soy Pepe, el secretario. Guardo el expediente de cada cliente: datos, referencias, autorizaciones, garantías y firmas. Lo que me pidas del archivo, te lo busco." }
};
function chatNorm(t) {
  return String(t || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[¿?¡!.,;:()"']/g, " ").replace(/\s+/g, " ").trim();
}
function pickRot(arr, turn, salt) {
  const n = arr.length;
  return arr[(((turn || 0) + (salt || 0)) % n + n) % n];
}
function dayPart(hour) {
  if (hour >= 5 && hour < 12) return "buenos días";
  if (hour >= 12 && hour < 19) return "buenas tardes";
  return "buenas noches";
}
function addressedEmployee(q) {
  for (const key of Object.keys(EMPLOYEES)) {
    if (new RegExp("(^| )" + key + "( |$)").test(q)) return key;
  }
  return null;
}
function replyOf(key, text, actions, offer) {
  const e = EMPLOYEES[key];
  return { icon: e.icon, name: e.name, text, actions: actions || [], offer: offer || null };
}
function buildWelcomeReplies(ctx) {
  const hola = dayPart(ctx.hour);
  const cap = hola.charAt(0).toUpperCase() + hola.slice(1);
  return [
    replyOf("lumen", `${cap}, ${ctx.callName}. La oficina está abierta y el equipo en su puesto. ` +
      (ctx.pending
        ? `Tienes ${ctx.pending} aprobación(es) esperando tu sí en el lote.`
        : "No tienes aprobaciones pendientes en tu lote."),
      ctx.pending ? [["Revisar aprobaciones", "go('aprobaciones')"]] : []),
    replyOf("rosa", ctx.dueToday
      ? `Por cobros: hay ${ctx.dueToday} cobro(s) vencidos o de hoy entre los dos. Te preparo los recordatorios amables; tú tranquilo.`
      : "Por cobros todo tranquilo: nada vence hoy y no hay atrasos que perseguir."),
    replyOf("clara", `Tu caja tiene ${ctx.cash}; tras la reserva del 10% puedes prestar ${ctx.lendable}. ` +
      `Tu parte personal acumulada va en ${ctx.personal}.`),
    replyOf("pepe", ctx.clients
      ? `Y yo tengo ${ctx.clients} expediente(s) guardados y ordenados, por si necesitas buscar a alguien.`
      : "Cuando registres el primer cliente, yo le abro su expediente de una vez.")
  ];
}
function buildChatReplies(rawText, ctx) {
  const q = chatNorm(rawText);
  const turn = ctx.turn || 0;
  const who = addressedEmployee(q);
  const mem = ctx.memory || {};
  const done = (replies, topic, offer) => ({ replies, topic: topic || mem.lastTopic || null, offer: offer || null });
  const hola = dayPart(ctx.hour);
  const saludoCorto = hola === "buenos días" ? "Buenos días" : hola === "buenas tardes" ? "Buenas tardes" : "Buenas noches";

  /* --- Seguimientos: sí / dale / hazlo ejecutan la oferta anterior --- */
  if (/^(si|dale|hazlo|ok|okey|vamos|claro|perfecto|de acuerdo|adelante|eso mismo|por favor si)$/.test(q)) {
    if (mem.lastOffer && mem.lastOffer.action) {
      const r = replyOf(mem.lastOffer.by || "lumen",
        pickRot([
          `Perfecto, ${ctx.callName === "jefe" ? "jefe" : ctx.name}. Lo hago ahora mismo: ${mem.lastOffer.label.toLowerCase()}.`,
          `Dale, manos a la obra. Te abro eso de una vez.`,
          `Claro que sí. Un segundo y te lo dejo listo en pantalla.`
        ], turn, 1));
      r.executeAction = mem.lastOffer.action;
      return done([r], mem.lastTopic, null);
    }
    return done([replyOf("lumen",
      `Claro, ${ctx.callName}. ¿Qué hacemos primero: un pagaré con Norma, revisar cobros con Rosa o ver tu caja con Clara?`,
      [["Crear pagaré", "openPagareForm()"], ["Cobros", "go('cobros')"], ["Mi caja", "go('caja')"]],
      { label: "Crear pagaré", action: "openPagareForm()", by: "norma" })], "ayuda",
      { label: "Crear pagaré", action: "openPagareForm()", by: "norma" });
  }
  if (/^(no|ahora no|despues|luego|dejalo|mejor no)$/.test(q)) {
    return done([replyOf(who || "lumen",
      pickRot([
        "Sin problema, queda para cuando tú digas. Aquí sigo.",
        "Entendido, no se toca nada. Tú mandas en el lote.",
        "Perfecto, lo dejamos en pausa. Avísame cuando quieras seguir."
      ], turn, 2))], mem.lastTopic, null);
  }

  /* --- Charla viva --- */
  const isGreeting = /(^| )(hola|buenas|buenos dias|buenas tardes|buenas noches|saludos|que tal|klk|dime a ver)( |$)/.test(q);
  const workWords = /(pagare|contrato|papeles|documento|cliente|prestamo|prestar|recibo|pdf|pago|caja|capital|cobr|aprob|mora|reglamento|reglas|expediente)/.test(q);
  if (isGreeting && !workWords && q.split(" ").length <= 6) {
    if (who) {
      const greetings = {
        lumen: [`${saludoCorto}, ${ctx.callName}. Qué bueno verte por la oficina. El equipo está completo y en orden.`,
          `¡Hola, ${ctx.callName}! Aquí estoy, husmeando los números como buen mapache. Todo bajo control.`],
        vera: [`${saludoCorto}, ${ctx.name}. Vera por aquí, lista para evaluar a quien me pongas enfrente.`,
          `Hola, ${ctx.name}. Directo al grano: si hay un cliente nuevo, yo lo reviso y te doy el semáforo.`],
        norma: [`${saludoCorto}, ${ctx.name}. Norma a su orden. Si necesita un pagaré o revisar unos papeles, con gusto se lo preparo.`,
          `Hola, ${ctx.name}. Todo en orden por contratos. ¿Preparamos unos papeles hoy?`],
        rosa: [`¡Hola, ${ctx.name}! Qué alegría saludarte. Por cobros todo va suave, sin presionar a nadie.`,
          `${saludoCorto}, ${ctx.name}. Rosa por aquí, con los recordatorios listos y la mejor sonrisa.`],
        clara: [`${saludoCorto}, ${ctx.name}. Clara reportándose: tu caja tiene ${ctx.cash} y puedes prestar ${ctx.lendable} tras la reserva.`,
          `Hola, ${ctx.name}. Cuentas claras por aquí: en la calle hay ${ctx.inStreet} de tu capital trabajando.`],
        pepe: [`¡Hola, ${ctx.name}! Pepe a la orden. Tengo ${ctx.clients} expediente(s) guardados y cada papel en su sitio.`,
          `${saludoCorto}, ${ctx.name}. Si buscas un dato de un cliente, yo te lo encuentro en el archivo.`]
      };
      const replies = [replyOf(who, pickRot(greetings[who], turn, who.length))];
      if (who !== "lumen") replies.push(replyOf("lumen",
        ctx.pending
          ? `Y yo te recuerdo, ${ctx.callName}: ${ctx.pending} aprobación(es) esperan tu sí cuando puedas.`
          : `Todo tranquilo por gerencia, ${ctx.callName}. Pide lo que necesites.`));
      return done(replies, "saludo");
    }
    const replies = [
      replyOf("lumen", pickRot([
        `${saludoCorto}, ${ctx.callName}. Qué bueno que pasaste por la oficina. El equipo completo te saluda.`,
        `¡Hola, ${ctx.callName}! Aquí estamos todos, cada quien en su puesto.`,
        `${saludoCorto}, ${ctx.callName}. Oficina abierta, café imaginario servido y números en orden.`
      ], turn, 3) + (ctx.pending ? ` Tienes ${ctx.pending} aprobación(es) en tu lote.` : " Sin aprobaciones pendientes por ahora.")),
      replyOf("rosa", ctx.dueToday
        ? pickRot([`Hola, ${ctx.name}. Hoy hay ${ctx.dueToday} cobro(s) entre los dos; te preparo los mensajitos amables.`,
                   `¡Hola! Por cobros hoy tocan ${ctx.dueToday}; yo me encargo de recordar suavecito.`], turn, 16)
        : pickRot([`¡Hola, ${ctx.name}! Cobros al día, nadie tiene que correr.`,
                   `Hola, hola. Por mi área todo tranquilo hoy.`], turn, 4)),
      replyOf("clara", pickRot([
        `Saludos, ${ctx.name}. Tu caja: ${ctx.cash}. Disponible para prestar tras la reserva: ${ctx.lendable}.`,
        `${saludoCorto}. Clara por aquí: tu parte personal acumulada va en ${ctx.personal}, bien separada de la caja.`
      ], turn, 5))
    ];
    if (turn % 2 === 0) replies.push(replyOf("pepe",
      `Y Pepe presente, ${ctx.name}: ${ctx.clients} expediente(s) en el archivo, todo guardadito.`));
    else replies.push(replyOf("norma",
      `${saludoCorto}, ${ctx.name}. Si hoy toca firmar algo, le preparo los dos papeles en minutos.`));
    return done(replies, "saludo");
  }
  if (/(como estas|como va todo|como te va|que tal tu|y tu como)/.test(q) && !workWords) {
    const main = who || "lumen";
    const answers = {
      lumen: `Muy bien, ${ctx.callName}, gracias por preguntar. La oficina marcha: ${ctx.lendable} disponible para prestar y ${ctx.pending} aprobación(es) en espera. ¿Y tú, cómo amaneciste?`,
      vera: `Bien, ${ctx.name}, con la lupa puesta. Ningún cliente nuevo se me escapa sin semáforo.`,
      norma: `Muy bien, gracias. Papeles en orden y la pluma lista para el próximo pagaré.`,
      rosa: `¡Muy bien, ${ctx.name}! Con buena energía. Los clientes responden mejor cuando uno les habla bonito.`,
      clara: `Bien y cuadrada, como debe ser. Caja en ${ctx.cash}, reserva apartada y recibos al día.`,
      pepe: `De lo mejor, ${ctx.name}. Archivo ordenado, expedientes completos. Así da gusto trabajar.`
    };
    const replies = [replyOf(main, answers[main])];
    if (main !== "rosa") replies.push(replyOf("rosa",
      pickRot([`Y yo feliz de verte por aquí, ${ctx.name}.`, `Por cobros, todo en paz hoy.`], turn, 6)));
    return done(replies, "charla");
  }
  if (/(gracias|muchas gracias|te lo agradezco|mil gracias)/.test(q)) {
    const main = who || pickRot(["rosa", "lumen", "pepe"], turn, 7);
    const answers = {
      lumen: pickRot([`Para eso estamos, ${ctx.callName}. Esto es un equipo y tú eres el dueño de la oficina.`,
        `Con gusto, ${ctx.callName}. Tú decides, nosotros ejecutamos.`], turn, 8),
      vera: "A la orden. Un buen semáforo a tiempo ahorra muchos dolores de cabeza.",
      norma: "Con mucho gusto. Un documento bien hecho hoy evita un problema mañana.",
      rosa: pickRot([`¡De nada, ${ctx.name}! Para eso estoy, para que cobres sin estrés.`,
        `Ay, gracias a ti por confiar en nosotros.`], turn, 9),
      clara: "De nada. Número que entra, número que queda anotado con su recibo.",
      pepe: "A la orden siempre. Lo que necesites del archivo, me lo pides."
    };
    return done([replyOf(main, answers[main])], "charla");
  }
  if (/(quien eres|quienes son|como te llamas|presentate|que eres)/.test(q)) {
    if (who) return done([replyOf(who, EMPLOYEES[who].bio)], "equipo");
    return done([
      replyOf("lumen", EMPLOYEES.lumen.bio),
      replyOf("rosa", "Y somos seis en total: Vera evalúa, Norma hace los papeles, yo cobro suavecito, Clara lleva el dinero y Pepe guarda todo. Pregúntale a cualquiera por su nombre.")
    ], "equipo");
  }
  if (/(estoy cansado|estoy cansada|muy cansado|agotado|sin dormir|no he dormido)/.test(q)) {
    return done([
      replyOf("rosa", `Ay, ${ctx.name}, se vale estar cansado. Has estado echando esto pa'lante y eso pesa. Respira, que por cobros yo me encargo de los recordatorios.`),
      replyOf("lumen", `Escúchame, ${ctx.callName}: la oficina puede esperar al lote. Nada urgente se mueve sin ti, así que descansa tranquilo y lo vemos con la cabeza fría.`)
    ], "charla");
  }
  if (/(estoy preocupado|estoy preocupada|me preocupa|tengo miedo|estresado|estresada|ansioso|ansiosa)/.test(q)) {
    return done([
      replyOf("rosa", `Tranquilo, ${ctx.name}, estamos contigo en esto. Paso a paso, sin presionar a nadie y sin presionarte a ti.`),
      replyOf("lumen", `Mira los números conmigo, ${ctx.callName}: tu caja tiene ${ctx.cash}, la reserva del 10% está apartada y solo prestamos del capital recuperado. El plan está hecho para cuidar tu dinero y tu paz.`)
    ], "charla");
  }
  if (/(cuentame un chiste|un chiste|hazme reir|algo gracioso|broma)/.test(q)) {
    const main = who || pickRot(["pepe", "lumen", "rosa"], turn, 10);
    const jokes = {
      pepe: "¿Por qué el archivero nunca se pierde? Porque siempre tiene todo en su sitio... menos las llaves, esas sí aparecen solas.",
      lumen: "Dicen que el mapache revisa todo dos veces. Yo reviso los números tres: una por la empresa, una por ti y una por si acaso.",
      rosa: "Yo cobro tan suavecito que hasta la mora se pone tímida y llega sola, sin que la llamen.",
      vera: "Mi semáforo favorito es el verde, pero el que más me enseña es el amarillo.",
      norma: "Un pagaré sin firma es como un paraguas sin tela: se ve bonito, pero no te cubre de nada.",
      clara: "Mi chiste favorito es que las cuentas no cuadren... no, mentira, eso no me da risa ni en broma."
    };
    return done([replyOf(main, jokes[main])], "charla");
  }
  if (/(adios|hasta luego|nos vemos|me voy|buenas noches equipo|hasta manana)/.test(q) && !workWords) {
    return done([
      replyOf("lumen", `Hasta luego, ${ctx.callName}. La oficina queda en orden y el lote te espera a su hora.`),
      replyOf("rosa", `Cuídate mucho, ${ctx.name}. Aquí te esperamos con la misma buena vibra.`)
    ], "charla");
  }
  if (/(que haces hoy|como va el dia|resumen del dia|que hay hoy|como va la oficina|estado de la oficina)/.test(q)) {
    return done(buildWelcomeReplies(ctx).concat([
      replyOf("vera", "Por mi lado: cliente nuevo empieza en RD$5,000 y desde RD$10,000 reviso el reporte de crédito en vivo antes de recomendar.")
    ]), "resumen");
  }

  /* --- Trabajo: cada tema lo atiende su dueño, con relevo si nombran a otro --- */
  const handoff = (ownerKey, topicLabel) => {
    if (!who || who === ownerKey) return [];
    const lines = {
      lumen: `Eso lo maneja ${EMPLOYEES[ownerKey].name} mejor que yo, ${ctx.callName}. Te lo paso de una vez.`,
      vera: `Eso no es mi área; ${EMPLOYEES[ownerKey].name} te lo resuelve. Yo sigo con los semáforos.`,
      norma: `Con gusto le ayudo, pero ${topicLabel} lo atiende ${EMPLOYEES[ownerKey].name}. Se lo paso ahora mismo.`,
      rosa: `Claro, ${ctx.name}, eso te lo hace ${EMPLOYEES[ownerKey].name} rapidito. ¡${EMPLOYEES[ownerKey].name}, te buscan!`,
      clara: `Eso sale de mi área de números; ${EMPLOYEES[ownerKey].name} lo tiene. Te lo conecto.`,
      pepe: `Eso lo guarda otro cajón: ${EMPLOYEES[ownerKey].name} te atiende ahora mismo.`
    };
    return [replyOf(who, lines[who])];
  };
  const offer = (label, action, by) => ({ label, action, by });

  if (/(pagare|contrato|papeles|documento)/.test(q) || (who === "norma" && /(crea|crear|haz|hacer|prepara|necesito|quiero)/.test(q))) {
    const o = offer("Crear pagaré", "openPagareForm()", "norma");
    return done(handoff("norma", "los documentos").concat([
      replyOf("norma", pickRot([
        `Claro, ${ctx.name}. Le preparo los dos papeles ahora mismo: solicitud y autorización de verificación, más el contrato-pagaré con monto en letras, tabla de cuotas, mora RD$50 por semana con 3 días de gracia y tope RD$500, garantía y firmas.`,
        `A su orden. Completa los datos y el pagaré sale listo para imprimir o guardar en PDF y firmar. Máximo dos papeles hasta RD$25,000, como manda el reglamento.`
      ], turn, 11), [["Crear pagaré", "openPagareForm()"]], o)
    ]), "pagare", o);
  }
  if (/(cliente nuevo|nuevo cliente|registrar cliente|agregar cliente|expediente|archivo|buscar cliente)/.test(q)) {
    const o = offer("Registrar cliente", "go('clientes');clientForm()", "pepe");
    return done(handoff("pepe", "los expedientes").concat([
      replyOf("pepe", `Abro el expediente, ${ctx.name}. Dame nombre, teléfono, dirección y referencias, y queda guardado. Recuerda que un cliente no puede deberle a los dos a la vez; yo vigilo eso.`,
        [["Registrar cliente", "go('clientes');clientForm()"], ["Ver clientes", "go('clientes')"]], o),
      replyOf("vera", "Y en cuanto lo registres, yo le marco el semáforo. Cliente nuevo empieza en máximo RD$5,000.")
    ]), "cliente", o);
  }
  if (/(prestamo nuevo|nuevo prestamo|prestar|prestamo|evaluar|semafaro|semaforo|credito)/.test(q)) {
    const o = offer("Nuevo préstamo", "go('prestamos');loanForm()", "vera");
    return done(handoff("vera", "la evaluación").concat([
      replyOf("vera", `Directo: tienes ${ctx.lendable} disponible para prestar tras la reserva del 10%. Escalera de RD$5,000 a RD$25,000 según el cliente pague bien. El préstamo queda pendiente de tu aprobación y Norma prepara los papeles antes de entregar un peso.`,
        [["Nuevo préstamo", "go('prestamos');loanForm()"], ["Crear pagaré", "openPagareForm()"]], o)
    ]), "prestamo", o);
  }
  if (/(recibo|pdf)/.test(q)) {
    const o = offer("Ver recibos en Caja", "go('caja')", "clara");
    return done(handoff("clara", "los recibos").concat([
      replyOf("clara", "Sí, emito el recibo formal en PDF. Al registrar un pago se abre solo; también puedes ir a Caja, tocar «Ver recibo» y luego «Imprimir / Guardar PDF». Sale con número PC, monto en letras, reparto mora/interés/capital, saldo pendiente y firmas. Y si prefieres, desde ahí lo copias para WhatsApp.",
        [["Ver recibos en Caja", "go('caja')"], ["Ir a Cobros", "go('cobros')"]], o)
    ]), "recibo", o);
  }
  if (/(registrar pago|me pagaron|pago de|abono)/.test(q) || (who === "clara" && /(pago|pagaron)/.test(q))) {
    const o = offer("Ir a Cobros", "go('cobros')", "clara");
    return done(handoff("clara", "los pagos").concat([
      replyOf("clara", "Perfecto, lo registro repartiendo mora, interés y capital en ese orden, y te genero el recibo numerado en PDF. Elige el préstamo en Cobros y toca «Registrar pago».",
        [["Ir a Cobros", "go('cobros')"], ["Ver recibos", "go('caja')"]], o)
    ]), "pago", o);
  }
  if (/(mora|atraso|atrasado|vencid|perdonar)/.test(q)) {
    const o = offer("Ver cobros", "go('cobros')", "rosa");
    return done(handoff("rosa", "los atrasos").concat([
      replyOf("rosa", ctx.overdue
        ? `Hay ${ctx.overdue} atraso(s), ${ctx.name}, pero sin dramas: la mora es suave, RD$50 por semana con 3 días de gracia y tope RD$500, solo en préstamos nuevos, y tú puedes perdonarla. Te preparo los recordatorios amables.`
        : `Sin atrasos graves, ${ctx.name}. Y recuerda la regla suave: mora RD$50 por semana, 3 días de gracia, tope RD$500, solo modalidad nueva y perdonable por el dueño.`,
        [["Ver cobros", "go('cobros')"]], o)
    ]), "mora", o);
  }
  if (/(caja|capital|disponible|reserva|personal|ganancia|cuanto tengo|dinero)/.test(q)) {
    const o = offer("Ver mi caja", "go('caja')", "clara");
    return done(handoff("clara", "la caja").concat([
      replyOf("clara", pickRot([
        `Números exactos, ${ctx.name}: tu caja tiene ${ctx.cash}; la reserva del 10% es ${ctx.reserve}, así que puedes prestar ${ctx.lendable}. En la calle trabajan ${ctx.inStreet} y tu parte personal acumulada es ${ctx.personal}.`,
        `Claro: caja ${ctx.cash}, disponible para prestar ${ctx.lendable} tras apartar la reserva. Lo personal va aparte, en ${ctx.personal}, como acordamos.`
      ], turn, 12), [["Ver mi caja", "go('caja')"]], o)
    ]), "caja", o);
  }
  if (/(cobr|vencen|cuota|quien paga|pagos de hoy)/.test(q)) {
    const o = offer("Ver cobros", "go('cobros')", "rosa");
    return done(handoff("rosa", "los cobros").concat([
      replyOf("rosa", ctx.dueToday
        ? `Hoy hay ${ctx.dueToday} cobro(s) vencidos o de hoy entre los dos, ${ctx.name}. En Cobros están los recordatorios amables listos para copiar, y queda anotado quién registra cada pago.`
        : pickRot([`Nada vence hoy entre los dos, ${ctx.name}. Cobros al día y clientes tranquilos.`,
                   `Hoy no toca cobrarle a nadie. Día de paz, como nos gusta.`], turn, 13),
        [["Ver cobros", "go('cobros')"]], o)
    ]), "cobros", o);
  }
  if (/(aprob|lote|pendiente|mi si|decidir)/.test(q)) {
    const o = offer("Revisar aprobaciones", "go('aprobaciones')", "lumen");
    return done(handoff("lumen", "las aprobaciones").concat([
      replyOf("lumen", ctx.pending
        ? `Tienes ${ctx.pending} aprobación(es) esperando tu sí, ${ctx.callName}. Las revisamos en lote, 8:00 a. m. y 9:00 p. m., y nada se ejecuta sin la aprobación del dueño del capital.`
        : `Tu lote está limpio, ${ctx.callName}: ninguna aprobación pendiente. Cuando el equipo prepare algo, te lo presento aquí.`,
        [["Revisar aprobaciones", "go('aprobaciones')"]], o)
    ]), "aprobaciones", o);
  }
  if (/(reglamento|reglas|regla|tope|escalera|garantia|fiador|notario)/.test(q)) {
    const o = offer("Ver reglamento", "go('reglamento')", "lumen");
    return done([
      replyOf(who || "lumen", "Lo esencial del reglamento: una sola deuda por cliente; escalera de RD$5,000 a RD$25,000; dos papeles sin notario hasta RD$25,000; fiador o garantía desde RD$20,000; garantía real sobre RD$25,000; mora suave de RD$50 por semana; reserva del 10%; interés mitad capital y mitad personal. Todo para cuidar tu dinero y tu paz.",
        [["Ver reglamento", "go('reglamento')"], ["Crear pagaré", "openPagareForm()"]], o)
    ], "reglamento", o);
  }
  if (/(ayuda|que puedes|que saben|opciones|menu|que hacen|para que sirven)/.test(q)) {
    const o = offer("Crear pagaré", "openPagareForm()", "norma");
    return done([
      replyOf("lumen", `Esto hace tu oficina, ${ctx.callName}: Vera evalúa clientes con semáforo, Norma crea pagarés y los dos papeles, Rosa lleva cobros sin presión, Clara registra pagos, recibos en PDF y tu caja, Pepe guarda los expedientes, y yo coordino y te presento las aprobaciones. Háblanos como en una oficina de verdad, hasta para saludar.`,
        [["Crear pagaré", "openPagareForm()"], ["Nuevo cliente", "go('clientes');clientForm()"],
         ["Mi caja", "go('caja')"], ["Cobros", "go('cobros')"]], o),
      replyOf("rosa", "Y si solo quieres conversar un rato, también estamos. Para eso es un equipo.")
    ], "ayuda", o);
  }
  if (who) {
    const lines = {
      lumen: `Te escucho, ${ctx.callName}. Cuéntame un poco más y lo resolvemos: ¿es de dinero, de un cliente o de papeles?`,
      vera: `Dime el caso completo, ${ctx.name}, y te doy mi veredicto con semáforo incluido.`,
      norma: `Le escucho, ${ctx.name}. Si es de documentos, firmas o garantías, yo me encargo; cuénteme el detalle.`,
      rosa: `Cuéntame, ${ctx.name}, que yo te ayudo. Si es de un cobro o un cliente, lo vemos suavecito.`,
      clara: `Dime el número o el pago que buscas, ${ctx.name}, y te lo cuadro exacto.`,
      pepe: `A la orden, ${ctx.name}. Si es buscar un expediente o guardar un papel, dime de quién y lo encuentro.`
    };
    return done([replyOf(who, lines[who],
      [["Crear pagaré", "openPagareForm()"], ["Mi caja", "go('caja')"], ["Cobros", "go('cobros')"]])], "charla");
  }
  /* --- Nada entendido: en personaje, con gracia y opciones concretas --- */
  const main = pickRot(["lumen", "pepe", "rosa"], turn, 14);
  const lines = {
    lumen: pickRot([
      `Esa no la agarré completa, ${ctx.callName}, y mira que husmeo bien. ¿Me lo dices de otra forma? Puedo con pagarés, caja, cobros, clientes o aprobaciones.`,
      `Hmm, eso se me escapó entre los papeles. Prueba con «Norma, crea un pagaré», «¿cómo va mi caja?» o pregúntale a alguien por su nombre.`
    ], turn, 15),
    pepe: `Eso no lo tengo en ningún expediente, ${ctx.name}. Pero si me pides un cliente, un papel o un dato, te lo busco de una vez.`,
    rosa: `Ay, ${ctx.name}, esa no la entendí bien, pero no te preocupes: dime si es de cobros, de un cliente o de dinero y te ayudo con gusto.`
  };
  return done([replyOf(main, lines[main],
    [["Crear pagaré", "openPagareForm()"], ["Ver mi caja", "go('caja')"],
     ["Cobros de hoy", "go('cobros')"], ["Ayuda", "quickChat('¿Qué puedes hacer?')"]])], "charla");
}
/* === FIN MOTOR DE CONVERSACIÓN === */

/* ---------- Chat vivo del equipo ---------- */
let chatMemory = { lastTopic: null, lastOffer: null };
let typingWho = null;        // { icon, name } mientras un empleado «escribe»
let chatQueue = Promise.resolve();
let welcomeShown = false;    // bienvenida del equipo, una vez por sesión

function chatContext() {
  const s = ownerStats(currentUser);
  const fullName = ownerName(currentUser);
  const firstName = fullName.split(" ")[0];
  return {
    name: firstName,
    callName: firstName === "Mapache" ? "jefe" : firstName,
    hour: hourDO(),
    turn: state.chat.length,
    pending: state.approvals.filter(a => a.owner === currentUser && a.status === "pendiente").length,
    overdue: s.overdue.length,
    dueToday: state.loans.filter(l => l.status === "activo" && daysBetween(l.nextDue, today()) >= 0).length,
    clients: state.clients.length,
    activeLoans: s.loans.length,
    cash: money(cashOf(currentUser).available),
    lendable: money(s.lendable),
    reserve: money(s.reserve),
    personal: money(cashOf(currentUser).personal),
    inStreet: money(s.inStreet),
    memory: chatMemory
  };
}
function queueReplies(replies, transient) {
  chatQueue = chatQueue.then(async () => {
    for (const r of replies) {
      typingWho = { icon: r.icon, name: r.name };
      scrollChatNext = true;
      if (tab === "equipo") renderEquipo();
      await new Promise(res => setTimeout(res, 650 + Math.min(700, r.text.length * 4)));
      typingWho = null;
      state.chat.push({ icon: r.icon, name: r.name, text: r.text,
        actions: r.actions || [], transient: !!transient });
      saveChat();
      scrollChatNext = true;
      if (tab === "equipo") renderEquipo();
      if (r.executeAction) {
        await new Promise(res => setTimeout(res, 350));
        try { Function(r.executeAction)(); } catch (e) { console.warn("acción del chat:", e); }
      }
    }
  });
  return chatQueue;
}
function sendChat(ev) {
  ev.preventDefault();
  const input = document.getElementById("chat-input");
  const text = input ? input.value.trim() : "";
  if (!text) return false;
  if (input) input.value = "";
  state.chat.push({ me: true, text });
  saveChat();
  scrollChatNext = true;
  renderEquipo();
  const result = buildChatReplies(text, chatContext());
  chatMemory = { lastTopic: result.topic, lastOffer: result.offer };
  queueReplies(result.replies);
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
    toast("Bienvenido/a, " + ownerName(currentUser));
  } catch (e) {
    showLogin("No se pudieron cargar los datos: " + ((e && e.message) || e));
  } finally {
    loginLoading.classList.add("hidden");
  }
}
async function signOut() {
  try { await sb.auth.signOut(); } catch (e) { /* sesión local se limpia igual */ }
  state = emptyState(); OWNERS = {}; welcomeShown = false; typingWho = null;
  chatMemory = { lastTopic: null, lastOffer: null };
  showLogin("");
  toast("Sesión cerrada. Hasta el próximo lote.");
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
document.querySelectorAll(".tab").forEach(b => b.addEventListener("click", () =>
  b.dataset.tab === "mas" ? openMas() : go(b.dataset.tab)));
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

/* Service worker con actualización controlada: si se publica una versión
   nueva, toma control (skipWaiting + clients.claim en sw.js) y la página se
   recarga UNA sola vez para mostrar el diseño nuevo, sin bucles. */
if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
  let swReloading = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (swReloading) return;
    // Primera instalación: no había controlador anterior, no hace falta recargar.
    if (!sessionStorage.getItem("pc_sw_controlled")) {
      sessionStorage.setItem("pc_sw_controlled", "1");
      return;
    }
    if (sessionStorage.getItem("pc_sw_reloaded")) return;
    sessionStorage.setItem("pc_sw_reloaded", "1");
    swReloading = true;
    location.reload();
  });
  if (navigator.serviceWorker.controller) {
    sessionStorage.setItem("pc_sw_controlled", "1");
  }
  navigator.serviceWorker.register("sw.js", { updateViaCache: "none" })
    .then(reg => {
      // Revisar si hay versión nueva al abrir y cada vez que la app vuelve al frente.
      reg.update().catch(() => {});
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") reg.update().catch(() => {});
      });
    })
    .catch(() => {});
}
