import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import { MatchCall } from '../models/MatchCall';
import {
  MatchEntry,
  MatchGift,
  MatchLedger,
  MatchTopup,
  MatchVerification,
} from '../models/MatchMoney';
import { MatchProfile, type IMatchProfile } from '../models/MatchProfile';
import { bachsConfigured, createCheckout, getCheckout } from '../services/bachs';
import { env } from '../config/env';
import * as hub from '../services/matchHub';
import { hoursAt, matchDay } from '../services/matchHours';
import { tonight } from '../services/matchNights';
import {
  applyVerifiedTopup,
  creditTopup,
  extendedPlus,
  isPlus,
  MATCH_CURRENCY,
  MATCH_PLUS_DAYS,
  MATCH_PRICES,
  MATCH_TOPUP_PACKS,
  naira,
  refund,
  spend,
  topupReference,
} from '../services/matchWallet';
import { COMPANION_REF } from '../services/matchCompanion';
import { remember } from '../services/matchNotices';
import { ApiError } from '../utils/ApiError';
import type {
  MatchGiftInput,
  MatchTopupInput,
  MatchVerificationInput,
} from '../validators/match.validators';

/**
 * Match's wallet, and everything bought with it.
 *
 * Top-ups are the only step that goes through Bachs's hosted checkout; the
 * money is confirmed by the webhook or by asking Bachs, never by the browser
 * coming back. Everything else — Match+, a themed night, a gift, the badge —
 * spends credit at once, because it happens in the middle of the evening.
 */

/** Poses for the selfie check: easy to do, hard to fake with an old photo. */
const POSES = [
  'a peace sign',
  'a thumbs up',
  'three fingers up',
  'a hand on your head',
  'one finger on your nose',
  'an OK sign',
];

/** Photos larger than this are refused; the screen shrinks them well below it. */
const PHOTO_MAX_BYTES = 600 * 1024;

async function profileOf(req: Request): Promise<IMatchProfile> {
  const profile = await MatchProfile.findOne({ user: req.user!._id });
  if (!profile) throw ApiError.badRequest('Set up Match first');
  return profile;
}

/** Republishes someone's flags to the hub after Match+ or a badge changes. */
function refreshPresence(profile: IMatchProfile): void {
  hub.update(hub.presenceOf(profile));
}

/** The balance, what things cost, tonight's night and the badge's state. */
export async function getWallet(req: Request, res: Response): Promise<void> {
  const profile = await profileOf(req);
  const night = tonight();
  const day = matchDay(hoursAt().opensAt);
  const [entered, verification, ledger] = await Promise.all([
    night?.theme ? MatchEntry.exists({ user: profile.user, day }) : null,
    MatchVerification.findOne({ user: profile.user }).sort({ createdAt: -1 }),
    MatchLedger.find({ user: profile.user }).sort({ createdAt: -1 }).limit(15),
  ]);
  res.json({
    success: true,
    data: {
      creditMinor: profile.creditMinor,
      currency: MATCH_CURRENCY,
      plusUntil: isPlus(profile) ? profile.plusUntil : null,
      verified: Boolean(profile.verifiedAt),
      verification: verification
        ? { status: verification.status, prompt: verification.prompt, note: verification.note }
        : null,
      tonight: night ? { ...night, entered: Boolean(entered) } : null,
      prices: { ...MATCH_PRICES, plusDays: MATCH_PLUS_DAYS },
      packs: MATCH_TOPUP_PACKS,
      payments: bachsConfigured() || !env.isProduction,
      ledger: ledger.map((row) => ({
        kind: row.kind,
        amountMinor: row.amountMinor,
        note: row.note,
        at: row.createdAt,
      })),
    },
  });
}

/**
 * Starts a top-up: a hosted checkout that brings them back to Match. Where
 * Bachs is not configured outside production, the credit is added at once and
 * marked as a test, so the whole flow can be tried locally.
 */
