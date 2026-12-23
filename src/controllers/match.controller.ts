import type { Request, Response } from 'express';
import { MatchCall, MatchReport } from '../models/MatchCall';
import { MATCH_POLICY, MatchProfile, MatchPush, type IMatchProfile } from '../models/MatchProfile';
import { MatchEntry, MatchGift } from '../models/MatchMoney';
import { describeDevice } from '../services/device';
import { cancelDatesBetween } from './matchDates.controller';
import * as hub from '../services/matchHub';
import { hoursAt, matchDay } from '../services/matchHours';
import { inviterFor, inviteSummary } from '../services/matchInvites';
import { recapFor, streakView } from '../services/matchStreaks';
import { tonight } from '../services/matchNights';
import { checkUnsubscribe } from '../services/matchMail';
import { pushPublicKey } from '../services/matchPing';
import { HANDLE_COOLDOWN_MS } from '../services/gameId';
import { iceServersFor } from '../services/matchRelay';
import { isPlus } from '../services/matchWallet';
import { zoneOf } from '../services/matchZones';
import { ApiError } from '../utils/ApiError';
import type {
  CreateMatchProfileInput,
  MatchPushInput,
  MatchQualityInput,
  MatchQueueInput,
  MatchReportInput,
  MatchSectionRequestInput,
  MatchSignalInput,
  UpdateMatchProfileInput,
} from '../validators/match.validators';

/**
 * Match — match.onedeck.africa: two voices, two minutes.
 *
 * Signed in with Google through Deck's own accounts. A person says once
 * whether they are a man or a woman and confirms they are an adult; from then
 * on they open a stream (`stream`), join their line (`joinQueue`) and the
 * match hub does the rest. See `services/matchHub.ts` for the live half.
 */

/** Distinct people reporting someone within this window ban them for a week. */
const REPORTS_TO_BAN = 3;
const REPORT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const BAN_MS = 7 * 24 * 60 * 60 * 1000;
const SIGNAL_MAX_BYTES = 16 * 1024;

/** The age they gave, plus the whole years since they gave it. */
function currentAge(profile: IMatchProfile): number | null {
  if (profile.age == null) return null;
  if (!profile.ageAt) return profile.age;
  const years = Math.floor((Date.now() - profile.ageAt.getTime()) / (365.25 * 24 * 60 * 60 * 1000));
  return profile.age + Math.max(0, years);
}

/**
 * Gives a profile a Match handle, or changes it. Choosing the first one is
 * free; after that it changes at most once every 30 days, so the people
 * someone swapped with can still recognise who is calling. Saved by the
 * caller; a taken handle is refused here, and the unique index settles a race.
 */
async function chooseHandle(profile: IMatchProfile, handle: string): Promise<void> {
  if (profile.handle === handle) return;
  const changed = profile.handleChangedAt;
  if (profile.handle && changed && Date.now() - changed.getTime() < HANDLE_COOLDOWN_MS) {
    const next = new Date(changed.getTime() + HANDLE_COOLDOWN_MS);
    throw ApiError.badRequest('Some fields need your attention', [
      {
        field: 'handle',
        message: `You can change your Match handle again on ${next.toLocaleDateString('en-GB', { day: 'numeric', month: 'long' })}`,
      },
    ]);
  }
  if (await MatchProfile.exists({ handle, _id: { $ne: profile._id } })) throw handleTaken();
  if (profile.handle) profile.handleChangedAt = new Date();
  profile.handle = handle;
}

const handleTaken = () =>
  new ApiError(409, 'That handle is taken', [{ field: 'handle', message: 'That handle is taken' }]);

/** Saves a profile, turning a handle that was taken in the meantime into the usual answer. */
async function saveProfile(profile: IMatchProfile): Promise<void> {
  try {
    await profile.save();
  } catch (error) {
    if ((error as { code?: number }).code === 11000) throw handleTaken();
    throw error;
  }
}

const banned = (profile: IMatchProfile) =>
  Boolean(profile.bannedUntil && profile.bannedUntil.getTime() > Date.now());

