// gcal-sync: синк звонков из Google Calendar Макса прямо в радар.
//
// Маршруты (один адрес https://<project>.supabase.co/functions/v1/gcal-sync):
//   GET  ?connect=<connect_key>  → редирект на вход в Google (один раз)
//   GET  ?code=…&state=…         → Google возвращает сюда, сохраняем refresh token
//   POST  заголовок x-sync-key    → синк (pg_cron раз в 5 минут)
//   GET  ?sync=<sync_key>        → синк вручную, ответ JSON
//
// Что пишет:
//   meta/meetings — события основного календаря от 00:00 (Мадрид) прошлого рабочего дня до +7 дней.
//                   Пункты без события в календаре (Granola, id not_…) из прогонов сохраняются.
//   time/<start>-call-cal_<event id> — трек по каждому закончившемуся звонку, если на это время
//                   ещё нет трека звонка (в т.ч. Granola-трека из прогонов).
// Секреты: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET (Edge Functions → Secrets). SUPABASE_DB_URL есть по умолчанию.

import postgres from "npm:postgres@3.4.5";

const TZ = "Europe/Madrid";
const SCOPE = "https://www.googleapis.com/auth/calendar.readonly";
const SKIP_TYPES = new Set(["outOfOffice", "focusTime", "workingLocation", "birthday"]);

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 1 });
const CLIENT_ID = Deno.env.get("GOOGLE_CLIENT_ID") ?? "";
const CLIENT_SECRET = Deno.env.get("GOOGLE_CLIENT_SECRET") ?? "";

type Cfg = {
  refresh_token: string | null;
  sync_key: string;
  connect_key: string | null;
  calendar_id: string | null;
};

function selfUrl(req: Request) {
  const u = new URL(req.url);
  return `https://${u.host}/functions/v1/gcal-sync`;
}

