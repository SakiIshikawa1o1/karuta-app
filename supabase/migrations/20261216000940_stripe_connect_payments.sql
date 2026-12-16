begin;

alter table public.tournaments
  add column stripe_payments_enabled boolean not null default false;

create schema if not exists payment_private;
revoke all on schema payment_private from public, anon, authenticated;

create table public.stripe_organizer_accounts (
  organizer_id uuid not null references auth.users(id),
  livemode boolean not null,
  stripe_account_id text not null unique,
  primary key (organizer_id, livemode)
);

create table public.stripe_entry_payments (
  id uuid primary key default gen_random_uuid(),
  application_id uuid not null references public.applications(id),
  stripe_account_id text not null references public.stripe_organizer_accounts(stripe_account_id),
  title text not null,
  amount integer not null check (amount > 0),
  livemode boolean not null,
  state text not null default 'pending' check (state in ('pending', 'expired', 'paid')),
  stripe_session_id text unique,
  stripe_payment_intent_id text unique,
  created_at timestamptz not null default now(),
  paid_at timestamptz
);

create unique index stripe_entry_payments_active_idx
  on public.stripe_entry_payments (application_id) where state <> 'expired';

alter table public.stripe_organizer_accounts enable row level security;
alter table public.stripe_entry_payments enable row level security;
revoke all on public.stripe_organizer_accounts, public.stripe_entry_payments from public, anon, authenticated;
grant select, insert on public.stripe_organizer_accounts to service_role;
grant select, insert, update on public.stripe_entry_payments to service_role;

create function payment_private.guard_tournament_payment_settings()
returns trigger language plpgsql set search_path = '' as $$
begin
  if auth.uid() is not null and (
    (tg_op = 'INSERT' and new.stripe_payments_enabled)
    or (tg_op = 'UPDATE' and new.stripe_payments_enabled is distinct from old.stripe_payments_enabled)
  ) then
    raise exception 'Stripe の設定は大会編集画面の決済設定から変更してください。';
  end if;

  if new.stripe_payments_enabled and (
    new.allow_class_f or new.created_by is null
    or (tg_op = 'UPDATE' and new.created_by is distinct from old.created_by)
  ) then
    raise exception 'Stripe 利用中は、参加費が未設定の F 級の追加や受取人の変更ができません。';
  end if;
  return new;
end;
$$;

create trigger guard_tournament_payment_settings
before insert or update on public.tournaments
for each row execute function payment_private.guard_tournament_payment_settings();

-- Application RLS also allows applicants to update their own rows. Keep the
-- lottery decision and Stripe confirmation distinct from applicant actions.
create function payment_private.guard_application_payment()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := auth.uid();
  online boolean;
begin
  if actor is null then
    return new;
  end if;

  select t.stripe_payments_enabled into online
  from public.tournaments t where t.id = new.tournament_id for share;

  if tg_op = 'INSERT' then
    if new.status <> 'applied' then
      raise exception '新規申込は「申込済み」で登録してください。';
    end if;
    return new;
  end if;

  if new.id is distinct from old.id or new.user_id is distinct from old.user_id
     or new.tournament_id is distinct from old.tournament_id then
    raise exception '申込者と大会は変更できません。';
  end if;

  if new.class_level_id is distinct from old.class_level_id
     and not (old.status = 'cancelled' and new.status = 'applied') then
    raise exception '申込済みの級は変更できません。';
  end if;

  if new.status = old.status then
    return new;
  end if;

  if online and (
    old.status in ('confirmed', 'payment_confirmed')
    or new.status in ('confirmed', 'payment_confirmed', 'payment_confirming')
    or exists (
      select 1 from public.stripe_entry_payments p
      where p.application_id = old.id and p.state = 'pending'
    )
  ) then
    raise exception 'Stripe 決済中または確定後の申込状況は変更できません。';
  end if;

  if not coalesce(public.can_manage_application(old.id, actor), false)
     and not (
       old.user_id = actor and (
         (old.status = 'applied' and new.status = 'cancelled')
         or (old.status = 'cancelled' and new.status = 'applied')
         or (old.status = 'rejected' and new.status = 'rejected_acknowledged')
         or (not online and old.status in ('selected', 'payment_pending') and new.status = 'payment_confirming')
         or (not online and old.status = 'payment_confirming' and new.status = 'payment_pending')
       )
     ) then
    raise exception 'この申込状況に変更する権限がありません。';
  end if;

  return new;
