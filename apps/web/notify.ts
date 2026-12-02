// Session reminders: visitors subscribe from the footer and get an email 5 minutes before every
// Qualifying and Race. Runs in the Worker wrapper (worker-entry.ts), outside Next, so it has direct
// access to KV and the Cron Trigger. Mail goes out over Gmail SMTP with nodemailer.
import nodemailer from "nodemailer";

export interface NotifyEnv {
  SUBSCRIBERS?: KVLike;
  SMTP_USER?: string;
  SMTP_PASS?: string;
  SMTP_HOST?: string;
  SMTP_PORT?: string;
  PUBLIC_URL?: string;
}

interface KVLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
  list(opts: { prefix: string; cursor?: string }): Promise<{ keys: { name: string }[]; list_complete: boolean; cursor?: string }>;
}

const LEAD_MS = 5 * 60_000;
const EMAIL_RE = /^[^\s@<>()[\]\\,;:"]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/i;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

function transport(env: NotifyEnv) {
  const port = Number(env.SMTP_PORT ?? 465);
  return nodemailer.createTransport({
    host: env.SMTP_HOST ?? "smtp.gmail.com",
    port,
    secure: port === 465,
    auth: { user: env.SMTP_USER, pass: env.SMTP_PASS?.replace(/\s+/g, "") },
    pool: true,
    maxConnections: 1,
  });
}

const from = (env: NotifyEnv) => `"F1 Lab" <${env.SMTP_USER}>`;

function shell(title: string, body: string, unsubUrl?: string) {
  return `<!doctype html><html><body style="margin:0;background:#111;font-family:Arial,Helvetica,sans-serif;color:#eee">
<div style="max-width:560px;margin:0 auto;padding:32px 24px">
<p style="font:900 13px Arial Black,Arial;letter-spacing:.2em;color:#9aa;margin:0 0 24px">APEX/LAB · F1 LAB</p>
<h1 style="font:900 30px/1.1 Arial Black,Arial;text-transform:uppercase;margin:0 0 16px;color:#fff">${title}</h1>
${body}
${unsubUrl ? `<p style="margin-top:32px;font-size:12px;color:#888">You get this because you subscribed to session reminders. <a style="color:#aab" href="${unsubUrl}">Unsubscribe</a></p>` : ""}
</div></body></html>`;
}

const unsubLink = (base: string, email: string, token: string) =>
  `${base}/api/unsubscribe?e=${encodeURIComponent(email)}&t=${token}`;

// ---------------- HTTP: subscribe / unsubscribe ----------------

export async function handleSubscribe(request: Request, env: NotifyEnv): Promise<Response> {
  if (request.method !== "POST") return json({ ok: false, error: "Method not allowed" }, 405);
  if (!env.SUBSCRIBERS) return json({ ok: false, error: "Reminders are not configured" }, 503);
  let email = "";
  try {
    const type = request.headers.get("content-type") ?? "";
    if (type.includes("application/json")) email = String(((await request.json()) as { email?: unknown }).email ?? "");
    else email = String((await request.formData()).get("email") ?? "");
  } catch {
    return json({ ok: false, error: "Bad request" }, 400);
  }
  email = email.trim().toLowerCase();
  if (email.length > 254 || !EMAIL_RE.test(email)) return json({ ok: false, error: "Enter a valid email address" }, 400);

  const key = `sub:${email}`;
  if (await env.SUBSCRIBERS.get(key)) return json({ ok: true, already: true });

  const token = crypto.randomUUID().replace(/-/g, "");
  await env.SUBSCRIBERS.put(key, JSON.stringify({ token, at: new Date().toISOString() }));

  const base = env.PUBLIC_URL ?? new URL(request.url).origin;
  // Remember our own address so the cron (which has no request) can link back, whatever the subdomain is.
  if (!env.PUBLIC_URL) await env.SUBSCRIBERS.put("meta:base", new URL(request.url).origin);
  if (env.SMTP_USER && env.SMTP_PASS) {
    const t = transport(env);
    try {
      await t.sendMail({
        from: from(env), to: email,
        subject: "You're on the grid: F1 session reminders",
        text: `You're subscribed. We'll email you 5 minutes before every Qualifying and Race.\n\nUnsubscribe: ${unsubLink(base, email, token)}`,
        html: shell("You're on the grid",
          `<p style="font-size:16px;line-height:1.5">We'll email you <b>5 minutes before every Qualifying and Race</b> of the season, so you never miss lights out.</p>
<p><a style="display:inline-block;background:#0047ab;color:#fff;padding:12px 18px;text-decoration:none;font-weight:bold" href="${base}">Open F1 Lab</a></p>`,
          unsubLink(base, email, token)),
      });
      console.log("[f1-lab] welcome mail sent");
    } catch (e) {
      console.log("[f1-lab] welcome mail failed", e instanceof Error ? e.message : e);
    } finally {
      t.close();
    }
  }
  return json({ ok: true });
}

export async function handleUnsubscribe(request: Request, env: NotifyEnv): Promise<Response> {
  const url = new URL(request.url);
  const email = (url.searchParams.get("e") ?? "").trim().toLowerCase();
  const token = url.searchParams.get("t") ?? "";
  const page = (title: string, msg: string, status = 200) =>
    new Response(shell(title, `<p style="font-size:16px">${msg}</p><p><a style="color:#aab" href="/">Back to F1 Lab</a></p>`), {
      status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
    });
  if (!env.SUBSCRIBERS || !email) return page("Not found", "That unsubscribe link is not valid.", 400);
  const raw = await env.SUBSCRIBERS.get(`sub:${email}`);
  if (!raw) return page("Unsubscribed", "You're not on the list any more.");
  if ((JSON.parse(raw) as { token: string }).token !== token) return page("Not found", "That unsubscribe link is not valid.", 400);
  await env.SUBSCRIBERS.delete(`sub:${email}`);
  return page("Unsubscribed", "You won't get any more session reminders.");
}

// ---------------- Cron: reminders ----------------

interface Slot { date: string; time?: string }
interface JRace { season: string; round: string; raceName: string; date: string; time?: string; Qualifying?: Slot; Circuit?: { circuitName?: string } }
interface Due { id: string; race: JRace; kind: "Qualifying" | "Race"; start: Date }

// The calendar is kept in KV with no expiry and refreshed every 6 h. Jolpica often answers 429 under
// load; a failed refresh keeps the last good copy (and retries in 10 min) so no reminder is missed.
const CAL_FRESH_MS = 6 * 3600_000, CAL_RETRY_MS = 10 * 60_000;

async function calendar(env: NotifyEnv, year: number, now: number): Promise<JRace[]> {
  const key = `calendar:${year}`;
  const cached = await env.SUBSCRIBERS!.get(key);
  const stale = cached ? (JSON.parse(cached) as { at: number; races: JRace[] }) : null;
  if (stale && now - stale.at < CAL_FRESH_MS) return stale.races;
  try {
    const r = await fetch(`https://api.jolpi.ca/ergast/f1/${year}.json?limit=100`, { headers: { "user-agent": "F1 Lab reminders" } });
    if (!r.ok) throw new Error(`calendar ${r.status}`);
    const races = ((await r.json()) as { MRData: { RaceTable: { Races: JRace[] } } }).MRData.RaceTable.Races;
    if (!races.length && stale) return stale.races;
    await env.SUBSCRIBERS!.put(key, JSON.stringify({ at: now, races }));
    return races;
  } catch (e) {
    if (!stale) throw e;
    console.log("[f1-lab] calendar refresh failed, using cached copy", e instanceof Error ? e.message : e);
    // push the next attempt out so a rate-limited API isn't hit every minute
    await env.SUBSCRIBERS!.put(key, JSON.stringify({ at: now - CAL_FRESH_MS + CAL_RETRY_MS, races: stale.races }));
    return stale.races;
  }
}

const at = (s?: Slot) => (s?.time ? new Date(`${s.date}T${s.time}`) : null);

export function dueSessions(races: JRace[], now: number): Due[] {
  const out: Due[] = [];
  for (const race of races) {
    for (const [kind, slot] of [["Qualifying", race.Qualifying], ["Race", { date: race.date, time: race.time }]] as const) {
      const start = at(slot);
      if (!start) continue;
      const until = start.getTime() - now;
      // Cron runs every minute: fire on the first tick at or inside the 5-minute mark.
      if (until > 0 && until <= LEAD_MS + 30_000) out.push({ id: `${race.season}-${race.round}-${kind}`, race, kind, start });
    }
  }
  return out;
}

async function allSubscribers(env: NotifyEnv) {
  const subs: { email: string; token: string }[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.SUBSCRIBERS!.list({ prefix: "sub:", cursor });
    for (const k of page.keys) {
      const raw = await env.SUBSCRIBERS!.get(k.name);
      if (raw) subs.push({ email: k.name.slice(4), token: (JSON.parse(raw) as { token: string }).token });
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return subs;
}

export async function sendReminders(env: NotifyEnv, now = Date.now()) {
  if (!env.SUBSCRIBERS || !env.SMTP_USER || !env.SMTP_PASS) return;
  const year = new Date(now).getUTCFullYear();
  const due = dueSessions(await calendar(env, year, now), now);
  if (!due.length) return;

  const base = env.PUBLIC_URL ?? (await env.SUBSCRIBERS.get("meta:base")) ?? "";
  const subs = await allSubscribers(env);
  const t = transport(env);
  try {
    for (const d of due) {
      const flag = `sent:${d.id}`;
      if (await env.SUBSCRIBERS.get(flag)) continue;
      await env.SUBSCRIBERS.put(flag, new Date(now).toISOString(), { expirationTtl: 3 * 86400 });
      const mins = Math.max(1, Math.round((d.start.getTime() - now) / 60_000));
      const name = d.race.raceName;
      const subject = `${name} ${d.kind} starts in ${mins} minutes`;
      let sent = 0;
      for (const s of subs) {
        try {
          await t.sendMail({
            from: from(env), to: s.email, subject,
            text: `${name} ${d.kind} starts in ${mins} minutes (${d.start.toUTCString()}).\n\nLive timing: ${base}/live\n\nUnsubscribe: ${unsubLink(base, s.email, s.token)}`,
            html: shell(`${d.kind} in ${mins} min`,
              `<p style="font-size:18px;line-height:1.4;margin:0 0 8px"><b>${name}</b></p>
<p style="font-size:15px;color:#bbb;margin:0 0 24px">${d.race.Circuit?.circuitName ?? ""} · Round ${d.race.round} · ${d.start.toUTCString()}</p>
<p><a style="display:inline-block;background:#0047ab;color:#fff;padding:12px 18px;text-decoration:none;font-weight:bold" href="${base}/live">Watch live timing</a></p>`,
              unsubLink(base, s.email, s.token)),
          });
          sent++;
        } catch (e) {
          console.log("[f1-lab] reminder failed", s.email, e instanceof Error ? e.message : e);
        }
      }
      console.log("[f1-lab] reminder", d.id, `${sent}/${subs.length}`);
    }
  } finally {
    t.close();
  }
}
