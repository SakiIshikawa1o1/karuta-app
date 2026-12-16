begin;

create or replace function payment_private.guard_application_payment()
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

  if not coalesce(public.can_manage_application(old.id, actor), false)
     and not (
       old.user_id = actor and (
         (old.status = 'applied' and new.status = 'cancelled')
         or (old.status = 'cancelled' and new.status = 'applied')
         or (old.status = 'rejected' and new.status = 'rejected_acknowledged')
         or (old.status in ('selected', 'payment_pending') and new.status = 'payment_confirming')
         or (old.status = 'payment_confirming' and new.status = 'payment_pending')
       )
     ) then
    raise exception 'この申込状況に変更する権限がありません。';
  end if;

  if online then
    if old.status in ('confirmed', 'payment_confirmed')
       or (new.status in ('confirmed', 'payment_confirmed')
           and not (old.status = 'payment_confirming' and new.status = 'confirmed'))
       or (new.status = 'payment_confirming' and old.status not in ('selected', 'payment_pending')) then
      raise exception 'この申込状況に変更できません。';
    end if;

    if new.status = 'payment_confirming' then
      -- Stripe cannot return a usable URL before the session is bound.
      update public.stripe_entry_payments set state = 'expired'
      where application_id = old.id and state = 'pending' and stripe_session_id is null;
    end if;

    if exists (
      select 1 from public.stripe_entry_payments p
      where p.application_id = old.id and p.state = 'pending'
    ) then
      if new.status = 'payment_confirming' then
        raise exception using errcode = 'PT409',
          message = 'キャッシュレス決済の状況を確認してから、入金確認を依頼してください。';
      end if;
      raise exception 'Stripe 決済中の申込状況は変更できません。';
    end if;
  end if;

  return new;
end;
$$;

create or replace function public.set_tournament_stripe_payments(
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
  elsif exists (
    select 1 from public.stripe_entry_payments p
    join public.applications app on app.id = p.application_id
    where app.tournament_id = tournament.id and p.state in ('pending', 'paid')
  ) then
    raise exception 'Stripe 決済中または支払済みの申込がある大会ではStripe 決済を無効にできません。';
  end if;

  update public.tournaments set stripe_payments_enabled = p_enabled, updated_by = p_organizer
  where id = tournament.id;
  return p_enabled;
end;
$$;

commit;
