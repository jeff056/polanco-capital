-- ============================================================================
-- Polanco Capital — Fase 3: corrección de los 6 puntos críticos del jurado
-- Ejecutar DESPUÉS de schema.sql y fase2-rpc.sql. Idempotente en lo posible:
-- puede re-ejecutarse sin duplicar columnas/índices; las funciones se reemplazan.
--
-- ORDEN DE DESPLIEGUE: ejecutar ESTE SQL primero y publicar la app nueva después.
-- La app fase 3 exige estas RPC (ya no usa escrituras directas de dinero).
--
-- Modelo de interés por fecha:
--   loans.interest_pending = interés acumulado NO pagado hasta
--   loans.interest_accrued_through (fin del último período ya acumulado).
--   El interés efectivo hoy = interest_pending + períodos mensuales completos
--   vencidos después de interest_accrued_through × interés mensual vigente
--   (fijo: sobre principal; restante: sobre saldo capital actual).
--   Ejemplo: RD$10,000 al 10%, interest_pending=1,000 acumulado hasta el
--   primer vencimiento; 6 meses después hay 5 períodos más = RD$6,000.
--   register_payment materializa el acumulado antes de repartir, así un pago
--   parcial de interés no duplica períodos ya cobrados.
-- ============================================================================

begin;

-- ---------- 4) Cédula obligatoria (clientes nuevos) y anti-duplicados ----------
alter table public.clients add column if not exists cedula text;
alter table public.clients add column if not exists cedula_normalized text;

update public.clients
set cedula_normalized = nullif(regexp_replace(coalesce(cedula, ''), '\D', '', 'g'), '')
where cedula_normalized is null and cedula is not null;

create unique index if not exists clients_cedula_normalized_unique
  on public.clients (cedula_normalized)
  where cedula_normalized is not null;

-- Los clientes preexistentes sin cédula no se borran ni se inventan datos:
-- la app pide completarla y create_loan_request bloquea préstamos nuevos
-- hasta que exista. Los clientes nuevos nacen con cédula vía create_client.

-- ---------- 1/2/4) Columnas de cartera vieja, interés y checklist ----------
alter table public.loans add column if not exists interest_accrued_through date;
alter table public.loans add column if not exists guarantee_description text;
alter table public.loans add column if not exists credit_checked_at date;
alter table public.loans add column if not exists cedula_photo_received boolean not null default false;
alter table public.loans add column if not exists references_confirmed boolean not null default false;
alter table public.loans add column if not exists history_summary text;
alter table public.loans add column if not exists origin text not null default 'nuevo';

update public.loans
set interest_accrued_through = next_due_date
where interest_accrued_through is null;

alter table public.loans alter column interest_accrued_through set not null;
alter table public.loans alter column interest_accrued_through set default current_date;

-- Estado 'borrador' para «Cambiar» (devuelve a edición, no bloquea al cliente)
-- y 'cancelado'. El índice one_active_loan_per_client solo cubre
-- pendiente/activo, así que un borrador libera al cliente.
alter table public.loans drop constraint if exists loans_status_check;
alter table public.loans add constraint loans_status_check
  check (status in ('pendiente','activo','saldado','rechazado','borrador','cancelado'));

alter table public.loans drop constraint if exists loans_origin_check;
alter table public.loans add constraint loans_origin_check
  check (origin in ('nuevo','carga_inicial'));

alter table public.loans drop constraint if exists loans_amounts_nonnegative;
alter table public.loans add constraint loans_amounts_nonnegative check (
  principal > 0 and balance_capital >= 0 and balance_capital <= principal
  and interest_pending >= 0 and rate_monthly >= 0 and rate_monthly <= 50
  and mora_paid >= 0 and mora_forgiven >= 0
);

-- ---------- 3/5) Pagos: idempotencia, foto previa para reversa, partes >= 0 --
alter table public.payments add column if not exists idempotency_key uuid;
alter table public.payments add column if not exists voided_at timestamptz;
alter table public.payments add column if not exists voided_by uuid references public.profiles(id);
-- Foto del préstamo ANTES del pago: void_payment restaura exactamente esto.
alter table public.payments add column if not exists loan_status_before text;
alter table public.payments add column if not exists balance_before numeric(14,2);
alter table public.payments add column if not exists interest_pending_before numeric(14,2);
alter table public.payments add column if not exists interest_accrued_through_before date;
alter table public.payments add column if not exists next_due_before date;
alter table public.payments add column if not exists mora_paid_before numeric(14,2);
alter table public.payments add column if not exists mora_forgiven_before numeric(14,2);
alter table public.payments add column if not exists client_completed_before int;

create unique index if not exists payments_idempotency_key_unique
  on public.payments (idempotency_key)
  where idempotency_key is not null;

alter table public.payments drop constraint if exists payments_parts_nonnegative;
alter table public.payments add constraint payments_parts_nonnegative check (
  amount > 0 and mora_part >= 0 and interest_part >= 0 and capital_part >= 0
  and amount = mora_part + interest_part + capital_part
);

-- ============================================================================
-- Helpers internos (no ejecutables por authenticated directamente)
-- ============================================================================
create or replace function public.pc_normalize_cedula(p_cedula text)
returns text language sql immutable as $$
  select nullif(regexp_replace(coalesce(p_cedula, ''), '\D', '', 'g'), '');
$$;

