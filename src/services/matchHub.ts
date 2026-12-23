import { randomBytes } from 'node:crypto';
import type { Response } from 'express';
import { env } from '../config/env';
import { MatchCall, type MatchEndReason } from '../models/MatchCall';
import {
  MatchDay,
  MatchProfile,
  type IMatchProfile,
  type MatchBilling,
  type MatchGender,
  type MatchHandles,
} from '../models/MatchProfile';
import { ApiError } from '../utils/ApiError';
import { hoursAt, lateAt, matchDay } from './matchHours';
import { tonight } from './matchNights';
import { pickPrompt } from './matchPrompts';
import { zoneOf } from './matchZones';
import { isPlus, MATCH_PRICES, NotEnoughCredit, refund, spend } from './matchWallet';
import { pushPublicKey } from './vapid';

/**
 * Match, live: who is online, who is waiting, who is talking to whom.
 *
 * Every person with Match open holds one server-sent-events stream; everything
 * Deck tells them travels down it, and everything they tell Deck is an
 * ordinary POST. Men wait in one line and women in the other. Whenever someone
 * joins a line, the hub pairs the longest-waiting man with the longest-waiting
 * woman who can hear each other — not blocked either way, not just matched.
 * People who share a zone go together first, and someone may ask for one zone.
 *
 * The voices never pass through here. The hub introduces the two browsers by
 * relaying their WebRTC offer, answer and network candidates, then keeps the
 * clock: two minutes from the moment both say they can hear each other, after
 * which it ends the call for both. Only a call that ran out its time opens a
 * share window, and X and Instagram usernames are revealed only if both press share.
 *
 * Match keeps evening hours (see `matchHours.ts`): nobody joins a line while
 * it is closed, the lines empty at closing time, and calls already running
 * finish. Until enough people are online, everyone sees "busy" or "quiet"
 * rather than a small number (`publicView`); staff see the real figures.
 *
 * Like the multiplayer hub, this lives in one process's memory: Deck runs one
 * instance. A person whose stream drops has a short grace to reconnect before
 * they leave the line or the call.
 */

export type MatchState = 'idle' | 'waiting' | 'calling';

interface Person {
  userId: string;
  gender: MatchGender;
  /** A Match+ member: may join the line in the late window. */
  plus: boolean;
  /** Has the Verified badge, which the person they talk to sees. */
  verified: boolean;
  /** The country they chose, or empty. Matching prefers the same one. */
  country: string;
  /** The zones they are in. Matching prefers someone who shares one. */
  zones: Set<string>;
  /** The zone they asked to be matched in, while they wait; null for anyone. */
  zone: string | null;
  /** Until then only that zone will do; after it, anyone. */
  zoneUntil: number;
  zoneTimer: NodeJS.Timeout | null;
  blocked: Set<string>;
  lines: Set<Response>;
  state: MatchState;
  waitingSince: number;
  callId: string | null;
  goneTimer: NodeJS.Timeout | null;
}

interface Call {
  id: string;
  male: string;
  female: string;
  /** Who makes the WebRTC offer; the other answers. */
  caller: string;
  matchedAt: number;
  startedAt: number | null;
  endsAt: number | null;
  connected: Set<string>;
  state: 'connecting' | 'live' | 'ended';
  endReason: MatchEndReason | null;
  shareUntil: number;
  shares: Map<string, MatchHandles>;
  revealed: boolean;
  /** The one free extra minute: added by either person's tap. */
  freeAdded: boolean;
  /** Whoever pressed "Keep talking", and what they have paid for. */
  payers: Map<string, Payer>;
  /** The icebreaker both people see, and how many times it has been swapped. */
  prompt: string;
  promptSwaps: number;
  /** Who said they'd like to talk again. Only a pair who both did is told. */
  again: Set<string>;
  /** These two had both asked to talk again; this call is that. */
  reunion: boolean;
  /** One called the other back by Match handle. */
  callback: boolean;
  /** The zone they share, whose questions they get. */
  zone: string | null;
  /** Who tapped "Go on a date". Only a pair who both did is told, and a date is made. */
  dates: Set<string>;
  timer: NodeJS.Timeout | null;
}

/**
 * Someone paying to keep a call going once its free time is up. Time is
 * bought ahead in small blocks — ten seconds at a time per-second, a minute
 * at a time per-minute — and the next block is bought just before the last
 * runs out, so the call never stops while their credit lasts.
 */
interface Payer {
  mode: MatchBilling;
  /** Match+: the time is free. */
  plus: boolean;
  /** Bought time runs to here. Never before the free time ends. */
  paidUntil: number;
  spentMinor: number;
  /** Stopped paying, or ran out: no more blocks are bought. */
  stopped: boolean;
  /* What the last block cost and when it started, for a per-second refund. */
  block: { from: number; ms: number; minor: number } | null;
  renew: NodeJS.Timeout | null;
}

const CALL_MS = env.matchCallSeconds * 1000;
const SHARE_MS = env.matchShareSeconds * 1000;
/** Long enough for two phones on mobile data to find each other. */
const CONNECT_MS = 25_000;
/** A stream that drops may come back this quickly, as phones switch networks. */
const GRACE_MS = 10_000;
/** Asking for a zone waits this long for someone in it before taking anyone. */
const ZONE_FIRST_MS = env.matchZoneSeconds * 1000;
/** The same two people are not matched again within this long. */
const REMATCH_MS = 10 * 60 * 1000;
/** Two people can talk this many times in all; after that they are not matched again. */
export const MAX_CALLS_TOGETHER = 5;
const HEARTBEAT_MS = 15_000;
/** The free extra minute: as long as the first, so tests can shorten both. */
const EXTRA_MS = CALL_MS;
/** Paid time is bought this far ahead, per billing mode. */
const BLOCK_MS: Record<MatchBilling, number> = { second: 10_000, minute: 60_000 };
/** The next block is bought this long before the current one runs out. */
const RENEW_EARLY_MS = 2_500;
/** A call's icebreaker can be swapped this many times, so it stays a nudge, not a game. */
const PROMPT_SWAPS = 3;
/** "Talk again" lasts this long; after a month without meeting, it lapses. */
const AGAIN_MS = 30 * 24 * 60 * 60 * 1000;