function toProfileResponse(profile: IMatchProfile, pings = false) {
  return {
    gender: profile.gender,
    x: profile.x,
    instagram: profile.instagram,
    handle: profile.handle ?? '',
    bannedUntil: banned(profile) ? profile.bannedUntil : null,
    sectionRequested: Boolean(profile.sectionRequest),
    pings,
    creditMinor: profile.creditMinor,
    plusUntil: isPlus(profile) ? profile.plusUntil : null,
    verified: Boolean(profile.verifiedAt),
    billing: profile.billing ?? 'second',
    country: profile.country ?? '',
    age: currentAge(profile),
    city: profile.city ?? '',
    bio: profile.bio ?? '',
    streak: streakView(profile),
    /* The policy version to tell them about, or null if they already know. */
    policyNotice: profile.policySeen === MATCH_POLICY ? null : MATCH_POLICY,
    emailAlerts: {
      dates: profile.emailAlerts?.dates !== false,
      calls: profile.emailAlerts?.calls !== false,
      nightly: profile.emailAlerts?.nightly !== false,
    },
  };
}

const presence = hub.presenceOf;

/** The caller's profile, ready to match — or a reason they cannot. */
export async function ready(req: Request): Promise<IMatchProfile> {
  const profile = await MatchProfile.findOne({ user: req.user!._id });
  if (!profile) throw ApiError.badRequest('Set up Match first');
  if (banned(profile)) throw ApiError.forbidden('Your account is paused after reports');
  return profile;
}

/**
 * Whether Match is open and whether anyone is on each side — numbers only once
 * there are enough of them. Public: the landing page shows it.
 */
export function online(_req: Request, res: Response): void {
  res.json({ success: true, data: hub.publicView() });
}

export async function getMe(req: Request, res: Response): Promise<void> {
  const profile = await MatchProfile.findOne({ user: req.user!._id });
  const pings = profile ? Boolean(await MatchPush.exists({ user: req.user!._id })) : false;
  res.json({ success: true, data: profile ? toProfileResponse(profile, pings) : null });
}

/** Turns on pings for this browser: its push subscription, from the Push API. */
export async function subscribePush(req: Request, res: Response): Promise<void> {
  const input = req.body as MatchPushInput;
  if (!pushPublicKey()) throw ApiError.badRequest('Pings are not available right now');
  await MatchPush.findOneAndUpdate(
    { endpoint: input.endpoint },
    { user: req.user!._id, endpoint: input.endpoint, keys: input.keys },
    { upsert: true },
  );
  res.json({ success: true, data: { pings: true } });
}

/** Turns pings off — for this browser, or everywhere if no endpoint is given. */
export async function unsubscribePush(req: Request, res: Response): Promise<void> {
  const endpoint = typeof req.body?.endpoint === 'string' ? req.body.endpoint : null;
  await MatchPush.deleteMany(
    endpoint ? { user: req.user!._id, endpoint } : { user: req.user!._id },
  );
  res.json({ success: true, data: { pings: false } });
}

/** "I chose the wrong section": a request for staff, who can switch it. */
export async function requestSection(req: Request, res: Response): Promise<void> {
  const input = req.body as MatchSectionRequestInput;
  const profile = await MatchProfile.findOneAndUpdate(
    { user: req.user!._id },
    { sectionRequest: { note: input.note ?? '', at: new Date() } },
    { new: true },
  );
  if (!profile) throw ApiError.badRequest('Set up Match first');
  res.json({ success: true, data: toProfileResponse(profile) });
}

/** Memberships starting now, so nothing said before counts as unread. */
const joining = (zones: string[] = []) => {
  const now = new Date();
  return zones.map((zone) => ({ zone, joinedAt: now, seenAt: now, read: [] }));
};

