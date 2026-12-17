-- Синк Google Calendar → радар (edge function gcal-sync, см. supabase/functions/gcal-sync).
-- Хранит refresh token и ключи; таблица в схеме private, через API не видна.
create schema if not exists private;

create table if not exists private.gcal (
  id            int primary key default 1 check (id = 1),
  refresh_token text,
  calendar_id   text,
  sync_key      text not null default encode(extensions.gen_random_bytes(24), 'hex'),
  connect_key   text default encode(extensions.gen_random_bytes(16), 'hex'),
  connected_at  timestamptz,
  last_sync     timestamptz,
  last_error    text,
  last_error_at timestamptz
);
insert into private.gcal (id) values (1) on conflict do nothing;
revoke all on private.gcal from public, anon, authenticated;

create extension if not exists pg_net;
create extension if not exists pg_cron;

-- каждые 5 минут
select cron.schedule('gcal-sync', '*/5 * * * *', $job$
  select net.http_post(
    url := 'https://cnhuhipnxwfshnxrsouj.supabase.co/functions/v1/gcal-sync',
    headers := jsonb_build_object('content-type', 'application/json',
                                  'x-sync-key', (select sync_key from private.gcal where id = 1)),
    body := '{}'::jsonb,
    timeout_milliseconds := 30000)
  where exists (select 1 from private.gcal where id = 1 and refresh_token is not null);
$job$);