function html(body: string, status = 200) {
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><body style="font:16px -apple-system,system-ui;padding:40px;max-width:520px">${body}</body>`,
    { status, headers: { "content-type": "text/html; charset=utf-8" } },
  );
}

const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });

async function cfg(): Promise<Cfg> {
  const [row] = await sql`select refresh_token, sync_key, connect_key, calendar_id from private.gcal where id = 1`;
  return row as Cfg;
}

// ---------- время по Мадриду ----------
function madridDate(d: Date) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}
function offsetMin(d: Date) {
  const s = new Intl.DateTimeFormat("en-US", { timeZone: TZ, timeZoneName: "longOffset" })
    .formatToParts(d).find((p) => p.type === "timeZoneName")!.value; // GMT+01:00
  const m = s.match(/GMT([+-])(\d{2}):(\d{2})/);
  return m ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) : 0;
}
function madridMidnight(ymd: string) {
  const guess = new Date(`${ymd}T00:00:00Z`);
  return new Date(guess.getTime() - offsetMin(guess) * 60000);
}
function prevWorkingDay(ymd: string) {
  const d = new Date(`${ymd}T12:00:00Z`);
  do d.setUTCDate(d.getUTCDate() - 1); while (d.getUTCDay() === 0 || d.getUTCDay() === 6);
  return d.toISOString().slice(0, 10);
}
const stamp = (d: Date) => d.toISOString().replace(/[-:T]/g, "").slice(0, 14);

// ---------- Google ----------
async function accessToken(refresh: string) {
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      refresh_token: refresh,
      grant_type: "refresh_token",
    }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(`token refresh: ${j.error ?? r.status} ${j.error_description ?? ""}`);
  return j.access_token as string;
}

async function listEvents(token: string, calendarId: string, timeMin: Date, timeMax: Date) {
  const out: any[] = [];
  let page: string | undefined;
  do {
    const q = new URLSearchParams({
      timeMin: timeMin.toISOString(),
      timeMax: timeMax.toISOString(),
      singleEvents: "true",
      orderBy: "startTime",
      timeZone: TZ,
      maxResults: "250",
      showDeleted: "false",
    });
    if (page) q.set("pageToken", page);
    const r = await fetch(
      `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events?${q}`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    const j = await r.json();
    if (!r.ok) throw new Error(`events: ${j.error?.message ?? r.status}`);
    out.push(...(j.items ?? []));
    page = j.nextPageToken;
  } while (page);
  return out;
}

// ---------- синк ----------
async function sync() {
  const c = await cfg();
  if (!c?.refresh_token) throw new Error("Google ещё не подключён");
  const token = await accessToken(c.refresh_token);

  const now = new Date();
  const today = madridDate(now);
  const from = madridMidnight(prevWorkingDay(today));
  const to = new Date(madridMidnight(today).getTime() + 8 * 86400000);
  const events = await listEvents(token, c.calendar_id ?? "primary", from, to);

  const meetings: any[] = [];
  const calls: any[] = [];
  for (const e of events) {
    if (e.status === "cancelled") continue;
    if (!e.start?.dateTime || !e.end?.dateTime) continue; // весь день
    if (SKIP_TYPES.has(e.eventType)) continue;
    const me = (e.attendees ?? []).find((a: any) => a.self);
    if (me?.responseStatus === "declined") continue;
    const people = (e.attendees ?? []).filter((a: any) => !a.resource);
    const rsvp = e.organizer?.self ? "organizer" : me?.responseStatus ?? "accepted";
    const url = e.hangoutLink ??
      e.conferenceData?.entryPoints?.find((p: any) => p.entryPointType === "video")?.uri ?? "";
    const item = {
      id: e.id,
      title: e.summary ?? "(без названия)",
      start: e.start.dateTime,
      end: e.end.dateTime,
      url,
      people: Math.max(people.length, 1),
      rsvp,
    };
    meetings.push(item);
    // трек: звонок закончился и это не личный блок (есть другие участники или ссылка на звонок)
    const others = people.filter((a: any) => !a.self).length;
    if (new Date(e.end.dateTime) <= now && (others > 0 || url)) calls.push(item);
  }

  // meta/meetings: календарные пункты заменяем, пункты Granola без события (not_…) в окне сохраняем
  const [cur] = await sql`select data from public.docs where collection = 'meta' and id = 'meetings'`;
  const keep = ((cur?.data?.items ?? []) as any[]).filter((m) =>
    String(m.id).startsWith("not_") && new Date(m.start) >= from && new Date(m.start) < to &&
    !meetings.some((x) => Math.abs(new Date(x.start).getTime() - new Date(m.start).getTime()) < 20 * 60000 &&
      new Date(x.end) > new Date(m.start))
  );
  const items = [...meetings, ...keep].sort((a, b) => new Date(a.start).getTime() - new Date(b.start).getTime());
  let meetingsChanged = false;
  if (JSON.stringify(items) !== JSON.stringify(cur?.data?.items ?? null)) {
    const data = { updatedAt: now.toISOString().replace(/\.\d+Z$/, "Z"), source: "Google Calendar, Granola", items };
    await sql`insert into public.docs (collection, id, data) values ('meta', 'meetings', ${sql.json(data)})
      on conflict (collection, id) do update set data = excluded.data, updated_at = now()`;
    meetingsChanged = true;
  }

  // треки закончившихся звонков
  const added: string[] = [];
  for (const m of calls) {
    const s = new Date(m.start), e = new Date(m.end);
    const callId = `cal_${m.id}`;
    const data = {
      taskId: `call:${callId}`,
      title: m.title,
      projectId: null,
      project: null,
      type: "call",
      estimate: null,
      start: s.toISOString(),
      end: e.toISOString(),
      minutes: Math.round((e.getTime() - s.getTime()) / 60000),
      date: madridDate(s),
      callId,
      eventId: m.id,
      source: "Google Calendar",
      url: m.url,
      addedBy: "gcal-sync",
    };
    const r = await sql`insert into public.docs (collection, id, data)
      select 'time', ${`${stamp(s)}-call-${callId}`}, ${sql.json(data)}
      where not exists (
        select 1 from public.docs t
         where t.collection = 'time'
           and (t.data->>'callId' = ${callId} or t.data->>'eventId' = ${m.id}
             or (t.data->>'type' = 'call' and t.data ? 'start' and t.data ? 'end'
                 and (t.data->>'start')::timestamptz < ${e.toISOString()}::timestamptz
                 and (t.data->>'end')::timestamptz > ${s.toISOString()}::timestamptz)))
      on conflict (collection, id) do nothing
      returning id`;
    if (r.length) added.push(m.title);
  }

  await sql`update private.gcal set last_sync = now(), last_error = null where id = 1`;
  return { events: events.length, meetings: items.length, meetingsChanged, tracksAdded: added };
}

async function guardedSync() {
  try {
    return json({ ok: true, ...(await sync()) });
  } catch (err) {
    const msg = String((err as Error)?.message ?? err).slice(0, 500);
    await sql`update private.gcal set last_error = ${msg}, last_error_at = now() where id = 1`.catch(() => {});
    return json({ ok: false, error: msg }, 500);
  }
}

Deno.serve(async (req) => {
  const u = new URL(req.url);
  const c = await cfg();

  // 1. вход в Google
  const connect = u.searchParams.get("connect");
  if (connect) {
    if (!c.connect_key || connect !== c.connect_key) return html("Ссылка устарела. Попроси Claude новую.", 403);
    if (!CLIENT_ID || !CLIENT_SECRET) return html("Не заданы GOOGLE_CLIENT_ID и GOOGLE_CLIENT_SECRET в секретах функции.", 500);
    const q = new URLSearchParams({
      client_id: CLIENT_ID,
      redirect_uri: selfUrl(req),
      response_type: "code",
      scope: SCOPE,
      access_type: "offline",
      prompt: "consent",
      include_granted_scopes: "true",
      state: c.connect_key,
    });
    return Response.redirect(`https://accounts.google.com/o/oauth2/v2/auth?${q}`, 302);
  }

  // 2. возврат из Google
  const code = u.searchParams.get("code");
  if (code || u.searchParams.get("error")) {
    if (!c.connect_key || u.searchParams.get("state") !== c.connect_key) return html("Неверный state.", 403);
    if (!code) return html(`Google вернул ошибку: ${u.searchParams.get("error")}`, 400);
    const r = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        client_id: CLIENT_ID,
        client_secret: CLIENT_SECRET,
        redirect_uri: selfUrl(req),
        grant_type: "authorization_code",
      }),
    });
    const j = await r.json();
    if (!r.ok || !j.refresh_token) return html(`Не получилось: ${j.error ?? "нет refresh token"} ${j.error_description ?? ""}`, 400);
    const cal = await fetch("https://www.googleapis.com/calendar/v3/calendars/primary", {
      headers: { authorization: `Bearer ${j.access_token}` },
    }).then((x) => x.json()).catch(() => ({}));
    await sql`update private.gcal set refresh_token = ${j.refresh_token}, calendar_id = ${cal.id ?? "primary"},
      connect_key = null, connected_at = now() where id = 1`;
    const res = await guardedSync();
    const body = await res.json();
    return html(body.ok
      ? `<h2>Готово ✓</h2><p>Календарь ${cal.id ?? ""} подключён к радару. Звонки будут обновляться каждые 5 минут. Вкладку можно закрыть.</p>`
      : `<h2>Подключено, но первый синк упал</h2><p>${body.error}</p>`);
  }

  // 3. синк
  const key = req.headers.get("x-sync-key") ?? u.searchParams.get("sync");
  if (key && key === c.sync_key) return await guardedSync();

  return json({ ok: false, error: "forbidden" }, 403);
});