/** First visit: gender, the adult check, age, city and a bio, and any zones. */
export async function createMe(req: Request, res: Response): Promise<void> {
  const input = req.body as CreateMatchProfileInput;
  const existing = await MatchProfile.findOne({ user: req.user!._id });
  if (existing) {
    if (existing.gender !== input.gender) {
      throw ApiError.conflict('Your section is already set');
    }
    if (input.x !== undefined) existing.x = input.x;
    if (input.instagram !== undefined) existing.instagram = input.instagram;
    if (input.handle !== undefined) await chooseHandle(existing, input.handle);
    if (input.country !== undefined) existing.country = input.country;
    existing.age = input.age;
    existing.ageAt = new Date();
    existing.city = input.city;
    existing.bio = input.bio;
    /* Sent twice by a shaky connection: never overwrite zones already joined. */
    if (!existing.zones?.length && input.zones?.length) existing.set('zones', joining(input.zones));
    await saveProfile(existing);
    hub.update(presence(existing));
    res.json({ success: true, data: toProfileResponse(existing) });
    return;
  }
  if (input.handle && (await MatchProfile.exists({ handle: input.handle }))) throw handleTaken();
  const profile = new MatchProfile({
    user: req.user!._id,
    gender: input.gender,
    x: input.x ?? '',
    instagram: input.instagram ?? '',
    handle: input.handle || null,
    country: input.country ?? '',
    age: input.age,
    ageAt: new Date(),
    city: input.city,
    bio: input.bio,
    adultAt: new Date(),
    policySeen: MATCH_POLICY,
    zones: joining(input.zones),
    /* An unknown or own code is ignored, not refused: it shouldn't block signing up. */
    invitedBy: await inviterFor(input.invite, req.user!._id),
  });
  await saveProfile(profile);
  res.status(201).json({ success: true, data: toProfileResponse(profile) });
}

/** Changes the Match handle, usernames, country, age, city, bio or billing. The section stays as it was set. */
export async function updateMe(req: Request, res: Response): Promise<void> {
  const input = req.body as UpdateMatchProfileInput;
  const profile = await MatchProfile.findOne({ user: req.user!._id });
  if (!profile) throw ApiError.badRequest('Set up Match first');
  if (input.gender && input.gender !== profile.gender) {
    throw ApiError.conflict('Your section is already set');
  }
  if (input.x !== undefined) profile.x = input.x;
  if (input.instagram !== undefined) profile.instagram = input.instagram;
  if (input.handle !== undefined) await chooseHandle(profile, input.handle);
  if (input.country !== undefined) profile.country = input.country;
  if (input.billing !== undefined) profile.billing = input.billing;
  if (input.age !== undefined) {
    profile.age = input.age;
    profile.ageAt = new Date();
  }
  if (input.city !== undefined) profile.city = input.city;
  if (input.bio !== undefined) profile.bio = input.bio;
  /* Only the current one: a page left open can't close a notice it never showed. */
  if (input.policySeen === MATCH_POLICY) profile.policySeen = MATCH_POLICY;
  if (input.emailAlerts) {
    for (const [alert, on] of Object.entries(input.emailAlerts)) {
      if (typeof on === 'boolean') profile.set(`emailAlerts.${alert}`, on);
    }
  }
  await saveProfile(profile);
  hub.update(presence(profile));
  res.json({ success: true, data: toProfileResponse(profile) });
}

/** The live line: counts, the queue, matches, call set-up, the clock. */
export async function stream(req: Request, res: Response): Promise<void> {
  const profile = await ready(req);
  /* Seen tonight, for the "Match opens tonight" email. Written at most hourly. */
  if (!profile.seenAt || Date.now() - profile.seenAt.getTime() > 60 * 60 * 1000) {
    void MatchProfile.updateOne({ _id: profile._id }, { seenAt: new Date() }).catch(
      () => undefined,
    );
  }
  hub.attach(presence(profile), res);
}

/**
 * The link at the bottom of every Match email: turns that one alert off, no
 * sign-in needed. GET from the link; POST from mail apps' own unsubscribe
 * button (RFC 8058). Answers with a small page either way.
 */