create or replace function public.pc_monthly_interest(p_loan public.loans)
returns numeric language sql immutable as $$
  select round((case when p_loan.interest_method = 'fijo'
                     then p_loan.principal else p_loan.balance_capital end)
               * p_loan.rate_monthly / 100, 2);
$$;

-- Períodos mensuales completos vencidos después de p_through hasta p_as_of.
create or replace function public.pc_periods_after(p_through date, p_as_of date)
returns int language plpgsql immutable as $$
declare v_n int := 0;
begin
  if p_through is null or p_as_of is null then return 0; end if;
  while (p_through + ((v_n + 1) || ' months')::interval)::date <= p_as_of
        and v_n < 600 loop
    v_n := v_n + 1;
  end loop;
  return v_n;
end $$;

create or replace function public.pc_effective_interest(p_loan public.loans, p_as_of date)
returns numeric language sql stable as $$
  select case when p_loan.status <> 'activo' then p_loan.interest_pending
    else p_loan.interest_pending
         + public.pc_periods_after(p_loan.interest_accrued_through, p_as_of)
           * public.pc_monthly_interest(p_loan)
  end;
$$;

-- Mora debida hoy: RD$50/semana tras 3 días de gracia, tope RD$500,
-- solo modalidad nueva, menos mora ya pagada/perdonada del período.
create or replace function public.pc_mora_due(p_loan public.loans, p_as_of date)
returns numeric language plpgsql stable as $$
declare v_late int; v_weeks int; v_gross numeric;
begin
  if p_loan.modality <> 'nueva' or p_loan.status <> 'activo' then return 0; end if;
  v_late := p_as_of - p_loan.next_due_date;
  if v_late <= 3 then return 0; end if;
  v_weeks := ceil((v_late - 3) / 7.0)::int;
  v_gross := least(500, v_weeks * 50);
  return greatest(0, v_gross - p_loan.mora_paid - p_loan.mora_forgiven);
end $$;

-- Checklist de garantía por nivel + semáforo. p_existing=true en carga
-- inicial: la deuda ya existe, no se bloquea por semáforo/escalera, pero
-- sí se exige describir la garantía cuando el nivel la requiere.
create or replace function public.pc_validate_guarantee(
  p_amount numeric, p_traffic text, p_guarantee text, p_guarantor text,
  p_guarantee_description text, p_credit_checked_at date,
  p_cedula_photo boolean, p_references_confirmed boolean,
  p_signed boolean, p_existing boolean
) returns void language plpgsql stable as $$
begin
  if not p_existing and p_traffic = 'rojo' then
    raise exception 'Vera marcó rojo: no se presta a este cliente';
  end if;
  if not coalesce(p_signed, false) then
    raise exception 'Sin firma de los dos papeles no se entrega dinero';
  end if;
  if not coalesce(p_cedula_photo, false) then
    raise exception 'Checklist incompleto: falta foto de cédula recibida';
  end if;
  if not coalesce(p_references_confirmed, false) then
    raise exception 'Checklist incompleto: faltan referencias confirmadas';
  end if;
  if p_credit_checked_at is not null and p_credit_checked_at > current_date then
    raise exception 'La fecha del reporte de crédito no puede ser futura';
  end if;
  if p_amount > 5000 and p_credit_checked_at is null then
    raise exception 'Desde RD$5,001 el checklist exige reporte de crédito verificado en vivo (fecha)';
  end if;
  if p_amount > 25000 and p_guarantee <> 'garantia_real' then
    raise exception 'Más de RD$25,000 solo con garantía real en mano o notario';
  end if;
  if p_amount >= 20000 and p_amount <= 25000
     and p_guarantee not in ('fiador','garantia_mano','garantia_real') then
    raise exception 'Desde RD$20,000: fiador solidario o garantía en mano';
  end if;
  if not p_existing and p_traffic = 'amarillo' and p_amount > 5000
     and p_guarantee not in ('fiador','garantia_mano','garantia_real') then
    raise exception 'Vera marcó amarillo: desde RD$5,001 exige fiador o garantía';
  end if;
  if p_guarantee = 'fiador' and nullif(btrim(coalesce(p_guarantor,'')),'') is null then
    raise exception 'Falta el nombre del fiador solidario';
  end if;
  if p_guarantee in ('garantia_mano','garantia_real')
     and nullif(btrim(coalesce(p_guarantee_description,'')),'') is null then
    raise exception 'Describe la garantía en custodia (qué documentos u objeto quedan en mano)';
  end if;
end $$;

revoke all on function public.pc_normalize_cedula(text) from public, anon, authenticated;
revoke all on function public.pc_monthly_interest(public.loans) from public, anon, authenticated;
revoke all on function public.pc_periods_after(date,date) from public, anon, authenticated;
revoke all on function public.pc_effective_interest(public.loans,date) from public, anon, authenticated;
revoke all on function public.pc_mora_due(public.loans,date) from public, anon, authenticated;
revoke all on function public.pc_validate_guarantee(numeric,text,text,text,text,date,boolean,boolean,boolean,boolean) from public, anon, authenticated;

-- ============================================================================
-- RPC públicas (authenticated; verifican dueño por dentro)
-- ============================================================================

-- Auditoría desde la app (p. ej. Norma generó un pagaré)
create or replace function public.log_audit(p_action text, p_detail text)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_owner() then raise exception 'Solo un dueño puede registrar auditoría'; end if;
  insert into public.audit_log (actor_id, action, detail)
  values (auth.uid(), left(coalesce(p_action,''), 300), left(p_detail, 500));