end;
$$;

create trigger guard_application_payment
before insert or update on public.applications
for each row execute function payment_private.guard_application_payment();

revoke all on function payment_private.guard_tournament_payment_settings() from public, anon, authenticated;
revoke all on function payment_private.guard_application_payment() from public, anon, authenticated;

create function public.set_tournament_stripe_payments(
  p_tournament_id uuid, p_organizer uuid, p_livemode boolean, p_enabled boolean
) returns boolean language plpgsql set search_path = '' as $$
declare
  tournament public.tournaments%rowtype;
begin
  select * into tournament from public.tournaments
  where id = p_tournament_id and created_by = p_organizer for update;

  if not found then
    raise exception '大会の決済設定を変更する権限がありません。';
  end if;
  if tournament.stripe_payments_enabled = p_enabled then
    return p_enabled;
  end if;

  if p_enabled then
    if tournament.allow_class_f then
      raise exception '参加費が未設定の F 級を含む大会では Stripe 決済を有効にできません。';
    end if;
    if not exists (
      select 1 from public.stripe_organizer_accounts
      where organizer_id = p_organizer and livemode = p_livemode
    ) then
      raise exception 'Stripe アカウントを連携してください。';
    end if;
    if exists (
      select 1 from public.applications where tournament_id = tournament.id
      and status = 'payment_confirming'
    ) then
      raise exception '確認中の振込を処理してから Stripe 決済を有効にしてください。';
    end if;
  elsif exists (
    select 1 from public.stripe_entry_payments p
    join public.applications app on app.id = p.application_id
    where app.tournament_id = tournament.id and p.state in ('pending', 'paid')
  ) then
    raise exception 'Stripe 決済中または支払済みの申込がある大会では振込に戻せません。';
  end if;

  update public.tournaments set stripe_payments_enabled = p_enabled, updated_by = p_organizer
  where id = tournament.id;
  return p_enabled;
end;
$$;

create function public.reserve_stripe_entry_payment(
  p_application_id uuid, p_user_id uuid, p_livemode boolean
) returns public.stripe_entry_payments language plpgsql set search_path = '' as $$
declare
  app public.applications%rowtype;
  tournament public.tournaments%rowtype;
  payment public.stripe_entry_payments%rowtype;
  account_id text;
  grade text;
  fee integer;