export async function emailOff(req: Request, res: Response): Promise<void> {
  const user = String(req.query.u ?? '');
  const alert = checkUnsubscribe(user, String(req.query.a ?? ''), String(req.query.k ?? ''));
  const page = (title: string, line: string) =>
    res
      .status(alert ? 200 : 400)
      .type('html')
      .send(
        `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><body style="margin:0;min-height:100vh;display:grid;place-items:center;background:#0f0c10;color:#f4f2ee;font-family:-apple-system,Segoe UI,Roboto,sans-serif;text-align:center;padding:24px"><div><p style="font:13px Menlo,monospace;letter-spacing:3px;text-transform:uppercase;color:#ff8fab">match</p><h1 style="font-size:24px;font-weight:600">${title}</h1><p style="color:#bdb6bf;max-width:340px">${line}</p><p><a href="/" style="color:#ff8fab">Open Match</a></p></div></body>`,
      );
  if (!alert || !/^[a-f0-9]{24}$/.test(user)) {
    page(
      'That link didn’t work',
      'Turn email alerts off in Match instead: open You, then Email alerts.',
    );
    return;
  }
  await MatchProfile.updateOne({ user }, { [`emailAlerts.${alert}`]: false });
  page(
    'Done — no more of those',
    'You can turn it back on any time in Match: open You, then Email alerts.',
  );
}

export async function joinQueue(req: Request, res: Response): Promise<void> {
  const profile = await ready(req);
  /* A themed night with an entry fee: only people who paid in may join. */
  const hours = hoursAt();
  const night = tonight();
  if (hours.open && night?.theme && night.theme.entryMinor > 0) {
    const paid = await MatchEntry.exists({ user: profile.user, day: matchDay(hours.opensAt) });
    if (!paid) {
      throw new ApiError(402, `Tonight is ${night.theme.title} — join tonight to find someone.`, {
        code: 'MATCH_ENTRY',
      });
    }
  }
  const { zone } = req.body as MatchQueueInput;
  if (zone && !(profile.zones ?? []).some((membership) => membership.zone === zone)) {
    throw ApiError.conflict('Join that zone first');
  }
  /* Fresh flags: Match+ or a badge may have arrived since the line opened. */
  hub.update(presence(profile));
  res.json({ success: true, data: hub.enqueue(String(req.user!._id), zone ?? null) });
}

export function leaveQueue(req: Request, res: Response): void {
  hub.dequeue(String(req.user!._id));
  res.json({ success: true, data: { left: true } });
}

export function signal(req: Request, res: Response): void {
  const input = req.body as MatchSignalInput;
  if (JSON.stringify(input.data).length > SIGNAL_MAX_BYTES) {
    throw ApiError.badRequest('That message is too large');
  }
  hub.relay(String(req.user!._id), String(req.params.callId), input.data);
  res.json({ success: true, data: { sent: true } });
}

/**
 * A browser's report on how a call sounded, sent as it ends. Only the two
 * people in the call can report, once each; the device is read from the
 * request, not trusted from the body.
 */
export async function callQuality(req: Request, res: Response): Promise<void> {
  const input = req.body as MatchQualityInput;
  const userId = req.user!._id;
  const call = await MatchCall.findOne({ callId: String(req.params.callId) }).select('male female');
  if (!call) throw ApiError.notFound('No such call');
  const side = call.male.equals(userId) ? 'male' : call.female.equals(userId) ? 'female' : null;
  if (!side) throw ApiError.forbidden('Not your call');
  const device = describeDevice(req.headers['user-agent']);
  await MatchCall.updateOne(
    { _id: call._id, [`quality.${side}`]: null },
    {
      [`quality.${side}`]: {
        connected: input.connected,
        route: input.route,
        lossPct: input.lossPct ?? null,
        concealedPct: input.concealedPct ?? null,
        jitterMs: input.jitterMs ?? null,
        rttMs: input.rttMs ?? null,
        heardSeconds: input.heardSeconds ?? null,
        ...device,
        at: new Date(),
      },
    },
  );
  res.json({ success: true, data: { recorded: true } });
}

/** The STUN and TURN servers this person's browser should call with. */
export async function iceServers(req: Request, res: Response): Promise<void> {
  res.json({ success: true, data: await iceServersFor(String(req.user!._id)) });
}

/**
 * One side can hear the other. It also says which way the audio went —
 * straight across, or through the relay — so staff can see how many calls the
 * relay rescues.
 */
export function connected(req: Request, res: Response): void {
  const callId = String(req.params.callId);
  hub.connected(String(req.user!._id), callId);
  if ((req.body as { route?: unknown } | undefined)?.route === 'relay') {
    void MatchCall.updateOne({ callId }, { relayed: true }).catch(() => undefined);
  }
  res.json({ success: true, data: { ok: true } });
}

