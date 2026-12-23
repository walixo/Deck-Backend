import type { Request, Response } from 'express';
import type mongoose from 'mongoose';
import { MatchDate, type IMatchDate, type MatchDateKind } from '../models/MatchDate';
import { MatchProfile } from '../models/MatchProfile';
import * as hub from '../services/matchHub';
import { emailAlert } from '../services/matchMail';
import { forgetBetween, remember } from '../services/matchNotices';
import { pushTo } from '../services/matchPing';
import { ApiError } from '../utils/ApiError';
import type { MatchDatePlanInput } from '../validators/match.validators';

/**
 * "Go on a date": after a full call, both tap, and the two of them plan an
 * in-person date inside Match — one proposes a day, a time and a kind of
 * place, the other accepts or proposes another. See `models/MatchDate.ts`.
 *
 * The other person is only ever named by their Match handle, if they have
 * one: a date doesn't reveal X or Instagram, which stays the share's job.
 */

/** How far ahead a date can be planned. */
const PLAN_DAYS = 14;
/** A date stays listed for a day after it, then drops off. */
const KEEP_DAYS = 1;

const KIND_NAMES: Record<MatchDateKind, string> = {
  coffee: 'Coffee',
  food: 'Food',
  drinks: 'Drinks',
  walk: 'A walk',
  activity: 'An activity',
};

/** The Lagos date `days` from today, YYYY-MM-DD. */
const lagosDay = (days = 0) =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Lagos',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(Date.now() + days * 24 * 60 * 60 * 1000);

/** Lagos time now, HH:MM. */
const lagosTime = () =>
  new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Lagos',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(Date.now());

/** "Sat 21 Dec at 4pm", Lagos time. */
function whenOf(day: string, time: string): string {
  const date = new Date(`${day}T12:00:00+01:00`);
  const named = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Lagos',
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  }).format(date);
  const [hour, minute] = time.split(':').map(Number);
  return `${named} at ${hour % 12 || 12}${minute ? `:${String(minute).padStart(2, '0')}` : ''}${hour < 12 ? 'am' : 'pm'}`;
}

const otherOf = (date: IMatchDate, me: mongoose.Types.ObjectId) =>
  date.male.equals(me) ? date.female : date.male;

/** A date as one of its two people sees it. */
async function view(date: IMatchDate, me: mongoose.Types.ObjectId) {
  const other = await MatchProfile.findOne({ user: otherOf(date, me) }).select('handle verifiedAt');
  return {
    id: String(date._id),
    callId: date.callId,
    status: date.status,
    them: { handle: other?.handle ?? '', verified: Boolean(other?.verifiedAt) },
    plan: date.plan
      ? {
          day: date.plan.day,
          time: date.plan.time,
          kind: date.plan.kind,
          place: date.plan.place,
          mine: date.plan.by.equals(me),
        }
      : null,
    cancelledByMe: date.cancelledBy ? date.cancelledBy.equals(me) : null,
    createdAt: date.createdAt,
  };
}

/** One of the caller's dates, or 404. */
async function mine(req: Request): Promise<IMatchDate> {
  const me = req.user!._id;
  const date = await MatchDate.findOne({
    _id: String(req.params.dateId),
    $or: [{ male: me }, { female: me }],
  }).catch(() => null);
  if (!date) throw ApiError.notFound('No such date');
  return date;
}

/** Tells the other person: on Match if they're on it, by push and email if they're not. */
function nudge(
  userId: string,
  from: string,
  dateId: string,
  title: string,
  body: string,
  /** The bell's words, where the message's own tell them to open Match. */
  inside = body,
): void {
  hub.notify(userId, 'date', { dateId, title, body });
  void remember(userId, { kind: 'date', about: dateId, title, body: inside, from });
  if (hub.isOnline(userId)) return;
  void pushTo(userId, JSON.stringify({ title, body, url: '/' }), 60 * 60);
  void emailAlert(userId, 'dates', dateId, {
    subject: title,
    heading: title,
    body,
    cta: 'Open Match',
  }).catch(() => undefined);
}

/**
 * Taps "Go on a date" for a call that just ended. Only if both did is a date
 * made — once — and both told.
 */
export async function wantDate(req: Request, res: Response): Promise<void> {
  const me = String(req.user!._id);
  const callId = String(req.params.callId);
  const result = hub.wantDate(me, callId);
  if (result.fresh) {
    const date = await MatchDate.findOneAndUpdate(
      { callId },
      { $setOnInsert: { callId, male: result.male, female: result.female } },
      { upsert: true, new: true },
    );
    const said = { title: 'You both want a date', body: 'Plan it together in Your dates.' };
    const dateId = String(date._id);
    for (const [id, from] of [
      [result.male, result.female],
      [result.female, result.male],
    ]) {
      hub.notify(id, 'date', { dateId, callId, ...said });
      void remember(id, { kind: 'date', about: dateId, from, ...said });
    }
  }
  res.json({ success: true, data: { mutual: result.mutual } });
}