export async function createTopup(req: Request, res: Response): Promise<void> {
  const { amountMinor } = req.body as MatchTopupInput;
  if (!(MATCH_TOPUP_PACKS as readonly number[]).includes(amountMinor)) {
    throw ApiError.badRequest('Choose one of the top-up amounts');
  }
  const profile = await profileOf(req);
  const reference = topupReference();

  if (!bachsConfigured()) {
    if (env.isProduction) throw ApiError.badRequest('Payments are not available right now');
    const topup = await MatchTopup.create({
      reference,
      user: profile.user,
      amountMinor,
      currency: MATCH_CURRENCY,
      mode: 'test',
    });
    await creditTopup(topup, { paidAt: new Date() });
    const fresh = await MatchProfile.findById(profile._id);
    res.status(201).json({
      success: true,
      data: { reference, status: 'paid', test: true, creditMinor: fresh?.creditMinor ?? 0 },
    });
    return;
  }

  const back = `${env.matchUrl}/?topup=${encodeURIComponent(reference)}`;
  const checkout = await createCheckout({
    amountMinor,
    currency: MATCH_CURRENCY,
    email: req.user!.email,
    name: req.user!.name,
    reference,
    successUrl: back,
    cancelUrl: `${back}&cancelled=1`,
    metadata: { kind: 'match_topup' },
  });
  await MatchTopup.create({
    reference,
    user: profile.user,
    amountMinor,
    currency: MATCH_CURRENCY,
    mode: 'live',
    checkoutId: checkout.checkoutId,
    checkoutUrl: checkout.checkoutUrl,
  });
  res.status(201).json({
    success: true,
    data: { reference, status: 'pending', checkoutUrl: checkout.checkoutUrl },
  });
}

/** Back from checkout: asks Bachs, credits if paid, and says how it went. */
export async function verifyTopup(req: Request, res: Response): Promise<void> {
  const topup = await MatchTopup.findOne({ reference: String(req.params.reference).toUpperCase() });
  if (!topup || !topup.user.equals(req.user!._id)) throw ApiError.notFound('No such top-up');
  const settled =
    topup.status === 'pending' && topup.checkoutId
      ? await applyVerifiedTopup(topup, await getCheckout(topup.checkoutId))
      : topup;
  const profile = await MatchProfile.findOne({ user: topup.user });
  res.json({
    success: true,
    data: {
      reference: settled.reference,
      status: settled.status,
      amountMinor: settled.amountMinor,
      creditMinor: profile?.creditMinor ?? 0,
    },
  });
}

/** Thirty days of Match+, from credit. Buying again adds thirty more. */
export async function buyPlus(req: Request, res: Response): Promise<void> {
  const profile = await profileOf(req);
  const until = extendedPlus(profile.plusUntil);
  await spend(profile.user, MATCH_PRICES.plus, 'plus', '', `Match+ until ${until.toDateString()}`);
  const updated = await MatchProfile.findOneAndUpdate(
    { _id: profile._id },
    { plusUntil: until },
    { new: true },
  );
  refreshPresence(updated!);
  res.json({
    success: true,
    data: { plusUntil: updated!.plusUntil, creditMinor: updated!.creditMinor },
  });
}

/** Pays into tonight's themed night. Once per night; paying twice is refused. */
export async function joinNight(req: Request, res: Response): Promise<void> {
  const profile = await profileOf(req);
  const night = tonight();
  if (!night?.theme) throw ApiError.badRequest('There is no themed night tonight');
  const day = matchDay(hoursAt().opensAt);
  if (await MatchEntry.exists({ user: profile.user, day })) {
    res.json({ success: true, data: { entered: true, creditMinor: profile.creditMinor } });
    return;
  }
  const creditMinor = await spend(
    profile.user,
    night.theme.entryMinor,
    'entry',
    day,
    `${night.theme.title} — entry`,
  );
  try {
    await MatchEntry.create({ user: profile.user, day, priceMinor: night.theme.entryMinor });
  } catch {
    /* Two taps raced and the other one entered: give this one back. */
    await refund(profile.user, night.theme.entryMinor, day, 'Already entered');
  }
  res.json({ success: true, data: { entered: true, creditMinor } });
}