/** The free extra minute: either person's tap adds it, for both. */
export function extend(req: Request, res: Response): void {
  hub.addFreeMinute(String(req.user!._id), String(req.params.callId));
  res.json({ success: true, data: { added: true } });
}

/**
 * "Keep talking": pays, by this person's chosen billing, to carry the call on
 * for both once the free time is up. Free with Match+. Refused at once if
 * they can't cover the first block, since no checkout can open mid-call.
 */
export async function keepTalking(req: Request, res: Response): Promise<void> {
  const profile = await ready(req);
  await hub.keepTalking(
    String(req.user!._id),
    String(req.params.callId),
    profile.billing ?? 'second',
    isPlus(profile),
  );
  res.json({ success: true, data: { paying: true } });
}

/** Stops paying; unused per-second time comes back. */
export async function stopPaying(req: Request, res: Response): Promise<void> {
  await hub.stopPaying(String(req.user!._id), String(req.params.callId));
  res.json({ success: true, data: { paying: false } });
}

export function leaveCall(req: Request, res: Response): void {
  hub.leave(String(req.user!._id), String(req.params.callId));
  res.json({ success: true, data: { left: true } });
}

export async function share(req: Request, res: Response): Promise<void> {
  const profile = await ready(req);
  const callId = String(req.params.callId);
  const result = hub.share(String(req.user!._id), callId, {
    x: profile.x,
    instagram: profile.instagram,
    handle: profile.handle ?? '',
  });
  await MatchCall.updateOne(
    { callId },
    {
      $addToSet: { sharedBy: req.user!._id },
      ...(result.revealed ? { $set: { revealedAt: new Date() } } : {}),
    },
  );
  res.json({ success: true, data: result });
}

/**
 * Reports the other person. They are blocked for the reporter at once, a live
 * call ends, and three different reporters within a week pause their account.
 */
export async function report(req: Request, res: Response): Promise<void> {
  const input = req.body as MatchReportInput;
  const me = String(req.user!._id);
  const callId = String(req.params.callId);
  const other = hub.partner(me, callId);

  try {
    await MatchReport.create({
      callId,
      reporter: me,
      reported: other,
      reason: input.reason,
      note: input.note ?? '',
    });
  } catch (error) {
    if ((error as { code?: number }).code !== 11000) throw error;
  }

  const mine = await MatchProfile.findOneAndUpdate(
    { user: me },
    { $addToSet: { blocked: other } },
    { new: true },
  );
  if (mine) hub.update(presence(mine));
  /* No date survives a report. */
  await cancelDatesBetween(me, String(other), me);
  try {
    hub.leave(me, callId, 'reported');
  } catch {
    /* Already over. */
  }

  const reporters = await MatchReport.distinct('reporter', {
    reported: other,
    /* Calls only. Anyone in a zone can report a post without ever meeting its
       author, so those hide the post and leave pausing to staff. */
    callId: { $not: /^zone:/ },
    status: { $ne: 'dismissed' },
    createdAt: { $gt: new Date(Date.now() - REPORT_WINDOW_MS) },
  });
  if (reporters.length >= REPORTS_TO_BAN) {
    await MatchProfile.updateOne({ user: other }, { bannedUntil: new Date(Date.now() + BAN_MS) });
    hub.kick(other);
  }
  res.json({ success: true, data: { reported: true, blocked: true } });
}

/** Another icebreaker, for both people in the call. */
export function nextPrompt(req: Request, res: Response): void {
  res.json({
    success: true,
    data: hub.nextPrompt(String(req.user!._id), String(req.params.callId)),
  });
}

/** "I'd talk to them again" — both are told only if both said it. */
export function again(req: Request, res: Response): void {
  res.json({
    success: true,
    data: hub.wantAgain(String(req.user!._id), String(req.params.callId)),
  });
}

/** The caller's invite code and link, and what their invites have earned. */
export async function invite(req: Request, res: Response): Promise<void> {
  const profile = await MatchProfile.findOne({ user: req.user!._id });
  if (!profile) throw ApiError.badRequest('Set up Match first');
  res.json({ success: true, data: await inviteSummary(profile) });
}

