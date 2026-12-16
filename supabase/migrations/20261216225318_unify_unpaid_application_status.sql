begin;

create function payment_private.canonicalize_application_status()
returns trigger language plpgsql set search_path = '' as $$
begin
  new.status := 'payment_pending';
  return new;
end;
$$;

revoke all on function payment_private.canonicalize_application_status() from public, anon, authenticated;

-- Run before guard_application_payment so older clients writing 'selected'
-- are subject to the same authorization rules as new clients.
create trigger canonicalize_application_status
before insert or update of status on public.applications
for each row when (new.status = 'selected')
execute function payment_private.canonicalize_application_status();

update public.applications
set status = 'payment_pending'
where status = 'selected';

commit;