/**
 * Sends a rose or a drink to someone you swapped usernames with. It shows next
 * to their username on both screens, and arrives live if they are on Match.
 */
export async function sendGift(req: Request, res: Response): Promise<void> {
  const { gift } = req.body as MatchGiftInput;
  const profile = await profileOf(req);
  const call = await MatchCall.findOne({ callId: String(req.params.callId) });
  const me = profile.user;
  if (!call || (!call.male.equals(me) && !call.female.equals(me))) {
    throw ApiError.notFound('No such call');
  }
  if (!call.revealedAt) throw ApiError.conflict('Gifts are for people you both shared with');
  const to = call.male.equals(me) ? call.female : call.male;
  const price = MATCH_PRICES.gift[gift];
  const creditMinor = await spend(me, price, 'gift', call.callId, `Sent a ${gift}`);
  const sent = await MatchGift.create({
    callId: call.callId,
    from: me,
    to,
    gift,
    priceMinor: price,
  });
  hub.notify(String(to), 'gift', { callId: call.callId, gift });
  void remember(String(to), {
    kind: 'gift',
    about: String(sent._id),
    title: `${profile.handle ? `@${profile.handle}` : 'A match'} sent you a ${gift}`,
    body: 'They’re in Your matches.',
    from: String(me),
  });
  res.status(201).json({ success: true, data: { gift, creditMinor } });
}

/** Step one of the badge: the pose to make. Free; nothing is charged yet. */
export async function startVerification(req: Request, res: Response): Promise<void> {
  const profile = await profileOf(req);
  if (profile.verifiedAt) throw ApiError.conflict('You are already verified');
  const open = await MatchVerification.findOne({
    user: profile.user,
    status: { $in: ['draft', 'pending'] },
  });
  if (open?.status === 'pending') throw ApiError.conflict('Your photo is being checked');
  const prompt = POSES[crypto.randomInt(POSES.length)];
  const draft = open
    ? Object.assign(open, { prompt })
    : new MatchVerification({ user: profile.user, prompt });
  await draft.save();
  res.json({ success: true, data: { prompt } });
}

/** Step two: the selfie, queued for staff. Free now; `spend` is a no-op at zero. */
export async function submitVerification(req: Request, res: Response): Promise<void> {
  const { photo } = req.body as MatchVerificationInput;
  const profile = await profileOf(req);
  const draft = await MatchVerification.findOne({ user: profile.user, status: 'draft' });
  if (!draft) throw ApiError.badRequest('Start again — ask for a pose first');

  const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(photo);
  if (!match) throw ApiError.badRequest('That is not a photo');
  const bytes = Buffer.from(match[2], 'base64');
  if (bytes.length > PHOTO_MAX_BYTES) throw ApiError.badRequest('That photo is too large');

  const creditMinor = await spend(
    profile.user,
    MATCH_PRICES.badge,
    'badge',
    String(draft._id),
    `Verified badge check — ${naira(MATCH_PRICES.badge)}`,
  );
  draft.photo = bytes;
  draft.photoType = match[1];
  draft.status = 'pending';
  draft.priceMinor = MATCH_PRICES.badge;
  draft.submittedAt = new Date();
  await draft.save();
  res.json({ success: true, data: { status: 'pending', creditMinor } });
}

/* ------------------------------------------------------------ spending --- */

/** What each kind of spend is shown as. Refunds come back off the calls they were for. */
const SPEND_GROUPS = {
  minute: 'calls',
  companion: 'companion',
  gift: 'gifts',
  plus: 'plus',
  entry: 'nights',
  badge: 'nights',
} as const;
type SpendGroup = (typeof SPEND_GROUPS)[keyof typeof SPEND_GROUPS];
const SPEND_ORDER: SpendGroup[] = ['calls', 'companion', 'gifts', 'plus', 'nights'];

const DAY_MS = 24 * 60 * 60 * 1000;
/* A spend at 12:30am belongs to the night before: Match+ talks until midnight
   and later, so nights are counted from 6am to 6am, Lagos time. */
