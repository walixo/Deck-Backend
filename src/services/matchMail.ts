import { createHmac, timingSafeEqual } from 'node:crypto';
import type mongoose from 'mongoose';
import { env } from '../config/env';
import {
  MATCH_EMAIL_ALERTS,
  MatchProfile,
  type IMatchProfile,
  type MatchEmailAlert,
} from '../models/MatchProfile';
import { User } from '../models/User';
import { hoursAt } from './matchHours';
import { isOnline, onRingMissed } from './matchHub';
import { remember } from './matchNotices';
import { tonight } from './matchNights';
import { sendMail } from './mail';

/**
 * Match's email alerts, through Brevo (`services/mail.ts`). Three kinds, each
 * one a person can turn off in the You drawer or with the link in the email:
 *
 *   dates    a date suggested, accepted or called off
 *   calls    a match called you back while you were away
 *   nightly  "Match opens at 8pm", once a night, to people seen in the
 *            past two weeks
 *
 * Never to someone who is on Match right now: they already saw it there.
 */

/** "Match opens tonight" goes this long before opening, to people seen this recently. */
const NIGHTLY_LEAD_MS = 45 * 60 * 1000;
const NIGHTLY_SEEN_MS = 14 * 24 * 60 * 60 * 1000;
/* At most one email of one kind about one thing in this window, so a burst
   of call backs or plan changes is one email, not five. */
const QUIET_MS = 30 * 60 * 1000;
const lastSent = new Map<string, number>();

const ALERT_NAMES: Record<MatchEmailAlert, string> = {
  dates: 'date updates',
  calls: 'missed call backs',
  nightly: 'the nightly reminder',
};

/* --- One-click unsubscribe ------------------------------------------------ */

const sign = (user: string, alert: MatchEmailAlert) =>
  createHmac('sha256', env.jwtSecret)
    .update(`match-mail:${user}:${alert}`)
    .digest('base64url')
    .slice(0, 32);

/** The address that turns one alert off for one person, no sign-in needed. */
export function unsubscribeUrl(user: string, alert: MatchEmailAlert): string {
  return `${env.matchUrl}/api/match/email/off?u=${user}&a=${alert}&k=${sign(user, alert)}`;
}

/** Checks an unsubscribe link; the alert it turns off, or null if the link is wrong. */
export function checkUnsubscribe(user: string, alert: string, key: string): MatchEmailAlert | null {
  if (!(MATCH_EMAIL_ALERTS as readonly string[]).includes(alert)) return null;
  const good = Buffer.from(sign(user, alert as MatchEmailAlert));
  const given = Buffer.from(key);
  return good.length === given.length && timingSafeEqual(good, given)
    ? (alert as MatchEmailAlert)
    : null;
}

/* --- The email itself ----------------------------------------------------- */

const escape = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

interface Message {
  subject: string;
  heading: string;
  body: string;
  cta: string;
}

/** Match's look in an email: dark, one card, one pink button. Tables, because email. */
function render(message: Message, unsubscribe: string, alert: MatchEmailAlert) {
  const url = env.matchUrl;
  const html = `<!doctype html><html><body style="margin:0;background:#0f0c10;padding:32px 12px;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:440px;background:#18141a;border:1px solid #2c2530;border-radius:24px">
<tr><td style="padding:32px 28px 8px;font-size:13px;letter-spacing:3px;text-transform:uppercase;color:#ff8fab;font-family:Menlo,monospace">match</td></tr>
<tr><td style="padding:8px 28px 0;font-size:24px;line-height:1.25;font-weight:600;color:#f4f2ee">${escape(message.heading)}</td></tr>
<tr><td style="padding:12px 28px 0;font-size:15px;line-height:1.55;color:#bdb6bf">${escape(message.body)}</td></tr>
<tr><td style="padding:28px 28px 32px"><a href="${url}" style="display:inline-block;background:#ff5c8a;background-image:linear-gradient(120deg,#ff5c8a,#ff7a8f 45%,#b77cff);color:#ffffff;text-decoration:none;font-weight:600;font-size:15px;padding:14px 26px;border-radius:999px">${escape(message.cta)}</a></td></tr>
</table>
<p style="max-width:440px;margin:18px auto 0;font-size:12px;line-height:1.6;color:#6f6873">Match by Deck · Lagos. You get this because ${escape(ALERT_NAMES[alert])} are on. <a href="${unsubscribe}" style="color:#9a929d">Turn them off</a></p>
</td></tr></table></body></html>`;
  const text = `${message.heading}\n\n${message.body}\n\n${message.cta}: ${url}\n\n—\nYou get this because ${ALERT_NAMES[alert]} are on. Turn them off: ${unsubscribe}`;
  return { html, text };
}