begin
  select * into app from public.applications
  where id = p_application_id and user_id = p_user_id for update;

  if not found or app.status not in ('selected', 'payment_pending') then
    raise exception '支払い可能な申込が見つかりません。';
  end if;

  select * into tournament from public.tournaments
  where id = app.tournament_id for share;

  if not tournament.stripe_payments_enabled then
    raise exception 'この大会は Stripe 決済に対応していません。';
  end if;

  select * into payment from public.stripe_entry_payments
  where application_id = app.id and state = 'pending' for update;

  if found then
    if payment.livemode <> p_livemode then
      raise exception '決済モードを確認してください。';
    end if;
    if payment.stripe_session_id is not null or payment.created_at > now() - interval '5 minutes' then
      return payment;
    end if;
    -- A session URL is returned only after binding succeeds, so a stale,
    -- unbound reservation can be replaced without exposing a second URL.
    update public.stripe_entry_payments set state = 'expired' where id = payment.id;
  end if;

  select stripe_account_id into account_id from public.stripe_organizer_accounts
  where organizer_id = tournament.created_by and livemode = p_livemode;
  if account_id is null then
    raise exception '主催者の Stripe 設定を確認してください。';
  end if;

  select lower(replace(trim(code), '級', '')) into grade
  from public.class_levels where id = app.class_level_id;

  -- Match src/utils/classEntryFees.js. entry_fee is the tournament's lowest fee.
  fee := case grade when 'a' then 2500 when 'b' then 2500
    when 'c' then 2000 when 'd' then 2000 when 'e' then 1500 end;
  if not (case grade when 'a' then tournament.allow_class_a
    when 'b' then tournament.allow_class_b when 'c' then tournament.allow_class_c
    when 'd' then tournament.allow_class_d when 'e' then tournament.allow_class_e
    else false end) or fee is null then
    raise exception '申込級の参加費を確認できません。大会主催者へお問い合わせください。';
  end if;

  insert into public.stripe_entry_payments (application_id, stripe_account_id, title, amount, livemode)
  values (app.id, account_id, tournament.title, fee, p_livemode) returning * into payment;
  return payment;
end;
$$;

create function public.record_stripe_entry_session(
  p_attempt_id uuid, p_application_id uuid, p_session_id text, p_account_id text,
  p_amount integer, p_currency text, p_livemode boolean, p_state text, p_intent_id text
) returns text language plpgsql set search_path = '' as $$
declare
  payment public.stripe_entry_payments%rowtype;
  current_status text;
begin
  -- Use the same lock order as reservation and application status updates.
  select status into current_status from public.applications
  where id = p_application_id for update;

  select * into payment from public.stripe_entry_payments
  where id = p_attempt_id and application_id = p_application_id for update;

  if not found or payment.stripe_account_id is distinct from p_account_id
     or payment.amount is distinct from p_amount or p_currency is distinct from 'jpy'
     or payment.livemode is distinct from p_livemode or p_session_id is null
     or (payment.stripe_session_id is not null and payment.stripe_session_id <> p_session_id)
     or p_state is null or p_state not in ('pending', 'expired', 'paid')
     or (p_state = 'paid' and p_intent_id is null) then
    raise exception 'Stripe Checkout session does not match the entry payment';
  end if;

  if payment.state = 'paid' then
    return 'paid';
  end if;
  if payment.state = 'expired' then
    if p_state = 'paid' then
      raise exception 'Stripe reported a paid session for an expired entry payment';
    end if;
    return 'expired';
  end if;

  if p_state = 'paid' then
    if current_status not in ('selected', 'payment_pending') then
      raise exception 'Paid application has an unexpected status';
    end if;
    update public.applications set status = 'confirmed', updated_by = null where id = p_application_id;
    insert into public.application_status_logs (application_id, old_status, new_status)
    values (p_application_id, current_status, 'confirmed');
  end if;

  update public.stripe_entry_payments
  set stripe_session_id = p_session_id, state = p_state,
      stripe_payment_intent_id = case when p_state = 'paid' then p_intent_id end,
      paid_at = case when p_state = 'paid' then now() end
  where id = payment.id;
  return p_state;
end;
$$;

revoke all on function public.set_tournament_stripe_payments(uuid, uuid, boolean, boolean) from public, anon, authenticated;
revoke all on function public.reserve_stripe_entry_payment(uuid, uuid, boolean) from public, anon, authenticated;
revoke all on function public.record_stripe_entry_session(uuid, uuid, text, text, integer, text, boolean, text, text) from public, anon, authenticated;
grant execute on function public.set_tournament_stripe_payments(uuid, uuid, boolean, boolean) to service_role;
grant execute on function public.reserve_stripe_entry_payment(uuid, uuid, boolean) to service_role;
grant execute on function public.record_stripe_entry_session(uuid, uuid, text, text, integer, text, boolean, text, text) to service_role;

commit;