const nightOf = (at: number) => matchDay(at - 6 * 60 * 60 * 1000);

/** The days of a period, oldest first, and where it starts. */
function periodDays(period: 'month' | 'last' | 'week', now = Date.now()) {
  const today = nightOf(now);
  const [year, month] = today.split('-').map(Number);
  let first: string;
  let count: number;
  if (period === 'week') {
    first = nightOf(now - 6 * DAY_MS);
    count = 7;
  } else {
    const y = period === 'last' ? (month === 1 ? year - 1 : year) : year;
    const m = period === 'last' ? (month === 1 ? 12 : month - 1) : month;
    first = `${y}-${String(m).padStart(2, '0')}-01`;
    count = new Date(Date.UTC(y, m, 0)).getUTCDate();
  }
  const start = Date.parse(`${first}T06:00:00Z`) - env.matchUtcOffset * 60 * 60 * 1000;
  const days = Array.from({ length: count }, (_, index) =>
    new Date(Date.parse(`${first}T12:00:00Z`) + index * DAY_MS).toISOString().slice(0, 10),
  );
  return { days, start, end: start + count * DAY_MS, today };
}

/**
 * Where their credit went over a period: the total, split by what it bought,
 * a bar per night, and the calls and matches it came with. For the Wallet's
 * "Where your credit went" card.
 */
export async function getSpending(req: Request, res: Response): Promise<void> {
  const profile = await profileOf(req);
  const raw = String(req.query.period ?? 'month');
  const period = raw === 'last' || raw === 'week' ? raw : 'month';
  const { days, start, end, today } = periodDays(period);
  const range = { $gte: new Date(start), $lt: new Date(end) };
  const me = profile.user;

  const [rows, calls, matches] = await Promise.all([
    MatchLedger.find({
      user: me,
      createdAt: range,
      kind: { $in: [...Object.keys(SPEND_GROUPS), 'refund'] },
    })
      .select('kind amountMinor ref createdAt')
      .lean(),
    MatchCall.countDocuments({ $or: [{ male: me }, { female: me }], startedAt: range }),
    MatchCall.countDocuments({ $or: [{ male: me }, { female: me }], revealedAt: range }),
  ]);

  const groups: Record<SpendGroup, number> = {
    calls: 0,
    companion: 0,
    gifts: 0,
    plus: 0,
    nights: 0,
  };
  const perNight = new Map<string, number>(days.map((day) => [day, 0]));
  for (const row of rows) {
    const group: SpendGroup =
      row.kind !== 'refund'
        ? SPEND_GROUPS[row.kind as keyof typeof SPEND_GROUPS]
        : row.ref?.startsWith(COMPANION_REF)
          ? 'companion'
          : 'calls';
    const minor = -row.amountMinor;
    groups[group] += minor;
    const night = nightOf(row.createdAt.getTime());
    if (perNight.has(night)) perNight.set(night, perNight.get(night)! + minor);
  }
  for (const group of SPEND_ORDER) groups[group] = Math.max(0, groups[group]);
  const spentMinor = SPEND_ORDER.reduce((sum, group) => sum + groups[group], 0);
  const nights = days.map((day) => ({
    day,
    minor: Math.max(0, perNight.get(day) ?? 0),
    /* Days still to come this month show as empty slots, as in the design. */
    future: day > today,
  }));
  const active = nights.filter((night) => night.minor > 0).length;

  res.json({
    success: true,
    data: {
      period,
      spentMinor,
      creditMinor: profile.creditMinor,
      groups: SPEND_ORDER.map((group) => ({ group, minor: groups[group] })),
      nights,
      /* Whole naira: an average to the kobo reads as false precision. */
      avgMinor: active ? Math.round(spentMinor / active / 100) * 100 : 0,
      calls,
      matches,
      streak: profile.streak?.count ?? 0,
      plusDaysLeft:
        isPlus(profile) && profile.plusUntil
          ? Math.max(0, Math.ceil((profile.plusUntil.getTime() - Date.now()) / DAY_MS))
          : null,
    },
  });
}