end $$;

-- ---------- Cliente con cédula obligatoria y anti-duplicados ----------
create or replace function public.create_client(
  p_full_name text, p_cedula text, p_phone text, p_address text,
  p_references text, p_traffic text, p_credit_checked_at date, p_notes text
) returns uuid language plpgsql security definer set search_path = public as $$
declare v_cedula text := public.pc_normalize_cedula(p_cedula); v_id uuid;
begin
  if not public.is_owner() then raise exception 'Solo un dueño puede crear clientes'; end if;
  if nullif(btrim(coalesce(p_full_name,'')),'') is null then raise exception 'Falta el nombre del cliente'; end if;
  if v_cedula is null or length(v_cedula) <> 11 then
    raise exception 'Cédula obligatoria: debe tener 11 dígitos';
  end if;
  if exists (select 1 from public.clients where cedula_normalized = v_cedula) then
    raise exception 'Ya existe un cliente con esa cédula: es el mismo cliente, no lo dupliques';
  end if;
  if p_traffic not in ('verde','amarillo','rojo') then raise exception 'Semáforo inválido'; end if;
  insert into public.clients (full_name, cedula, cedula_normalized, phone, address,
    references_text, traffic_light, credit_checked_at, notes, created_by)
  values (btrim(p_full_name), btrim(p_cedula), v_cedula, btrim(coalesce(p_phone,'')),
    nullif(btrim(coalesce(p_address,'')),''), nullif(btrim(coalesce(p_references,'')),''),
    p_traffic, p_credit_checked_at, nullif(btrim(coalesce(p_notes,'')),''), auth.uid())
  returning id into v_id;
  insert into public.audit_log (actor_id, action, detail)
  values (auth.uid(), 'Pepe abrió expediente', btrim(p_full_name));
  return v_id;
end $$;

-- Completar/corregir cédula y semáforo de un cliente existente
create or replace function public.update_client(
  p_client_id uuid, p_cedula text, p_traffic text, p_credit_checked_at date
) returns void language plpgsql security definer set search_path = public as $$
declare v_cedula text := public.pc_normalize_cedula(p_cedula);
begin
  if not public.is_owner() then raise exception 'Solo un dueño puede editar clientes'; end if;
  if v_cedula is null or length(v_cedula) <> 11 then
    raise exception 'Cédula obligatoria: debe tener 11 dígitos';
  end if;
  if exists (select 1 from public.clients
             where cedula_normalized = v_cedula and id <> p_client_id) then
    raise exception 'Ya existe otro cliente con esa cédula';
  end if;
  if p_traffic not in ('verde','amarillo','rojo') then raise exception 'Semáforo inválido'; end if;
  update public.clients set cedula = btrim(p_cedula), cedula_normalized = v_cedula,
    traffic_light = p_traffic,
    credit_checked_at = coalesce(p_credit_checked_at, credit_checked_at)
  where id = p_client_id;
  if not found then raise exception 'Cliente no encontrado'; end if;
  insert into public.audit_log (actor_id, action, detail)
  values (auth.uid(), 'Actualizó expediente (cédula/semáforo)',
          (select full_name from public.clients where id = p_client_id));
end $$;

-- ---------- Ajuste de caja guiado (solo la propia) ----------
create or replace function public.adjust_cash(p_amount numeric, p_reason text)
returns void language plpgsql security definer set search_path = public as $$
declare v_old numeric;
begin
  if not public.is_owner() then raise exception 'Solo un dueño ajusta su caja'; end if;
  if p_amount is null or p_amount < 0 then raise exception 'La caja no puede ser negativa'; end if;
  if nullif(btrim(coalesce(p_reason,'')),'') is null then raise exception 'El ajuste de caja necesita motivo'; end if;
  select cash_available into v_old from public.profiles where id = auth.uid() for update;
  update public.profiles set cash_available = p_amount where id = auth.uid();
  insert into public.audit_log (actor_id, action, detail)
  values (auth.uid(), 'Ajustó su caja de ' || v_old::text || ' a ' || p_amount::text,
          btrim(p_reason));
end $$;

-- ---------- Préstamo nuevo: valida TODO en servidor ----------
drop function if exists public.create_loan_request(uuid,text,numeric,numeric,text,int,date,text,text,numeric,text,text);
create or replace function public.create_loan_request(
  p_client_id uuid, p_modality text, p_principal numeric,
  p_rate_monthly numeric, p_interest_method text, p_term_months int,
  p_next_due_date date, p_guarantee_type text, p_guarantor_name text,
  p_guarantee_description text, p_credit_checked_at date,
  p_cedula_photo boolean, p_references_confirmed boolean,
  p_title text, p_detail text
) returns uuid language plpgsql security definer set search_path = public as $$
declare
  c public.clients%rowtype; v_loan_id uuid; v_limit numeric;
  v_cash numeric; v_street numeric; v_reserve numeric; v_lendable numeric;
  v_interest numeric;
