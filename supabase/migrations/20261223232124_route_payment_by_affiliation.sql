begin;

create function payment_private.affiliation_uses_cashless_payment(p_user_id uuid)
returns boolean language sql stable set search_path = '' as $$
  select exists (
    select 1
    from public.profiles p
    join public.affiliations a on a.id = p.affiliation_id
    where p.id = p_user_id and a.payment_option_yen > 0
  );
$$;

revoke all on function payment_private.affiliation_uses_cashless_payment(uuid)
  from public, anon, authenticated;
grant usage on schema payment_private to service_role;
grant execute on function payment_private.affiliation_uses_cashless_payment(uuid) to service_role;

create function payment_private.guard_affiliation_manual_payment()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() = old.user_id and payment_private.affiliation_uses_cashless_payment(old.user_id) then
    raise exception '所属会の設定により、キャッシュレス決済をご利用ください。';
  end if;
  return new;
end;
$$;

revoke all on function payment_private.guard_affiliation_manual_payment() from public, anon, authenticated;

create trigger guard_affiliation_manual_payment
before update of status on public.applications
for each row when (old.status in ('selected', 'payment_pending') and new.status = 'payment_confirming')
execute function payment_private.guard_affiliation_manual_payment();

-- The payment rule uses the approved profile affiliation. Keep changes to it
-- in the existing admin and approval paths.
create function payment_private.guard_profile_affiliation()
returns trigger language plpgsql set search_path = '' as $$
begin
  if current_user = 'authenticated' and not coalesce(public.is_system_admin(), false)
     and (
       (tg_op = 'INSERT' and new.affiliation_id is not null)
       or (tg_op = 'UPDATE' and new.affiliation_id is distinct from old.affiliation_id)
     ) then
    raise insufficient_privilege using message = '所属会の変更は管理者にご依頼ください。';
  end if;
  return new;
end;
$$;

revoke all on function payment_private.guard_profile_affiliation() from public, anon, authenticated;

create trigger guard_profile_affiliation
before insert or update of affiliation_id on public.profiles
for each row execute function payment_private.guard_profile_affiliation();

create or replace function public.reserve_stripe_entry_payment(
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

  if not payment_private.affiliation_uses_cashless_payment(app.user_id) then
    raise exception '所属会の決済機能が無効です。';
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

commit;