/** This evening in numbers — or the last evening's, while Match is closed. */
export async function recap(req: Request, res: Response): Promise<void> {
  const profile = await MatchProfile.findOne({ user: req.user!._id });
  if (!profile) throw ApiError.badRequest('Set up Match first');
  res.json({ success: true, data: await recapFor(profile) });
}

/** Everyone the caller swapped usernames with, newest first. */
export async function matches(req: Request, res: Response): Promise<void> {
  const me = req.user!._id;
  const calls = await MatchCall.find({
    revealedAt: { $ne: null },
    $or: [{ male: me }, { female: me }],
  })
    .sort({ revealedAt: -1 })
    .limit(30);
  const others = calls.map((call) => (String(call.male) === String(me) ? call.female : call.male));
  const [profiles, gifts] = await Promise.all([
    MatchProfile.find({ user: { $in: others } }).select('user x instagram handle verifiedAt'),
    MatchGift.find({ callId: { $in: calls.map((call) => call.callId) } }).sort({ createdAt: 1 }),
  ]);
  const handles = new Map(
    profiles.map((p) => [
      String(p.user),
      { x: p.x, instagram: p.instagram, handle: p.handle ?? '' },
    ]),
  );
  const verified = new Set(profiles.filter((p) => p.verifiedAt).map((p) => String(p.user)));
  const giftsFor = (callId: string) =>
    gifts
      .filter((gift) => gift.callId === callId)
      .map((gift) => ({ gift: gift.gift, mine: gift.from.equals(me) }));
  res.json({
    success: true,
    data: calls
      .map((call, index) => ({
        callId: call.callId,
        handles: handles.get(String(others[index])) ?? { x: '', instagram: '', handle: '' },
        verified: verified.has(String(others[index])),
        gifts: giftsFor(call.callId),
        at: call.revealedAt,
        /* Both were on the call, so neither learns anything new from these. */
        zone: (call.zone && zoneOf(call.zone)?.name) || null,
        talkedSeconds:
          call.startedAt && call.endedAt
            ? Math.max(0, Math.round((call.endedAt.getTime() - call.startedAt.getTime()) / 1000))
            : null,
      }))
      .filter((match) => match.handles.x || match.handles.instagram || match.handles.handle),
  });
}

/**
 * Calls back someone from "Your matches", named by the call where the two of
 * them swapped. Both need a Match handle — it is how each sees who is calling
 * — and a block either way, or a pause, stops it.
 */
export async function ring(req: Request, res: Response): Promise<void> {
  const mine = await ready(req);
  const me = mine.user;
  const call = await MatchCall.findOne({
    callId: String(req.params.callId),
    revealedAt: { $ne: null },
    $or: [{ male: me }, { female: me }],
  }).select('male female');
  if (!call) throw ApiError.notFound('You can only call back people you swapped with');
  const other = call.male.equals(me) ? call.female : call.male;
  const theirs = await MatchProfile.findOne({ user: other });
  if (!mine.handle) throw ApiError.badRequest('Choose your Match handle first');
  if (!theirs?.handle) throw ApiError.conflict('They haven’t chosen a Match handle yet');
  if (
    banned(theirs) ||
    mine.blocked.some((id) => id.equals(other)) ||
    theirs.blocked.some((id) => id.equals(me))
  ) {
    throw ApiError.conflict(`@${theirs.handle} can’t take calls right now`);
  }
  res.json({
    success: true,
    data: hub.ring(
      String(me),
      String(other),
      { handle: mine.handle, verified: Boolean(mine.verifiedAt) },
      { handle: theirs.handle },
      isPlus(mine) && isPlus(theirs),
    ),
  });
}

export function answerRing(req: Request, res: Response): void {
  res.json({ success: true, data: hub.answer(String(req.user!._id), String(req.params.ringId)) });
}

export function declineRing(req: Request, res: Response): void {
  hub.decline(String(req.user!._id), String(req.params.ringId));
  res.json({ success: true, data: { declined: true } });
}

export function hangUpRing(req: Request, res: Response): void {
  hub.hangUpRing(String(req.user!._id), String(req.params.ringId));
  res.json({ success: true, data: { cancelled: true } });
}