begin
  if not public.is_owner() then raise exception 'Solo un dueño puede crear préstamos'; end if;
  select * into c from public.clients where id = p_client_id;
  if not found then raise exception 'Cliente no encontrado'; end if;
  if c.cedula_normalized is null or length(c.cedula_normalized) <> 11 then
    raise exception 'El cliente no tiene cédula registrada: complétala en Clientes antes de prestar';
  end if;
  if p_modality not in ('vieja','nueva') then raise exception 'Modalidad inválida'; end if;
  if p_principal is null or p_principal <= 0 then raise exception 'Monto inválido'; end if;
  if p_rate_monthly is null or p_rate_monthly < 0 or p_rate_monthly > 50 then
    raise exception 'Interés mensual fuera de rango';
  end if;
  if p_interest_method not in ('fijo','restante') then raise exception 'Método de interés inválido'; end if;
  if exists (select 1 from public.loans where client_id = p_client_id
             and status in ('pendiente','activo')) then
    raise exception 'Ese cliente ya tiene una deuda activa: una sola deuda por cliente';
  end if;
  perform public.pc_validate_guarantee(p_principal, c.traffic_light, p_guarantee_type,
    p_guarantor_name, p_guarantee_description, p_credit_checked_at,
    p_cedula_photo, p_references_confirmed, true, false);
  v_limit := (array[5000,10000,15000,20000,25000])[least(c.loans_completed,4)+1];
  if p_principal > v_limit and p_guarantee_type <> 'garantia_real' then
    raise exception 'Supera su escalera (%) sin garantía real en mano', v_limit;
  end if;
  select cash_available into v_cash from public.profiles where id = auth.uid();
  select coalesce(sum(balance_capital),0) into v_street from public.loans
    where owner_id = auth.uid() and status = 'activo';
  v_reserve := round((v_cash + v_street) * 0.10, 2);
  v_lendable := greatest(0, v_cash - v_reserve);
  if p_principal > v_lendable then
    raise exception 'Supera tu disponible tras la reserva del 10% (%): solo se presta del capital recuperado', v_lendable;
  end if;
  v_interest := round(p_principal * p_rate_monthly / 100, 2);
  insert into public.loans (client_id, owner_id, modality, principal, balance_capital,
    interest_pending, interest_accrued_through, rate_monthly, interest_method,
    term_months, start_date, next_due_date, guarantee_type, guarantor_name,
    guarantee_description, credit_checked_at, cedula_photo_received,
    references_confirmed, signed_papers, status, origin)
  values (p_client_id, auth.uid(), p_modality, p_principal, p_principal,
    v_interest, p_next_due_date, p_rate_monthly, p_interest_method,
    case when p_modality = 'nueva' then coalesce(p_term_months,3) else null end,
    current_date, p_next_due_date, p_guarantee_type,
    nullif(btrim(coalesce(p_guarantor_name,'')),''),
    nullif(btrim(coalesce(p_guarantee_description,'')),''),
    p_credit_checked_at, coalesce(p_cedula_photo,false),
    coalesce(p_references_confirmed,false), true, 'pendiente', 'nuevo')
  returning id into v_loan_id;
  if nullif(btrim(coalesce(p_guarantee_description,'')),'') is not null then
    insert into public.guarantees (loan_id, description)
    values (v_loan_id, btrim(p_guarantee_description));
  end if;
  insert into public.approvals (owner_id, type, loan_id, title, detail, prepared_by, verified_by)
  values (auth.uid(), 'prestamo', v_loan_id, p_title, p_detail,
          'Vera + Norma', 'Lumen verificó escalera, semáforo, garantía y capital disponible');
  insert into public.audit_log (actor_id, action, detail)
  values (auth.uid(), 'Solicitud de préstamo creada', p_title);
  return v_loan_id;
end $$;