const people = new Map<string, Person>();
const queues: Record<MatchGender, string[]> = { male: [], female: [] };
const calls = new Map<string, Call>();
const recent = new Map<string, number>();
/* How many times each pair has actually talked — calls that connected, not
   ones that failed to. Loaded from the call history at start-up. */
const talked = new Map<string, number>();
/* Pairs who both asked to talk again, and when they did. They are matched
   ahead of everyone else; the next call they connect on uses it up. */
const againPairs = new Map<string, number>();

const pairKey = (a: string, b: string) => [a, b].sort().join(':');

/**
 * Someone calling back a person they swapped with, by Match handle. It rings
 * for `RING_MS`: the other person answers or declines, the caller hangs up, or
 * it is missed. Someone away from Match gets a push, and the ring is waiting
 * for them if they open Match before it stops. One ring per caller, and one
 * per person being called.
 */
interface Ring {
  id: string;
  from: string;
  to: string;
  /** What the person being called sees: the caller's Match handle and badge. */
  caller: { handle: string; verified: boolean };
  /** What the caller sees: the handle they are calling. */
  callee: { handle: string };
  until: number;
  timer: NodeJS.Timeout;
}
const RING_MS = 40_000;
const rings = new Map<string, Ring>();
const ringFrom = (userId: string) => [...rings.values()].find((ring) => ring.from === userId);
const ringTo = (userId: string) => [...rings.values()].find((ring) => ring.to === userId);

/* ------------------------------------------------------------ writing --- */

