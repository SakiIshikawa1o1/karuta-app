begin;

alter table public.affiliations
  add column payment_option_yen integer not null default 0,
  add constraint affiliations_payment_option_yen_check
    check (payment_option_yen in (0, 2500, 2650));

comment on column public.affiliations.payment_option_yen is
  '所属会の決済区分。0は決済機能なし。大会の参加費や請求額には使わない。';

-- Keep the existing RPC signatures available for clients deployed before this migration.
create function public.admin_create_affiliation(
  p_name text,
  p_representative_user_id uuid,
  p_approval_code text,
  p_name_kana text,
  p_payment_option_yen integer
) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  affiliation_id uuid;
begin
  if auth.uid() is null or not public.is_system_admin() then
    raise insufficient_privilege using message = '所属会を追加する権限がありません。';
  end if;
  if nullif(btrim(p_name), '') is null then
    raise exception '所属会名を入力してください。';
  end if;
  if p_approval_code is null or p_approval_code !~ '^[0-9]{4}$' then
    raise exception '所属会コードは4桁の数字で入力してください。';
  end if;

  insert into public.affiliations (
    name, representative_user_id, approval_code, is_active, name_kana, payment_option_yen
  ) values (
    btrim(p_name), p_representative_user_id, p_approval_code, true,
    nullif(btrim(p_name_kana), ''), p_payment_option_yen
  ) returning id into affiliation_id;

  return affiliation_id;
end;
$$;

create function public.admin_update_affiliation(
  p_affiliation_id uuid,
  p_representative_user_id uuid,
  p_is_active boolean,
  p_approval_code text,
  p_name_kana text,
  p_payment_option_yen integer
) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null or not public.is_system_admin() then
    raise insufficient_privilege using message = '所属会を更新する権限がありません。';
  end if;
  if p_approval_code is null or p_approval_code !~ '^[0-9]{4}$' then
    raise exception '所属会コードは4桁の数字で入力してください。';
  end if;

  update public.affiliations
  set representative_user_id = p_representative_user_id,
      is_active = coalesce(p_is_active, true),
      approval_code = p_approval_code,
      name_kana = nullif(btrim(p_name_kana), ''),
      payment_option_yen = p_payment_option_yen,
      updated_at = now()
  where id = p_affiliation_id;

  if not found then
    raise exception '所属会が見つかりません。';
  end if;
end;
$$;

revoke all on function public.admin_create_affiliation(text, uuid, text, text, integer)
  from public, anon, authenticated;
revoke all on function public.admin_update_affiliation(uuid, uuid, boolean, text, text, integer)
  from public, anon, authenticated;
grant execute on function public.admin_create_affiliation(text, uuid, text, text, integer)
  to authenticated;
grant execute on function public.admin_update_affiliation(uuid, uuid, boolean, text, text, integer)
  to authenticated;

commit;