/** The caller's dates still being planned or still ahead, soonest first. */
export async function listDates(req: Request, res: Response): Promise<void> {
  const me = req.user!._id;
  const dates = await MatchDate.find({
    $or: [{ male: me }, { female: me }],
    status: { $in: ['planning', 'set'] },
  })
    .sort({ createdAt: -1 })
    .limit(20);
  const since = lagosDay(-KEEP_DAYS);
  const current = dates.filter((date) => !date.plan || date.plan.day >= since);
  current.sort((a, b) =>
    `${a.plan?.day ?? '9'}${a.plan?.time ?? ''}`.localeCompare(
      `${b.plan?.day ?? '9'}${b.plan?.time ?? ''}`,
    ),
  );
  res.json({ success: true, data: await Promise.all(current.map((date) => view(date, me))) });
}

/** Proposes a plan, or a different one; it waits for the other person to accept. */
export async function proposeDate(req: Request, res: Response): Promise<void> {
  const input = req.body as MatchDatePlanInput;
  const me = req.user!._id;
  const date = await mine(req);
  if (date.status === 'cancelled') throw ApiError.conflict('This date was called off');
  if (input.day < lagosDay() || input.day > lagosDay(PLAN_DAYS)) {
    throw ApiError.badRequest('Some fields need your attention', [
      { field: 'day', message: `Choose a day in the next ${PLAN_DAYS} days` },
    ]);
  }
  if (input.day === lagosDay() && input.time <= lagosTime()) {
    throw ApiError.badRequest('Some fields need your attention', [
      { field: 'time', message: 'That time has already passed today' },
    ]);
  }
  date.plan = { by: me, day: input.day, time: input.time, kind: input.kind, place: input.place };
  date.status = 'planning';
  date.setAt = null;
  await date.save();
  const handle = (await MatchProfile.findOne({ user: me }).select('handle'))?.handle;
  const plan = `${KIND_NAMES[input.kind]}${input.place ? ` at ${input.place}` : ''}, ${whenOf(input.day, input.time)}`;
  nudge(
    String(otherOf(date, me)),
    String(me),
    String(date._id),
    handle ? `@${handle} suggested a date` : 'You have a date to look at',
    `${plan} — open Match to accept or suggest another.`,
    `${plan}. Accept it or suggest another.`,
  );
  res.json({ success: true, data: await view(date, me) });
}

/** Accepts the plan the other person proposed: the date is set. */
export async function acceptDate(req: Request, res: Response): Promise<void> {
  const me = req.user!._id;
  const date = await mine(req);
  if (date.status === 'cancelled') throw ApiError.conflict('This date was called off');
  if (!date.plan) throw ApiError.conflict('There’s no plan to accept yet');
  if (date.plan.by.equals(me)) throw ApiError.conflict('Waiting for them to accept your plan');
  if (date.plan.day < lagosDay()) throw ApiError.conflict('That day has passed — suggest another');
  date.status = 'set';
  date.setAt = new Date();
  await date.save();
  const handle = (await MatchProfile.findOne({ user: me }).select('handle'))?.handle;
  nudge(
    String(otherOf(date, me)),
    String(me),
    String(date._id),
    'It’s a date',
    `${handle ? `@${handle}` : 'They'} accepted your plan. Stay safe — meet somewhere public.`,
  );
  res.json({ success: true, data: await view(date, me) });
}

/** Calls it off, at any point. The other person is told. */
export async function cancelDate(req: Request, res: Response): Promise<void> {
  const me = req.user!._id;
  const date = await mine(req);
  if (date.status !== 'cancelled') {
    date.status = 'cancelled';
    date.cancelledBy = me;
    date.cancelledAt = new Date();
    await date.save();
    nudge(
      String(otherOf(date, me)),
      String(me),
      String(date._id),
      'A date was called off',
      'Plans change — no reason needed.',
    );
  }
  res.json({ success: true, data: await view(date, me) });
}

/** A report or block between two people calls off any date between them, and clears its news. */
export async function cancelDatesBetween(a: string, b: string, by: string): Promise<void> {
  await MatchDate.updateMany(
    {
      status: { $ne: 'cancelled' },
      $or: [
        { male: a, female: b },
        { male: b, female: a },
      ],
    },
    { status: 'cancelled', cancelledBy: by, cancelledAt: new Date() },
  );
  await forgetBetween(a, b);
}