function write(res: Response, event: string, data: unknown): void {
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

/** Tells someone something outside a call — a gift arriving, a new balance. */
export function notify(userId: string, event: string, data: unknown): void {
  tell(userId, event, data);
}

function tell(userId: string, event: string, data: unknown): void {
  for (const res of people.get(userId)?.lines ?? []) write(res, event, data);
}

export function counts() {
  let male = 0;
  let female = 0;
  for (const person of people.values()) {
    if (person.gender === 'male') male += 1;
    else female += 1;
  }
  return { total: male + female, male, female };
}

/* What browsers need to subscribe to pings; null when pings are not set up. */
const pushKey = pushPublicKey();

/**
 * What everyone may see: the hours, whether anyone is on each side, and the
 * real numbers only once there are enough of them to encourage rather than
 * put off.
 */
export function publicView() {
  const now = counts();
  return {
    hours: hoursAt(),
    late: lateAt(),
    tonight: tonight(),
    live: now.total >= env.matchCountsFrom ? now : null,
    available: { male: now.male > 0, female: now.female > 0 },
    pushKey,
  };
}

/* The busiest moment of each evening, for staff. Written at most every 10s. */
let peakTimer: NodeJS.Timeout | null = null;
function notePeak(): void {
  if (peakTimer) return;
  peakTimer = setTimeout(() => {
    peakTimer = null;
    const now = counts();
    void MatchDay.updateOne(
      { day: matchDay() },
      { $max: { peakOnline: now.total, peakMale: now.male, peakFemale: now.female } },
      { upsert: true },
    ).catch(() => undefined);
  }, 10_000);
}

/* Someone arrived: a listener (the pinger) may tell people who are away. */
let arrivalListener: ((gender: MatchGender) => void) | null = null;
export function onArrival(listener: (gender: MatchGender) => void): void {
  arrivalListener = listener;
}
function arrived(gender: MatchGender): void {
  if (hoursAt().open) arrivalListener?.(gender);
}

/* A call connected: invites and streaks count it. Listeners must not throw. */
export interface StartedCall {
  callId: string;
  male: string;
  female: string;
  startedAt: number;
}
const startListeners: ((call: StartedCall) => void)[] = [];
export function onCallStarted(listener: (call: StartedCall) => void): void {
  startListeners.push(listener);
}

/* Regular hours just ended for the evening: the nightly recap goes out. */
const closingListeners: (() => void)[] = [];
export function onClosing(listener: () => void): void {
  closingListeners.push(listener);
}

export function isOnline(userId: string): boolean {
  return Boolean(people.get(userId)?.lines.size);
}

/* Online counts change often; everyone hears at most every 1.5s. */
let onlineTimer: NodeJS.Timeout | null = null;
function announceOnline(): void {
  if (onlineTimer) return;
  onlineTimer = setTimeout(() => {
    onlineTimer = null;
    const view = publicView();
    for (const person of people.values())
      for (const res of person.lines) write(res, 'online', view);
  }, 1500);
}

function announceQueue(): void {
  for (const gender of ['male', 'female'] as const) {
    const other = gender === 'male' ? 'female' : 'male';
    queues[gender].forEach((userId, index) =>
      tell(userId, 'queue', {
        position: index + 1,
        otherWaiting: queues[other].length > 0,
        ...zoneWait(people.get(userId)),
      }),
    );
  }
}

/** The zone someone is waiting for, and whether anyone will do by now. */
const zoneWait = (person?: Person) => ({
  zone: zoneName(person?.zone),
  widened: Boolean(person?.zone && !holding(person)),
});

const zoneName = (slug: string | null | undefined) => (slug && zoneOf(slug)?.name) || null;

/** What a person's screen should show right now — sent on every (re)connect. */
function snapshot(person: Person) {
  const call = person.callId ? calls.get(person.callId) : undefined;
  return {
    online: publicView(),
    state: person.state,
    position: person.state === 'waiting' ? queues[person.gender].indexOf(person.userId) + 1 : null,
    call:
      call && call.state !== 'ended'
        ? {
            callId: call.id,
            caller: call.caller === person.userId,
            startedAt: call.startedAt,
            endsAt: call.endsAt,
            time: timeView(call, person.userId),
            them: { verified: Boolean(people.get(partnerOf(call, person.userId))?.verified) },
            prompt: call.prompt,
            reunion: call.reunion,
            zone: zoneName(call.zone),
          }
        : null,
    ring: ringView(person.userId),
    serverNow: Date.now(),
  };
}

/* ------------------------------------------------------------- people --- */

export interface Presence {
  userId: string;
  gender: MatchGender;
  plus: boolean;
  verified: boolean;
  country: string;
  zones: string[];
  blocked: string[];
}

/** What the hub needs to know about someone, from their profile. */
export const presenceOf = (profile: IMatchProfile): Presence => ({
  userId: String(profile.user),
  gender: profile.gender,
  plus: isPlus(profile),
  verified: Boolean(profile.verifiedAt),
  country: profile.country ?? '',
  zones: (profile.zones ?? []).map((membership) => membership.zone),
  blocked: profile.blocked.map(String),
});

/** Opens one person's stream. It stays open until they go away. */
export function attach(presence: Presence, res: Response): void {
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  let person = people.get(presence.userId);
  if (person) {
    if (person.goneTimer) clearTimeout(person.goneTimer);
    person.goneTimer = null;
  } else {
    person = {
      userId: presence.userId,
      gender: presence.gender,
      plus: presence.plus,
      verified: presence.verified,
      country: presence.country,
      zones: new Set(presence.zones),
      zone: null,
      zoneUntil: 0,
      zoneTimer: null,
      blocked: new Set(presence.blocked),
      lines: new Set(),
      state: 'idle',
      waitingSince: 0,
      callId: null,
      goneTimer: null,
    };
    people.set(presence.userId, person);
  }
  update(presence);
  const fresh = person.lines.size === 0;
  person.lines.add(res);
  write(res, 'hello', snapshot(person));
  announceOnline();
  notePeak();
  if (fresh) arrived(person.gender);

  const heartbeat = setInterval(() => res.write(': keep-alive\n\n'), HEARTBEAT_MS);
  res.on('close', () => {
    clearInterval(heartbeat);
    const current = people.get(presence.userId);
    if (!current) return;
    current.lines.delete(res);
    if (current.lines.size === 0 && !current.goneTimer) {
      current.goneTimer = setTimeout(() => depart(presence.userId), GRACE_MS);
    }
  });
}

/** A profile changed — a new block, Match+, a badge — and the hub should know. */
export function update(presence: Presence): void {
  const person = people.get(presence.userId);
  if (!person) return;
  person.plus = presence.plus;
  person.verified = presence.verified;
  person.country = presence.country;
  person.zones = new Set(presence.zones);
  person.blocked = new Set(presence.blocked);
}

/** Gone for good: out of the line, out of any call, off the count. */
function depart(userId: string): void {
  const person = people.get(userId);
  if (!person) return;
  if (person.state === 'waiting') unqueue(person);
  if (person.state === 'calling' && person.callId) {
    const call = calls.get(person.callId);
    if (call) end(call, 'left', userId);
  }
  /* Whoever they were calling stops hearing it; a ring to them keeps going,
     since a push may yet bring them back. */
  const calling = ringFrom(userId);
  if (calling) stopRing(calling, 'cancelled');
  people.delete(userId);
  announceOnline();
  announceQueue();
}

/**
 * Takes someone out at once, quietly — out of any line or call, streams
 * closed. Their page reconnects by itself and comes back as they are now
 * (after staff switch their section, say).
 */
export function reset(userId: string): void {
  const person = people.get(userId);
  if (!person) return;
  if (person.goneTimer) clearTimeout(person.goneTimer);
  const lines = [...person.lines];
  depart(userId);
  for (const res of lines) res.end();
}

/** Removes someone from the hub at once and closes their streams — a ban. */
export function kick(userId: string): void {
  const person = people.get(userId);
  if (!person) return;
  tell(userId, 'banned', {});
  for (const res of person.lines) res.end();
  if (person.goneTimer) clearTimeout(person.goneTimer);
  depart(userId);
}

function present(userId: string): Person {
  const person = people.get(userId);
  if (!person || person.lines.size === 0) throw ApiError.conflict('Open Match first');
  return person;
}

/* ------------------------------------------------------------ the line --- */

function unqueue(person: Person): void {
  queues[person.gender] = queues[person.gender].filter((id) => id !== person.userId);
  person.state = 'idle';
  askZone(person, null);
}

/**
 * Sets the zone someone wants to be matched in. For the first while only its
 * members will do; then the line is tried again with anyone allowed, so a
 * quiet zone never leaves someone waiting for nobody.
 */
function askZone(person: Person, zone: string | null): void {
  if (person.zoneTimer) clearTimeout(person.zoneTimer);
  person.zoneTimer = null;
  person.zone = zone;
  person.zoneUntil = zone ? Date.now() + ZONE_FIRST_MS : 0;
  if (!zone) return;
  person.zoneTimer = setTimeout(() => {
    person.zoneTimer = null;
    person.zoneUntil = 0;
    pairUp();
    announceQueue();
  }, ZONE_FIRST_MS);
}

const holding = (person: Person) => Boolean(person.zone) && person.zoneUntil > Date.now();

/** Joins the line; `zone` asks for someone from that zone first. */
export function enqueue(userId: string, zone: string | null = null): { position: number } {
  const person = present(userId);
  if (person.state === 'calling') throw ApiError.conflict('You are in a call');
  if (!hoursAt().open && !(person.plus && lateAt().open)) {
    const hour = env.matchHours.open % 12 || 12;
    const opens = `${hour}${env.matchHours.open < 12 ? 'am' : 'pm'}`;
    throw ApiError.conflict(
      lateAt().open
        ? `Match is closed — it opens at ${opens}. Match+ members talk until midnight.`
        : `Match is closed — it opens at ${opens}`,
    );
  }
  if (person.state !== 'waiting') {
    person.state = 'waiting';
    person.waitingSince = Date.now();
    queues[person.gender].push(userId);
    arrived(person.gender);
  }
  if (person.zone !== zone) askZone(person, zone);
  pairUp();
  announceQueue();
  const position = queues[person.gender].indexOf(userId) + 1;
  return { position };
}

export function dequeue(userId: string): void {
  const person = people.get(userId);
  if (person?.state === 'waiting') unqueue(person);
  announceQueue();
}

function canMeet(man: Person, woman: Person): boolean {
  if (man.lines.size === 0 || woman.lines.size === 0) return false;
  if (man.blocked.has(woman.userId) || woman.blocked.has(man.userId)) return false;
  const pair = pairKey(man.userId, woman.userId);
  if ((talked.get(pair) ?? 0) >= MAX_CALLS_TOGETHER) return false;
  const last = recent.get(pair);
  return !last || Date.now() - last > REMATCH_MS;
}

/** Neither is still holding out for a zone the other isn't in. */
const zonesAllow = (a: Person, b: Person) =>
  (!holding(a) || b.zones.has(a.zone!)) && (!holding(b) || a.zones.has(b.zone!));

/** The zone two people have in common: one that was asked for, else the first they share. */
function sharedZone(a: Person, b: Person): string | null {
  if (a.zone && b.zones.has(a.zone)) return a.zone;
  if (b.zone && a.zones.has(b.zone)) return b.zone;
  return [...a.zones].find((zone) => b.zones.has(zone)) ?? null;
}

/** How good a pair is: a zone that was asked for, then any shared zone, then the same country. */
function fit(a: Person, b: Person): number {
  const zone = sharedZone(a, b);
  const asked = zone !== null && (zone === a.zone || zone === b.zone);
  return (asked ? 4 : 0) + (zone ? 2 : 0) + (a.country && a.country === b.country ? 1 : 0);
}

/**
 * Pairs everyone it can. Two people who both asked to talk again go first,
 * whenever both are waiting, zones or not; then oldest waiting first on both
 * sides — someone who shares a zone first, then someone in the same country,
 * and otherwise whoever is waiting.
 */
function pairUp(): void {
  if (againPairs.size > 0) {
    for (const manId of [...queues.male]) {
      const man = people.get(manId);
      if (!man || man.state !== 'waiting') continue;
      const womanId = queues.female.find((id) => {
        const woman = people.get(id);
        return (
          woman?.state === 'waiting' && againPairs.has(pairKey(manId, id)) && canMeet(man, woman)
        );
      });
      if (womanId) begin(man, people.get(womanId)!);
    }
  }
  for (const manId of [...queues.male]) {
    const man = people.get(manId);
    if (!man || man.state !== 'waiting') continue;
    const open = queues.female.filter((id) => {
      const woman = people.get(id);
      return woman?.state === 'waiting' && canMeet(man, woman) && zonesAllow(man, woman);
    });
    /* The best fit; the one waiting longest among equals. */
    let best: Person | null = null;
    for (const id of open) {
      const woman = people.get(id)!;
      if (!best || fit(man, woman) > fit(man, best)) best = woman;
    }
    if (best) begin(man, best);
  }
}

/**
 * Something was said in a zone: tells its members who are here now. Not the
 * author, and nobody the author blocked or who blocked them.
 */
export function announceInZone(
  zone: string,
  author: { userId: string; blocked: string[] },
  dataFor: (userId: string) => unknown,
): void {
  const blocked = new Set(author.blocked);
  for (const person of people.values()) {
    if (person.userId === author.userId || !person.zones.has(zone)) continue;
    if (blocked.has(person.userId) || person.blocked.has(author.userId)) continue;
    tell(person.userId, 'zone', dataFor(person.userId));
  }
}

/* ------------------------------------------------------------ the call --- */

const questionsOf = (zone: string | null) => (zone ? zoneOf(zone)?.questions : undefined);

function begin(man: Person, woman: Person, callback = false): void {
  /* Two people calling back already know each other: no zone to introduce them. */
  const zone = callback ? null : sharedZone(man, woman);
  const call: Call = {
    id: `mc_${randomBytes(9).toString('base64url')}`,
    male: man.userId,
    female: woman.userId,
    caller: man.userId,
    matchedAt: Date.now(),
    startedAt: null,
    endsAt: null,
    connected: new Set(),
    state: 'connecting',
    endReason: null,
    shareUntil: 0,
    shares: new Map(),
    revealed: false,
    freeAdded: false,
    payers: new Map(),
    prompt: pickPrompt(undefined, questionsOf(zone)),
    promptSwaps: 0,
    again: new Set(),
    reunion: againPairs.has(pairKey(man.userId, woman.userId)),
    callback,
    zone,
    dates: new Set(),
    timer: null,
  };
  calls.set(call.id, call);
  const waits = {
    male: call.matchedAt - man.waitingSince,
    female: call.matchedAt - woman.waitingSince,
  };
  for (const person of [man, woman]) {
    unqueue(person);
    person.state = 'calling';
    person.callId = call.id;
    const partner = person === man ? woman : man;
    tell(person.userId, 'matched', {
      callId: call.id,
      caller: call.caller === person.userId,
      them: { verified: partner.verified },
      prompt: call.prompt,
      reunion: call.reunion,
      callback: call.callback,
      zone: zoneName(call.zone),
    });
  }
  recent.set(pairKey(man.userId, woman.userId), call.matchedAt);
  call.timer = setTimeout(() => {
    if (call.state === 'connecting') end(call, 'no-connection');
  }, CONNECT_MS);
  void MatchCall.create({
    callId: call.id,
    male: man.userId,
    female: woman.userId,
    matchedAt: new Date(call.matchedAt),
    maleWaitMs: waits.male,
    femaleWaitMs: waits.female,
    callback,
    zone,
  }).catch(() => undefined);
}

function inCall(userId: string, callId: string): Call {
  const call = calls.get(callId);
  if (!call || (call.male !== userId && call.female !== userId)) {
    throw ApiError.notFound('That call is not yours');
  }
  return call;
}

const partnerOf = (call: Call, userId: string) => (call.male === userId ? call.female : call.male);

/** Passes WebRTC set-up — an offer, an answer, a network candidate — across. */
export function relay(userId: string, callId: string, data: unknown): void {
  const call = inCall(userId, callId);
  if (call.state === 'ended') throw ApiError.conflict('This call has ended');
  tell(partnerOf(call, userId), 'signal', { callId, data });
}

/** One side can hear the other. When both can, the two minutes start. */
export function connected(userId: string, callId: string): void {
  const call = inCall(userId, callId);
  if (call.state !== 'connecting') return;
  call.connected.add(userId);
  if (call.connected.size < 2) return;

  if (call.timer) clearTimeout(call.timer);
  call.state = 'live';
  call.startedAt = Date.now();
  const pair = pairKey(call.male, call.female);
  talked.set(pair, (talked.get(pair) ?? 0) + 1);
  /* They asked to talk again, and now have: that wish is used up. */
  againPairs.delete(pair);
  call.endsAt = call.startedAt + CALL_MS;
  call.timer = setTimeout(() => end(call, 'time'), CALL_MS);
  /* Anyone who pressed Keep talking while connecting starts counting now. */
  for (const [id, payer] of call.payers) {
    payer.paidUntil = Math.max(payer.paidUntil, freeEnd(call));
    scheduleRenewal(call, id);
  }
  retime(call);
  for (const id of [call.male, call.female]) {
    tell(id, 'started', {
      callId,
      startedAt: call.startedAt,
      endsAt: call.endsAt,
      serverNow: Date.now(),
    });
  }
  void MatchCall.updateOne({ callId }, { startedAt: new Date(call.startedAt) }).catch(
    () => undefined,
  );
  const started: StartedCall = {
    callId,
    male: call.male,
    female: call.female,
    startedAt: call.startedAt,
  };
  for (const listener of startListeners) {
    try {
      listener(started);
    } catch {
      /* A listener's trouble is never the call's. */
    }
  }
}

/**
 * Another icebreaker, for both — on either person's tap, a few times a call.
 */
export function nextPrompt(userId: string, callId: string): { prompt: string } {
  const call = inCall(userId, callId);
  if (call.state === 'ended') throw ApiError.conflict('The call has ended');
  if (call.promptSwaps >= PROMPT_SWAPS) {
    throw ApiError.conflict('That’s the last question — over to you two');
  }
  call.promptSwaps += 1;
  call.prompt = pickPrompt(call.prompt, questionsOf(call.zone));
  for (const id of [call.male, call.female]) {
    tell(id, 'prompt', {
      callId,
      prompt: call.prompt,
      by: id === userId ? 'you' : 'them',
      left: PROMPT_SWAPS - call.promptSwaps,
    });
  }
  return { prompt: call.prompt };
}

/**
 * "I'd talk to them again", after a call that connected. Nobody hears about
 * one-sided interest; when both have said it, both are told, and the hub
 * matches them ahead of everyone else the next time both are in line.
 */
export function wantAgain(userId: string, callId: string): { mutual: boolean } {
  const call = inCall(userId, callId);
  if (call.state !== 'ended') throw ApiError.conflict('Wait until the call is over');
  if (!call.startedAt) throw ApiError.conflict('You two never got to talk');
  if (call.endReason === 'reported') throw ApiError.conflict('This call was reported');
  const other = partnerOf(call, userId);
  if (people.get(userId)?.blocked.has(other) || people.get(other)?.blocked.has(userId)) {
    throw ApiError.conflict('This call was reported');
  }
  call.again.add(userId);
  void MatchCall.updateOne({ callId }, { $addToSet: { againBy: userId } }).catch(() => undefined);
  const mutual = call.again.size === 2;
  if (mutual) {
    const pair = pairKey(call.male, call.female);
    if (!againPairs.has(pair)) {
      againPairs.set(pair, Date.now());
      for (const id of [call.male, call.female]) tell(id, 'again', { callId, mutual: true });
    }
  }
  return { mutual };
}

/**
 * "Go on a date": open after a call that ran its full time, for as long as
 * the share window. Nobody is told unless both tapped; `fresh` is true for
 * the tap that made it mutual, so the caller makes the date exactly once.
 */
export function wantDate(
  userId: string,
  callId: string,
): { mutual: boolean; fresh: boolean; male: string; female: string } {
  const call = inCall(userId, callId);
  if (call.endReason !== 'time')
    throw ApiError.conflict('You can ask once your two minutes are up');
  if (Date.now() > call.shareUntil) throw ApiError.conflict('The time to ask has passed');
  const other = partnerOf(call, userId);
  if (people.get(userId)?.blocked.has(other) || people.get(other)?.blocked.has(userId)) {
    throw ApiError.conflict('This call was reported');
  }
  const before = call.dates.size;
  call.dates.add(userId);
  const mutual = call.dates.size === 2;
  return { mutual, fresh: mutual && before === 1, male: call.male, female: call.female };
}

function end(call: Call, reason: MatchEndReason, by?: string): void {
  if (call.state === 'ended') return;
  if (call.timer) clearTimeout(call.timer);
  settlePayers(call, Date.now());
  call.state = 'ended';
  call.endReason = reason;
  call.shareUntil = reason === 'time' ? Date.now() + SHARE_MS : 0;
  for (const id of [call.male, call.female]) {
    const person = people.get(id);
    if (person && person.callId === call.id) {
      person.state = 'idle';
      person.callId = null;
    }
    tell(id, 'ended', {
      callId: call.id,
      reason,
      by: by ? (by === id ? 'you' : 'them') : null,
      canShare: reason === 'time',
      shareUntil: call.shareUntil,
      /* "Talk again" is open after any call that connected and wasn't reported,
         for as long as the hub remembers the call. */
      againUntil: call.startedAt && reason !== 'reported' ? Date.now() + SHARE_MS : 0,
      serverNow: Date.now(),
    });
  }
  void MatchCall.updateOne(
    { callId: call.id },
    { endedAt: new Date(), endReason: reason, endedBy: by ?? null },
  ).catch(() => undefined);
  /* Kept a little past the share window, then forgotten. */
  setTimeout(() => calls.delete(call.id), SHARE_MS + 10_000);
  announceOnline();
}

/* ------------------------------------------------------------- time --- */

/** When the free time ends: one minute, plus the free extra one if added. */
const freeEnd = (call: Call) =>
  (call.startedAt ?? Date.now()) + CALL_MS + (call.freeAdded ? EXTRA_MS : 0);

/** One side's view of the clock: free or paid, and who is paying. */
function timeView(call: Call, userId: string) {
  const mine = call.payers.get(userId);
  const theirs = call.payers.get(partnerOf(call, userId));
  return {
    freeAdded: call.freeAdded,
    freeEndsAt: call.startedAt ? freeEnd(call) : null,
    paying: {
      you: Boolean(mine && !mine.stopped),
      them: Boolean(theirs && !theirs.stopped),
    },
    mode: mine?.mode ?? null,
    spentMinor: mine?.spentMinor ?? 0,
  };
}

/**
 * Moves the end of the call to the later of the free time and whatever has
 * been paid for, and tells both sides. `note` says what just happened, for
 * the person it happened to and the other one.
 */
function retime(call: Call, note?: { kind: string; by: string }): void {
  if (call.state !== 'live' || !call.startedAt) {
    for (const id of [call.male, call.female]) {
      tell(id, 'time', {
        callId: call.id,
        endsAt: call.endsAt,
        time: timeView(call, id),
        serverNow: Date.now(),
      });
    }
    return;
  }
  const paid = Math.max(0, ...[...call.payers.values()].map((payer) => payer.paidUntil));
  call.endsAt = Math.max(freeEnd(call), paid);
  if (call.timer) clearTimeout(call.timer);
  call.timer = setTimeout(() => end(call, 'time'), Math.max(0, call.endsAt - Date.now()));
  for (const id of [call.male, call.female]) {
    tell(id, 'time', {
      callId: call.id,
      endsAt: call.endsAt,
      time: timeView(call, id),
      note: note ? { kind: note.kind, by: note.by === id ? 'you' : 'them' } : null,
      serverNow: Date.now(),
    });
  }
}

/**
 * The one free extra minute, for both, on either person's tap. A second tap,
 * from either side, has nothing more to give: after it, time is paid for.
 */
export function addFreeMinute(userId: string, callId: string): void {
  const call = inCall(userId, callId);
  if (call.state === 'ended') throw ApiError.conflict('The call has ended');
  if (call.freeAdded)
    throw ApiError.conflict('The free minute is already added — keep talking to go on');
  call.freeAdded = true;
  /* Anyone already paying starts after the new free minute instead. */
  for (const payer of call.payers.values()) payer.paidUntil += EXTRA_MS;
  retime(call, { kind: 'free', by: userId });
  void MatchCall.updateOne({ callId }, { extended: true, extensions: 1 }).catch(() => undefined);
}

const blockPrice = (payer: Pick<Payer, 'mode' | 'plus'>) =>
  payer.plus
    ? 0
    : payer.mode === 'second'
      ? (BLOCK_MS.second / 1000) * MATCH_PRICES.second
      : MATCH_PRICES.minute;

/**
 * Buys the next block of time for one payer. False if they couldn't pay;
 * they then stop, and the call runs on only as long as someone else pays.
 */
async function buyBlock(call: Call, userId: string): Promise<boolean> {
  const payer = call.payers.get(userId);
  if (!payer || payer.stopped || call.state === 'ended') return false;
  const ms = BLOCK_MS[payer.plus ? 'minute' : payer.mode];
  const minor = blockPrice(payer);
  try {
    await spend(
      userId,
      minor,
      'minute',
      call.id,
      payer.plus
        ? 'Extra time · Match+'
        : `Extra time · ${payer.mode === 'second' ? 'per second' : 'per minute'}`,
    );
  } catch {
    payer.stopped = true;
    return false;
  }
  /* The call may have ended while the charge went through. */
  if ((call.state as Call['state']) === 'ended') {
    if (minor > 0) await refund(userId, minor, call.id, 'Call ended first');
    return false;
  }
  const from = Math.max(payer.paidUntil, freeEnd(call), Date.now());
  payer.paidUntil = from + ms;
  payer.spentMinor += minor;
  payer.block = { from, ms, minor };
  return true;
}

function scheduleRenewal(call: Call, userId: string): void {
  const payer = call.payers.get(userId);
  if (!payer || payer.stopped || call.state !== 'live') return;
  if (payer.renew) clearTimeout(payer.renew);
  payer.renew = setTimeout(
    () => {
      void buyBlock(call, userId).then((ok) => {
        if (ok) scheduleRenewal(call, userId);
        retime(call, ok ? undefined : { kind: 'out-of-credit', by: userId });
      });
    },
    Math.max(0, payer.paidUntil - Date.now() - RENEW_EARLY_MS),
  );
}

/**
 * "Keep talking": this person pays to carry the call on past its free time,
 * for both of them. Their first block is bought now, so a tap with no credit
 * is refused straight away instead of when the free time runs out.
 */
export async function keepTalking(
  userId: string,
  callId: string,
  mode: MatchBilling,
  plus: boolean,
): Promise<void> {
  const call = inCall(userId, callId);
  if (call.state === 'ended') throw ApiError.conflict('The call has ended');
  const existing = call.payers.get(userId);
  if (existing && !existing.stopped) return;
  const payer: Payer = existing ?? {
    mode,
    plus,
    paidUntil: 0,
    spentMinor: 0,
    stopped: false,
    block: null,
    renew: null,
  };
  payer.stopped = false;
  call.payers.set(userId, payer);
  const minor = blockPrice(payer);
  try {
    if (!(await buyBlock(call, userId))) throw new Error('declined');
  } catch {
    payer.stopped = true;
    retime(call);
    const profile = await MatchProfile.findOne({ user: userId }).select('creditMinor');
    throw new NotEnoughCredit(minor, profile?.creditMinor ?? 0, userId);
  }
  if (call.state === 'live') scheduleRenewal(call, userId);
  retime(call, { kind: 'paying', by: userId });
}

/** Stops paying. Per second, the unused seconds come back; a minute is kept. */
export async function stopPaying(userId: string, callId: string): Promise<void> {
  const call = inCall(userId, callId);
  const payer = call.payers.get(userId);
  if (!payer || payer.stopped) return;
  payer.stopped = true;
  if (payer.renew) clearTimeout(payer.renew);
  const back = unusedMinor(payer, call, Date.now());
  if (back > 0) {
    payer.spentMinor -= back;
    payer.paidUntil = Math.max(Date.now(), freeEnd(call));
    await refund(userId, back, call.id, 'Extra time not used');
  }
  retime(call, { kind: 'stopped', by: userId });
}

/** What a per-second payer bought but won't use, from `at`: whole seconds only. */
function unusedMinor(payer: Payer, call: Call, at: number): number {
  if (payer.plus || payer.mode !== 'second' || !payer.block) return 0;
  const usedFrom = Math.max(at, freeEnd(call));
  const unusedMs = Math.max(0, payer.paidUntil - usedFrom);
  const seconds = Math.floor(Math.min(unusedMs, payer.block.ms) / 1000);
  return Math.min(payer.block.minor, seconds * MATCH_PRICES.second);
}

/** At the end: stop every renewal and hand back unused per-second time. */
function settlePayers(call: Call, at: number): void {
  for (const [id, payer] of call.payers) {
    if (payer.renew) clearTimeout(payer.renew);
    const back = unusedMinor(payer, call, at);
    payer.stopped = true;
    if (back > 0) {
      payer.spentMinor -= back;
      void refund(id, back, call.id, 'Extra time not used').catch(() => undefined);
    }
  }
}

export function leave(userId: string, callId: string, reason: MatchEndReason = 'left'): void {
  end(inCall(userId, callId), reason, userId);
}

/** The other person in a call, for reports. */
export function partner(userId: string, callId: string): string {
  return partnerOf(inCall(userId, callId), userId);
}

/**
 * Presses share. Nothing is revealed until both have; then each hears the
 * other's username. Open only after a call that ran its full two minutes.
 */
export function share(
  userId: string,
  callId: string,
  handles: MatchHandles,
): { revealed: boolean } {
  const call = inCall(userId, callId);
  if (call.endReason !== 'time')
    throw ApiError.conflict('You can share once your two minutes are up');
  if (Date.now() > call.shareUntil) throw ApiError.conflict('The time to share has passed');
  if (!handles.x && !handles.instagram && !handles.handle) {
    throw ApiError.badRequest('Add a Match handle, X or Instagram first');
  }
  call.shares.set(userId, handles);
  if (call.shares.size === 2 && !call.revealed) {
    call.revealed = true;
    for (const id of [call.male, call.female]) {
      tell(id, 'revealed', { callId, handles: call.shares.get(partnerOf(call, id)) });
    }
  }
  return { revealed: call.revealed };
}

/* -------------------------------------------------------- calling back --- */

/* Someone is being called while away from Match: a listener (the pinger)
   may push it to their phone. */
let ringAwayListener: ((userId: string, callerHandle: string) => void) | null = null;
export function onRingAway(listener: (userId: string, callerHandle: string) => void): void {
  ringAwayListener = listener;
}

/* A call back that rang out, or that the caller gave up on, before it was
   answered: a listener (the mailer) may email the person it was for. */
type RingMissed = (userId: string, callerHandle: string, callerId: string) => void;
let ringMissedListener: RingMissed | null = null;
export function onRingMissed(listener: RingMissed): void {
  ringMissedListener = listener;
}

export type RingEnd = 'answered' | 'declined' | 'cancelled' | 'missed';

/** A ring as one of its two people sees it. */
function ringView(userId: string) {
  const ring = ringTo(userId) ?? ringFrom(userId);
  if (!ring) return null;
  const incoming = ring.to === userId;
  return {
    ringId: ring.id,
    direction: incoming ? ('in' as const) : ('out' as const),
    handle: incoming ? ring.caller.handle : ring.callee.handle,
    verified: incoming ? ring.caller.verified : false,
    leftMs: Math.max(0, ring.until - Date.now()),
  };
}

function stopRing(ring: Ring, reason: RingEnd): void {
  clearTimeout(ring.timer);
  if (rings.get(ring.id) !== ring) return;
  rings.delete(ring.id);
  for (const id of [ring.from, ring.to]) tell(id, 'ring-ended', { ringId: ring.id, reason });
  if (reason === 'missed' || reason === 'cancelled')
    ringMissedListener?.(ring.to, ring.caller.handle, ring.from);
}

/**
 * Calls back someone the caller swapped Match handles with. The controller
 * has already checked they swapped, that neither blocked the other and that
 * both have handles; `late` says both are Match+ members, who may also call in
 * the late window. Leaving the line is part of calling: a call from the line
 * mustn't land while this one rings.
 */
export function ring(
  fromId: string,
  toId: string,
  caller: { handle: string; verified: boolean },
  callee: { handle: string },
  late: boolean,
): { ringId: string; away: boolean } {
  const from = present(fromId);
  if (from.state === 'calling') throw ApiError.conflict('You are in a call');
  if (!hoursAt().open && !(late && lateAt().open)) {
    throw ApiError.conflict(
      lateAt().open
        ? 'Match is closed. After hours, you can call back only if you both have Match+.'
        : 'Match is closed — you can call back while it’s open.',
    );
  }
  const to = people.get(toId);
  if (to?.state === 'calling') {
    throw ApiError.conflict(`@${callee.handle} is in a call — try again in a couple of minutes.`);
  }
  const theirs = ringTo(toId) ?? ringFrom(toId);
  if (theirs && theirs.from !== fromId) {
    throw ApiError.conflict(`@${callee.handle} is on another call — try again in a minute.`);
  }
  const mine = ringFrom(fromId);
  if (mine) stopRing(mine, 'cancelled');
  const incoming = ringTo(fromId);
  if (incoming) stopRing(incoming, 'declined');
  if (from.state === 'waiting') {
    unqueue(from);
    announceQueue();
  }

  const id = `mr_${randomBytes(9).toString('base64url')}`;
  const until = Date.now() + RING_MS;
  const entry: Ring = {
    id,
    from: fromId,
    to: toId,
    caller,
    callee,
    until,
    timer: setTimeout(() => {
      const current = rings.get(id);
      if (current) stopRing(current, 'missed');
    }, RING_MS),
  };
  rings.set(id, entry);
  tell(toId, 'ring', ringView(toId));
  tell(fromId, 'ring', ringView(fromId));
  const away = !isOnline(toId);
  if (away) ringAwayListener?.(toId, caller.handle);
  return { ringId: id, away };
}

/** Picks up: the two of them go straight into a call, past the line. */
export function answer(userId: string, ringId: string): { answered: true } {
  const entry = rings.get(ringId);
  if (!entry || entry.to !== userId) throw ApiError.notFound('That call has stopped ringing');
  const callee = present(userId);
  const caller = people.get(entry.from);
  if (!caller || caller.lines.size === 0) {
    stopRing(entry, 'cancelled');
    throw ApiError.conflict('They hung up');
  }
  if (callee.state === 'calling' || caller.state === 'calling') {
    stopRing(entry, 'cancelled');
    throw ApiError.conflict('One of you is already in a call');
  }
  if (callee.gender === caller.gender) throw ApiError.conflict('That call can’t connect');
  stopRing(entry, 'answered');
  const now = Date.now();
  for (const person of [caller, callee]) {
    if (person.state === 'waiting') unqueue(person);
    person.waitingSince = now;
  }
  const [man, woman] = caller.gender === 'male' ? [caller, callee] : [callee, caller];
  begin(man, woman, true);
  announceQueue();
  return { answered: true };
}

/** Says no to a ring; the caller hears that it was declined. */
export function decline(userId: string, ringId: string): void {
  const entry = rings.get(ringId);
  if (entry?.to === userId) stopRing(entry, 'declined');
}

/** The caller hangs up before anyone answers. */
export function hangUpRing(userId: string, ringId: string): void {
  const entry = rings.get(ringId);
  if (entry?.from === userId) stopRing(entry, 'cancelled');
}

/*
 * Opening and closing time. At closing the lines empty — anyone mid-call
 * finishes their call — and everyone hears the new hours.
 */
let wasOpen = hoursAt().open;
let wasLate = lateAt().open;
setInterval(() => {
  const open = hoursAt().open;
  const late = lateAt().open;
  if (open === wasOpen && late === wasLate) return;
  const closing = wasOpen && !open;
  wasOpen = open;
  wasLate = late;
  if (closing) {
    for (const listener of closingListeners) {
      try {
        listener();
      } catch {
        /* Closing goes ahead regardless. */
      }
    }
  }
  if (!open) {
    /* At closing, Match+ members may stay in line for the late window. */
    for (const gender of ['male', 'female'] as const) {
      queues[gender] = queues[gender].filter((userId) => {
        const person = people.get(userId);
        if (late && person?.plus) return true;
        if (person) {
          person.state = 'idle';
          askZone(person, null);
        }
        tell(userId, 'closed', {});
        return false;
      });
    }
  }
  const view = publicView();
  for (const person of people.values()) for (const res of person.lines) write(res, 'online', view);
}, 15_000).unref();

/**
 * Counts every pair's connected calls from the history, so the limit on
 * talking to the same person survives a restart. Called once at start-up.
 */
export async function loadTalkedCounts(): Promise<void> {
  const pairs = await MatchCall.aggregate<{
    _id: { male: unknown; female: unknown };
    count: number;
  }>([
    { $match: { startedAt: { $ne: null } } },
    { $group: { _id: { male: '$male', female: '$female' }, count: { $sum: 1 } } },
  ]);
  for (const pair of pairs) {
    talked.set(pairKey(String(pair._id.male), String(pair._id.female)), pair.count);
  }
}

/**
 * Rebuilds who wants to talk again from the last month of calls, so it
 * survives a restart: a pair's mutual "again" stands until they next connect.
 * Called once at start-up.
 */
export async function loadAgainPairs(): Promise<void> {
  const history = await MatchCall.find({
    startedAt: { $gte: new Date(Date.now() - AGAIN_MS) },
  })
    .sort({ startedAt: 1 })
    .select('male female againBy startedAt')
    .lean();
  for (const call of history) {
    const pair = pairKey(String(call.male), String(call.female));
    againPairs.delete(pair);
    if ((call.againBy ?? []).length >= 2) againPairs.set(pair, call.startedAt!.getTime());
  }
}

/* Old wishes lapse, checked hourly. */
setInterval(() => {
  const cutoff = Date.now() - AGAIN_MS;
  for (const [pair, at] of againPairs) if (at < cutoff) againPairs.delete(pair);
}, 60 * 60_000).unref();

/** For tests: the hub back to empty. */
export function resetMatchHub(): void {
  for (const call of calls.values()) if (call.timer) clearTimeout(call.timer);
  for (const person of people.values()) askZone(person, null);
  people.clear();
  calls.clear();
  recent.clear();
  talked.clear();
  againPairs.clear();
  queues.male = [];
  queues.female = [];
}