/**
 * Emails one person one alert, if they have it on, aren't on Match right now
 * and weren't sent the same thing in the last half hour. `about` names the
 * thing (a date, a caller) for that last check.
 */
export async function emailAlert(
  userId: mongoose.Types.ObjectId | string,
  alert: MatchEmailAlert,
  about: string,
  message: Message,
): Promise<boolean> {
  const id = String(userId);
  if (isOnline(id)) return false;
  const key = `${id}:${alert}:${about}`;
  const last = lastSent.get(key) ?? 0;
  if (Date.now() - last < QUIET_MS) return false;
  const profile = await MatchProfile.findOne({ user: id }).select('emailAlerts bannedUntil');
  if (!profile || profile.emailAlerts?.[alert] === false) return false;
  if (profile.bannedUntil && profile.bannedUntil.getTime() > Date.now()) return false;
  const user = await User.findById(id).select('email');
  if (!user?.email) return false;
  lastSent.set(key, Date.now());
  const unsubscribe = unsubscribeUrl(id, alert);
  return sendMail({
    to: user.email,
    subject: message.subject,
    unsubscribe,
    ...render(message, unsubscribe, alert),
  });
}

/* --- Missed call backs ---------------------------------------------------- */

/** A match rang them by handle and they didn't pick up. Skipped if they're on Match now. */
export function emailMissedCall(userId: string, callerHandle: string): Promise<boolean> {
  return emailAlert(userId, 'calls', callerHandle, {
    subject: `@${callerHandle} called you on Match`,
    heading: `@${callerHandle} tried to call you back`,
    body: 'You swapped handles after a call, and they wanted to talk again. Open Match while it’s live and call them from your matches.',
    cta: 'Open Match',
  });
}

/* --- Match opens tonight -------------------------------------------------- */

/**
 * Once a night, in the 45 minutes before opening: everyone seen in the past
 * two weeks who has the reminder on and hasn't had tonight's yet. Run every
 * few minutes by the scheduler; does nothing outside that window.
 */
export async function sendNightlyEmails(now = Date.now()): Promise<{ sent: number }> {
  const hours = hoursAt(now);
  if (hours.open || hours.opensAt - now > NIGHTLY_LEAD_MS || env.matchAlwaysOpen) {
    return { sent: 0 };
  }
  const night = tonight(now);
  const opens = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Lagos',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  })
    .format(hours.opensAt)
    .replace(':00', '')
    .replace(' ', '');
  const since = hours.opensAt - NIGHTLY_LEAD_MS - 60 * 60 * 1000;
  const due: IMatchProfile[] = await MatchProfile.find({
    seenAt: { $gte: new Date(now - NIGHTLY_SEEN_MS) },
    'emailAlerts.nightly': { $ne: false },
    $or: [{ nightlyEmailAt: null }, { nightlyEmailAt: { $lt: new Date(since) } }],
  })
    .select('user')
    .limit(2000);
  let sent = 0;
  for (const profile of due) {
    /* Marked first, so a slow send or a restart never emails anyone twice. */
    const claimed = await MatchProfile.updateOne(
      {
        _id: profile._id,
        $or: [{ nightlyEmailAt: null }, { nightlyEmailAt: { $lt: new Date(since) } }],
      },
      { nightlyEmailAt: new Date(now) },
    );
    if (!claimed.modifiedCount) continue;
    const ok = await emailAlert(profile.user, 'nightly', 'tonight', {
      subject: night?.theme ? `Tonight on Match: ${night.theme.title}` : `Match opens at ${opens}`,
      heading: night?.theme ? `Tonight is ${night.theme.title}` : `Match opens at ${opens} tonight`,
      body: night?.theme
        ? `${night.theme.blurb} Doors open at ${opens}, Lagos time.`
        : 'Two voices, two minutes. Someone new is waiting to talk to you — doors open in under an hour.',
      cta: 'Get ready',
    }).catch(() => false);
    if (ok) sent += 1;
  }
  return { sent };
}

/** Starts the missed-call notices and emails. The nightly one runs from the scheduler. */
export function startMatchMail(): void {
  onRingMissed((userId, callerHandle, callerId) => {
    void remember(userId, {
      kind: 'missed',
      about: callerId,
      title: `You missed a call from @${callerHandle}`,
      body: 'Call them back from Your matches while Match is open.',
      from: callerId,
    });
    void emailMissedCall(userId, callerHandle).catch(() => undefined);
  });
}