-- ---------- 1) Carga inicial / cartera vieja (sin tocar la caja) ----------
create or replace function public.load_existing_loan(
  p_client_id uuid, p_modality text, p_principal numeric, p_balance numeric,
  p_interest_accumulated numeric, p_rate_monthly numeric, p_interest_method text,
  p_term_months int, p_start_date date, p_next_due_date date,
  p_guarantee_type text, p_guarantor_name text, p_guarantee_description text,
  p_credit_checked_at date, p_cedula_photo boolean, p_references_confirmed boolean,
  p_history_summary text
) returns uuid language plpgsql security definer set search_path = public as $$
declare c public.clients%rowtype; v_loan_id uuid; v_through date;
begin
  if not public.is_owner() then raise exception 'Solo un dueño carga su cartera'; end if;
  select * into c from public.clients where id = p_client_id;
  if not found then raise exception 'Cliente no encontrado'; end if;
  if c.cedula_normalized is null or length(c.cedula_normalized) <> 11 then
    raise exception 'El cliente no tiene cédula registrada: complétala antes de cargar su deuda';
  end if;
  if p_modality not in ('vieja','nueva') then raise exception 'Modalidad inválida'; end if;
  if p_principal is null or p_principal <= 0 then raise exception 'Monto original inválido'; end if;
  if p_balance is null or p_balance <= 0 or p_balance > p_principal then
    raise exception 'El saldo capital actual debe ser mayor que cero y no superar el monto original';
  end if;
  if p_interest_accumulated is null or p_interest_accumulated < 0 then
    raise exception 'Interés acumulado inválido';
  end if;
  if p_rate_monthly is null or p_rate_monthly < 0 or p_rate_monthly > 50 then
    raise exception 'Interés mensual fuera de rango';
  end if;
  if p_start_date is null or p_next_due_date is null then
    raise exception 'Faltan fecha de inicio o próximo vencimiento';
  end if;
  if exists (select 1 from public.loans where client_id = p_client_id
             and status in ('pendiente','activo')) then
    raise exception 'Ese cliente ya tiene una deuda activa en la app';
  end if;
  perform public.pc_validate_guarantee(p_balance, c.traffic_light, p_guarantee_type,
    p_guarantor_name, p_guarantee_description, p_credit_checked_at,
    p_cedula_photo, p_references_confirmed, true, true);
  -- El interés cargado es el acumulado A HOY incluyendo el período que vence
  -- en p_next_due_date; el corte queda en el fin de ese período para que el
  -- motor sume el próximo mes recién al vencer el siguiente.
  v_through := p_next_due_date;
  while v_through < current_date loop
    v_through := (v_through + interval '1 month')::date;
  end loop;
  insert into public.loans (client_id, owner_id, modality, principal, balance_capital,
    interest_pending, interest_accrued_through, rate_monthly, interest_method,
    term_months, start_date, next_due_date, guarantee_type, guarantor_name,
    guarantee_description, credit_checked_at, cedula_photo_received,
    references_confirmed, history_summary, signed_papers, status, origin)
  values (p_client_id, auth.uid(), p_modality, p_principal, p_balance,
    p_interest_accumulated, v_through, p_rate_monthly, p_interest_method,
    case when p_modality = 'nueva' then p_term_months else null end,
    p_start_date, p_next_due_date, p_guarantee_type,
    nullif(btrim(coalesce(p_guarantor_name,'')),''),
    nullif(btrim(coalesce(p_guarantee_description,'')),''),
    p_credit_checked_at, coalesce(p_cedula_photo,false),
    coalesce(p_references_confirmed,false),
    nullif(btrim(coalesce(p_history_summary,'')),''), true, 'activo', 'carga_inicial')
  returning id into v_loan_id;
  if nullif(btrim(coalesce(p_guarantee_description,'')),'') is not null then
    insert into public.guarantees (loan_id, description)
    values (v_loan_id, btrim(p_guarantee_description));
  end if;
  -- Sin aprobación de desembolso y SIN descontar caja: el dinero salió antes.
  insert into public.audit_log (actor_id, action, detail)
  values (auth.uid(), 'Carga inicial de cartera',
          c.full_name || ' · saldo ' || p_balance::text
          || ' · interés acumulado ' || p_interest_accumulated::text
          || coalesce(' · ' || nullif(btrim(coalesce(p_history_summary,'')),''), ''));
  return v_loan_id;
end $$;

-- ---------- Editar un borrador («Cambiar») y reenviar a aprobación ----------
create or replace function public.update_loan_request(
  p_loan_id uuid, p_modality text, p_principal numeric, p_rate_monthly numeric,
  p_interest_method text, p_term_months int, p_next_due_date date,
  p_guarantee_type text, p_guarantor_name text, p_guarantee_description text,
  p_credit_checked_at date, p_cedula_photo boolean, p_references_confirmed boolean,
  p_title text, p_detail text
) returns void language plpgsql security definer set search_path = public as $$
declare l public.loans%rowtype; c public.clients%rowtype; v_limit numeric;
begin
  select * into l from public.loans where id = p_loan_id for update;
  if not found then raise exception 'Préstamo no encontrado'; end if;
  if l.owner_id <> auth.uid() then raise exception 'Solo el dueño edita su solicitud'; end if;
  if l.status <> 'borrador' then raise exception 'Solo se edita una solicitud devuelta con «Cambiar»'; end if;
  select * into c from public.clients where id = l.client_id;
  if exists (select 1 from public.loans where client_id = l.client_id and id <> p_loan_id
             and status in ('pendiente','activo')) then
    raise exception 'Ese cliente ya tiene otra deuda activa';
  end if;
  perform public.pc_validate_guarantee(p_principal, c.traffic_light, p_guarantee_type,
    p_guarantor_name, p_guarantee_description, p_credit_checked_at,
    p_cedula_photo, p_references_confirmed, true, false);
  v_limit := (array[5000,10000,15000,20000,25000])[least(c.loans_completed,4)+1];
  if p_principal > v_limit and p_guarantee_type <> 'garantia_real' then
    raise exception 'Supera su escalera (%) sin garantía real en mano', v_limit;
  end if;
  update public.loans set modality = p_modality, principal = p_principal,
    balance_capital = p_principal,
    interest_pending = round(p_principal * p_rate_monthly / 100, 2),
    interest_accrued_through = p_next_due_date, rate_monthly = p_rate_monthly,
    interest_method = p_interest_method,
    term_months = case when p_modality = 'nueva' then coalesce(p_term_months,3) else null end,
    next_due_date = p_next_due_date, guarantee_type = p_guarantee_type,
    guarantor_name = nullif(btrim(coalesce(p_guarantor_name,'')),''),
    guarantee_description = nullif(btrim(coalesce(p_guarantee_description,'')),''),
    credit_checked_at = p_credit_checked_at,
    cedula_photo_received = coalesce(p_cedula_photo,false),
    references_confirmed = coalesce(p_references_confirmed,false),
    status = 'pendiente'
  where id = p_loan_id;
  insert into public.approvals (owner_id, type, loan_id, title, detail, prepared_by, verified_by)
  values (auth.uid(), 'prestamo', p_loan_id, p_title, p_detail,
          'Vera + Norma', 'Lumen verificó la solicitud corregida');
  insert into public.audit_log (actor_id, action, detail)
  values (auth.uid(), 'Corrigió y reenvió solicitud', p_title);
end $$;

create or replace function public.cancel_loan_request(p_loan_id uuid)
returns void language plpgsql security definer set search_path = public as $$
declare l public.loans%rowtype;
begin
  select * into l from public.loans where id = p_loan_id for update;
  if not found then raise exception 'Préstamo no encontrado'; end if;
  if l.owner_id <> auth.uid() then raise exception 'Solo el dueño cancela su solicitud'; end if;
  if l.status not in ('borrador','pendiente') then
    raise exception 'Solo se cancela una solicitud sin desembolsar';
  end if;
  update public.loans set status = 'cancelado' where id = p_loan_id;
  update public.approvals set status = 'rechazada', decided_at = now()
  where loan_id = p_loan_id and status = 'pendiente';
  insert into public.audit_log (actor_id, action, detail)
  values (auth.uid(), 'Canceló solicitud de préstamo',
          (select full_name from public.clients where id = l.client_id));
end $$;

-- ---------- Decidir aprobación: «Cambiar» devuelve a borrador ----------
create or replace function public.decide_approval(p_approval_id uuid, p_decision text)
returns void language plpgsql security definer set search_path = public as $$
declare a public.approvals%rowtype; l public.loans%rowtype;
begin
  if p_decision not in ('aprobada','rechazada','cambiar') then
    raise exception 'Decisión inválida: %', p_decision;
  end if;
  select * into a from public.approvals where id = p_approval_id for update;
  if not found then raise exception 'Aprobación no encontrada'; end if;
  if a.owner_id <> auth.uid() then raise exception 'Solo el dueño del capital aprueba lo suyo'; end if;
  if a.status <> 'pendiente' then raise exception 'Esta aprobación ya fue decidida'; end if;
  if a.type = 'prestamo' and a.loan_id is not null then
    select * into l from public.loans where id = a.loan_id for update;
    if l.status <> 'pendiente' then raise exception 'La solicitud ya no está pendiente'; end if;
    if p_decision = 'aprobada' then
      if (select cash_available from public.profiles where id = auth.uid()) < l.principal then
        raise exception 'Tu caja no cubre el desembolso; ajusta tu caja primero';
      end if;
      update public.loans set status = 'activo', start_date = current_date where id = l.id;
      update public.profiles set cash_available = cash_available - l.principal
        where id = auth.uid();
    elsif p_decision = 'rechazada' then
      update public.loans set status = 'rechazado' where id = l.id;
    else -- cambiar: borrador editable, el cliente queda libre
      update public.loans set status = 'borrador' where id = l.id;
    end if;
  end if;
  update public.approvals set status = p_decision, decided_at = now() where id = a.id;
  insert into public.audit_log (actor_id, action, detail)
  values (auth.uid(),
          case p_decision when 'aprobada' then 'Aprobó' when 'rechazada' then 'Rechazó'
               else 'Pidió cambiar' end || ': ' || a.title, null);
end $$;

-- ---------- Registrar pago: idempotente, interés por fecha, mora validada --
drop function if exists public.register_payment(uuid,numeric,numeric,numeric,numeric,text);
create or replace function public.register_payment(
  p_loan_id uuid, p_amount numeric, p_mora numeric,
  p_interest numeric, p_capital numeric, p_idempotency_key uuid
) returns uuid language plpgsql security definer set search_path = public as $$
declare
  l public.loans%rowtype; v_existing public.payments%rowtype;
  v_payment_id uuid; v_receipt text; v_max int;
  v_eff_interest numeric; v_mora_due numeric; v_periods int;
  v_balance numeric; v_interest_left numeric; v_through date;
  v_next_due date; v_mora_paid numeric; v_mora_forgiven numeric; v_status text;
  v_completed int;
begin
  if not public.is_owner() then raise exception 'Solo un dueño puede registrar pagos'; end if;
  if p_idempotency_key is null then raise exception 'Falta la clave de idempotencia del pago'; end if;
  -- Doble toque / doble móvil / reintento: mismo intento = mismo pago.
  select * into v_existing from public.payments where idempotency_key = p_idempotency_key;
  if found then
    if v_existing.loan_id <> p_loan_id or v_existing.amount <> p_amount
       or v_existing.mora_part <> p_mora or v_existing.interest_part <> p_interest
       or v_existing.capital_part <> p_capital then
      raise exception 'La clave de idempotencia ya se usó con otro pago';
    end if;
    return v_existing.id;
  end if;
  if p_amount is null or p_mora is null or p_interest is null or p_capital is null
     or p_amount <= 0 or p_mora < 0 or p_interest < 0 or p_capital < 0 then
    raise exception 'Montos inválidos: ninguna parte puede ser negativa';
  end if;
  if p_amount <> p_mora + p_interest + p_capital then
    raise exception 'El reparto no suma el monto recibido';
  end if;
  select * into l from public.loans where id = p_loan_id for update;
  if not found then raise exception 'Préstamo no encontrado'; end if;
  if l.status <> 'activo' then raise exception 'El préstamo no está activo'; end if;
  v_eff_interest := public.pc_effective_interest(l, current_date);
  v_mora_due := public.pc_mora_due(l, current_date);
  if p_mora > v_mora_due then
    raise exception 'La mora supera la debida hoy (%) con gracia y tope del reglamento', v_mora_due;
  end if;
  if p_interest > v_eff_interest then
    raise exception 'El interés supera el acumulado a hoy (%)', v_eff_interest;
  end if;
  if p_capital > l.balance_capital then
    raise exception 'El capital supera el saldo (%)', l.balance_capital;
  end if;
  select loans_completed into v_completed from public.clients where id = l.client_id;

  -- Recibo generado en servidor bajo candado: sin colisiones entre móviles.
  perform pg_advisory_xact_lock(hashtext('polanco-capital-receipt'));
  select coalesce(max(substring(receipt_number from 4)::int), 0) into v_max
  from public.payments where receipt_number ~ '^PC-[0-9]+$';
  v_receipt := 'PC-' || lpad((v_max + 1)::text, 4, '0');

  insert into public.payments (loan_id, owner_id, registered_by, amount,
    mora_part, interest_part, capital_part, receipt_number, idempotency_key,
    loan_status_before, balance_before, interest_pending_before,
    interest_accrued_through_before, next_due_before, mora_paid_before,
    mora_forgiven_before, client_completed_before)
  values (l.id, l.owner_id, auth.uid(), p_amount, p_mora, p_interest,
    p_capital, v_receipt, p_idempotency_key,
    l.status, l.balance_capital, l.interest_pending,
    l.interest_accrued_through, l.next_due_date, l.mora_paid,
    l.mora_forgiven, v_completed)
  returning id into v_payment_id;

  -- Materializar el acumulado: el corte avanza a los períodos ya vencidos
  -- para que el próximo cálculo no los vuelva a sumar.
  v_periods := public.pc_periods_after(l.interest_accrued_through, current_date);
  v_through := (l.interest_accrued_through + (v_periods || ' months')::interval)::date;
  v_balance := l.balance_capital - p_capital;
  v_interest_left := v_eff_interest - p_interest;
  v_next_due := l.next_due_date;
  v_mora_paid := l.mora_paid + p_mora;
  v_mora_forgiven := l.mora_forgiven;
  v_status := l.status;

  if v_balance <= 0 and v_interest_left <= 0 then
    v_status := 'saldado';
    update public.clients set loans_completed = loans_completed + 1 where id = l.client_id;
  elsif v_interest_left <= 0 and v_periods = 0 and v_eff_interest > 0 then
    -- Pagó por adelantado el interés del período en curso: el próximo
    -- período se acumula al vencer el siguiente mes, sin duplicar.
    v_next_due := (l.next_due_date + interval '1 month')::date;
    v_mora_paid := 0; v_mora_forgiven := 0;
  elsif v_interest_left <= 0 and v_periods > 0 then
    -- Se puso al día en interés acumulado: próximo vencimiento = fin del
    -- período siguiente al último acumulado.
    v_next_due := (v_through + interval '1 month')::date;
    v_mora_paid := 0; v_mora_forgiven := 0;
  end if;

  update public.loans set balance_capital = v_balance,
    interest_pending = v_interest_left, interest_accrued_through = v_through,
    next_due_date = v_next_due, mora_paid = v_mora_paid,
    mora_forgiven = v_mora_forgiven, status = v_status
  where id = l.id;

  update public.profiles set
    cash_available = cash_available + p_capital + p_interest / 2 + p_mora,
    personal_accumulated = personal_accumulated + p_interest / 2
  where id = l.owner_id;

  insert into public.audit_log (actor_id, action, detail)
  values (auth.uid(),
          case when l.owner_id = auth.uid() then 'Registró pago '
               else 'Registró pago ayudando en Cobros ' end || p_amount::text,
          v_receipt);
  return v_payment_id;
end $$;

-- ---------- 3) Anulación de pago con reversa atómica (solo dueño) ----------
create or replace function public.void_payment(p_payment_id uuid, p_reason text)
returns void language plpgsql security definer set search_path = public as $$
declare p public.payments%rowtype; l public.loans%rowtype;
begin
  if nullif(btrim(coalesce(p_reason,'')),'') is null then
    raise exception 'La anulación necesita motivo';
  end if;
  select * into p from public.payments where id = p_payment_id for update;
  if not found then raise exception 'Pago no encontrado'; end if;
  if p.owner_id <> auth.uid() then
    raise exception 'Solo el dueño del capital anula pagos de su caja';
  end if;
  if p.voided then raise exception 'Este pago ya está anulado'; end if;
  if p.balance_before is null then
    raise exception 'Pago anterior a la fase 3 sin foto previa: no se puede revertir con seguridad';
  end if;
  if exists (select 1 from public.payments
             where loan_id = p.loan_id and not voided
               and (created_at, id) > (p.created_at, p.id)) then
    raise exception 'Anula primero los pagos posteriores de este préstamo';
  end if;
  select * into l from public.loans where id = p.loan_id for update;
  -- Restaurar la foto exacta anterior al pago.
  update public.loans set status = p.loan_status_before,
    balance_capital = p.balance_before,
    interest_pending = p.interest_pending_before,
    interest_accrued_through = p.interest_accrued_through_before,
    next_due_date = p.next_due_before,
    mora_paid = p.mora_paid_before, mora_forgiven = p.mora_forgiven_before
  where id = l.id;
  if p.client_completed_before is not null then
    update public.clients set loans_completed = p.client_completed_before
    where id = l.client_id;
  end if;
  update public.profiles set
    cash_available = cash_available - p.capital_part - p.interest_part / 2 - p.mora_part,
    personal_accumulated = personal_accumulated - p.interest_part / 2
  where id = p.owner_id;
  update public.payments set voided = true, void_reason = btrim(p_reason),
    voided_at = now(), voided_by = auth.uid()
  where id = p.id;
  insert into public.audit_log (actor_id, action, detail)
  values (auth.uid(), 'Anuló pago ' || p.amount::text || ' (' || p.receipt_number || ')',
          btrim(p_reason));
end $$;

-- ---------- Perdonar mora validada en servidor ----------
create or replace function public.forgive_mora(p_loan_id uuid, p_amount numeric)
returns void language plpgsql security definer set search_path = public as $$
declare l public.loans%rowtype; v_due numeric;
begin
  select * into l from public.loans where id = p_loan_id for update;
  if not found then raise exception 'Préstamo no encontrado'; end if;
  if l.owner_id <> auth.uid() then
    raise exception 'Solo el dueño perdona la mora de su préstamo';
  end if;
  v_due := public.pc_mora_due(l, current_date);
  if p_amount is null or p_amount <= 0 or p_amount > v_due then
    raise exception 'La mora a perdonar supera la debida hoy (%)', v_due;
  end if;
  update public.loans set mora_forgiven = mora_forgiven + p_amount where id = l.id;
  insert into public.audit_log (actor_id, action, detail)
  values (auth.uid(), 'Perdonó mora ' || p_amount::text, null);
end $$;

-- Permisos de ejecución: solo authenticated (cada función verifica dueño).
revoke all on function public.log_audit(text,text) from public, anon;
revoke all on function public.create_client(text,text,text,text,text,text,date,text) from public, anon;
revoke all on function public.update_client(uuid,text,text,date) from public, anon;
revoke all on function public.adjust_cash(numeric,text) from public, anon;
revoke all on function public.create_loan_request(uuid,text,numeric,numeric,text,int,date,text,text,text,date,boolean,boolean,text,text) from public, anon;
revoke all on function public.load_existing_loan(uuid,text,numeric,numeric,numeric,numeric,text,int,date,date,text,text,text,date,boolean,boolean,text) from public, anon;
revoke all on function public.update_loan_request(uuid,text,numeric,numeric,text,int,date,text,text,text,date,boolean,boolean,text,text) from public, anon;
revoke all on function public.cancel_loan_request(uuid) from public, anon;
revoke all on function public.decide_approval(uuid,text) from public, anon;
revoke all on function public.register_payment(uuid,numeric,numeric,numeric,numeric,uuid) from public, anon;
revoke all on function public.void_payment(uuid,text) from public, anon;
revoke all on function public.forgive_mora(uuid,numeric) from public, anon;
grant execute on function public.log_audit(text,text) to authenticated;
grant execute on function public.create_client(text,text,text,text,text,text,date,text) to authenticated;
grant execute on function public.update_client(uuid,text,text,date) to authenticated;
grant execute on function public.adjust_cash(numeric,text) to authenticated;
grant execute on function public.create_loan_request(uuid,text,numeric,numeric,text,int,date,text,text,text,date,boolean,boolean,text,text) to authenticated;
grant execute on function public.load_existing_loan(uuid,text,numeric,numeric,numeric,numeric,text,int,date,date,text,text,text,date,boolean,boolean,text) to authenticated;
grant execute on function public.update_loan_request(uuid,text,numeric,numeric,text,int,date,text,text,text,date,boolean,boolean,text,text) to authenticated;
grant execute on function public.cancel_loan_request(uuid) to authenticated;
grant execute on function public.decide_approval(uuid,text) to authenticated;
grant execute on function public.register_payment(uuid,numeric,numeric,numeric,numeric,uuid) to authenticated;
grant execute on function public.void_payment(uuid,text) to authenticated;
grant execute on function public.forgive_mora(uuid,numeric) to authenticated;

-- ============================================================================
-- 5) Endurecimiento RLS: el dinero solo se mueve por RPC.
-- Queda: lectura compartida (profiles/clients/loans/guarantees/payments/
-- approvals propias/partner_loans/audit) para operar y exportar respaldo.
-- Se revoca toda escritura directa de authenticated en tablas de dinero y
-- expedientes; las RPC SECURITY DEFINER son el único camino de escritura.
-- Nota honesta: profiles_read sigue mostrando la caja del otro en datos
-- crudos (la UI solo resume); cerrarlo exige una vista y queda para fase 4.
-- ============================================================================
drop policy if exists profiles_update on public.profiles;
drop policy if exists clients_insert on public.clients;
drop policy if exists clients_update on public.clients;
drop policy if exists loans_insert on public.loans;
drop policy if exists loans_update on public.loans;
drop policy if exists guarantees_write on public.guarantees;
drop policy if exists payments_insert on public.payments;
drop policy if exists payments_update on public.payments;
drop policy if exists approvals_insert on public.approvals;
drop policy if exists approvals_update on public.approvals;
drop policy if exists partner_loans_insert on public.partner_loans;
drop policy if exists partner_loans_update on public.partner_loans;
drop policy if exists audit_insert on public.audit_log;

commit;

-- ============================================================================
-- MANUAL EN DASHBOARD (lo hace Mapache/padre, no este SQL):
--   Authentication → Providers/Settings: desactivar «Allow new users to
--   sign up» (registro público) — solo existen Mapache y Abismel.
--   Authentication → MFA: activar TOTP para ambas cuentas si el plan lo
--   permite. La app usa correo+clave; el MFA se enrola desde Supabase.
-- ============================================================================
