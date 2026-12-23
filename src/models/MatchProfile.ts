import mongoose, { Schema, type Document, type Model } from 'mongoose';

/**
 * A person's Match settings: which section they talk from, the X and
 * Instagram usernames they may choose to share, and who they never want to
 * hear again.
 *
 * Gender is set once. It decides who a person is matched with, so letting it
 * change at will would let anyone hop queues; someone who chose wrong asks
 * (`sectionRequest`) and staff switch it.
 */

export const MATCH_GENDERS = ['male', 'female'] as const;
export type MatchGender = (typeof MATCH_GENDERS)[number];

/**
 * Where two people carry on after a call: X, Instagram, or their Match handle
 * — the one that keeps them on Match, for calling back. Any may be empty, not
 * all, to share.
 */
export interface MatchHandles {
  x: string;
  instagram: string;
  handle: string;
}

/** How someone pays for time past the free minutes: by the second, or by the whole minute. */
export const MATCH_BILLINGS = ['second', 'minute'] as const;
export type MatchBilling = (typeof MATCH_BILLINGS)[number];

/**
 * Where credit came from, spent in this order: Deck's free credit first,
 * then gift card credit, then credit people paid for. `creditMinor` is
 * always their sum, and is the only balance anyone is shown.
 */
export const MATCH_POTS = ['bonus', 'gift', 'paid'] as const;
export type MatchPot = (typeof MATCH_POTS)[number];
export type MatchPots = Record<MatchPot, number>;

export const MATCH_EMAIL_ALERTS = ['dates', 'calls', 'nightly'] as const;
export type MatchEmailAlert = (typeof MATCH_EMAIL_ALERTS)[number];
export type MatchEmailAlerts = Record<MatchEmailAlert, boolean>;

/** A zone someone joined (see `services/matchZones.ts`), and what they have read there. */
export interface MatchZoneMembership {
  zone: string;
  joinedAt: Date;
  /** Everything up to here counts as read. */
  seenAt: Date;
  /** Newer posts they opened one by one; emptied when they mark all read. */
  read: mongoose.Types.ObjectId[];
}

export interface IMatchProfile extends Document {
  _id: mongoose.Types.ObjectId;
  user: mongoose.Types.ObjectId;
  gender: MatchGender;
  /** Usernames without the @. Empty until added; at least one is needed to share. */
  x: string;
  instagram: string;
  /**
   * Their Match handle, lowercase, without the @: unique on Match and nowhere
   * else, so it says nothing about their Deck account or their GameID. Only
   * people they swapped with ever see it, and only those people can call them
   * back with it. Null until they choose one.
   */
  handle: string | null;
  /** When the handle last changed from one to another; the first choice doesn't count. */
  handleChangedAt: Date | null;
  /** When they confirmed they are 18 or older. */
  adultAt: Date;
  /** People this person blocked, by user id. Matching skips them both ways. */
  blocked: mongoose.Types.ObjectId[];
  /** Set by repeated reports or by staff; no matching until it passes. */
  bannedUntil: Date | null;
  /** A request to staff to switch section, for someone who chose wrong. */
  sectionRequest: { note: string; at: Date } | null;
  /** When this person was last pinged that someone is free — once an evening. */
  pingedAt: Date | null;
  /** Prepaid Match credit, kobo: the sum of `pots`, and the balance people see. */
  creditMinor: number;
  /** The same credit by where it came from; spent bonus → gift → paid. */
  pots: MatchPots;
  /** Paid time past the free minutes: per second (₦2/s) or per minute (₦100). */
  billing: MatchBilling;
  /** ISO 3166 country code they chose, e.g. NG. Empty until asked. Matching prefers the same one. */
  country: string;
  /**
   * Their age as they gave it, and when they gave it. Stored as given rather
   * than as a birthday, which Match never asks for; the age shown is this plus
   * the whole years since `ageAt`. Null on profiles made before it was asked.
   */
  age: number | null;
  ageAt: Date | null;
  /** The city they typed, free text. Empty on profiles made before it was asked. */
  city: string;
  /** A line about themselves, up to 160 characters. Empty until written. */
  bio: string;
  /** The zones they are in, up to `MAX_ZONES`. Matching prefers someone who shares one. */
  zones: MatchZoneMembership[];
  /** Match+ runs until this moment; null or past means not a member. */
  plusUntil: Date | null;
  /** When staff approved their selfie check; shown as a Verified badge. */
  verifiedAt: Date | null;
  /** Their own invite code, made the first time they look at it. */
  inviteCode: string | null;
  /** Whose invite brought them, if anyone's. Set only when the profile is made. */
  invitedBy: mongoose.Types.ObjectId | null;
  /** When their first real call paid out the invite bonus, to them and their inviter. */
  inviteRewardedAt: Date | null;
  /**
   * Evenings in a row with at least one call that connected. `lastDay` is the
   * Lagos date of the last such evening; `best` is the longest run ever.
   */
  streak: { count: number; best: number; lastDay: string };
  /** Which email alerts they get. All on until they turn one off. */
  emailAlerts: MatchEmailAlerts;
  /**
   * The version of the privacy policy and terms they were last told about: the
   * one they joined under, or whose notice in the lobby they closed. Empty on
   * profiles made before notices, so those people see the current one.
   */
  policySeen: string;
  /** Last time they opened Match, to the hour: the nightly email goes only to people seen lately. */
  seenAt: Date | null;
  /** How far they have read in the bell. */
  noticesSeenAt: Date | null;
  /** When the last "Match opens tonight" email went, so it goes once a night. */
  nightlyEmailAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * The privacy policy and terms now in force. Change it, and the wording of the
 * notice in the frontend's `lobby/PolicyNotice.tsx`, when a change to them is
 * one people must be told about: everyone then sees the notice once.
 */
export const MATCH_POLICY = '2026-12-23';

const profileSchema = new Schema<IMatchProfile>(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true, unique: true },
    gender: { type: String, enum: MATCH_GENDERS, required: true },
    x: { type: String, default: '', trim: true, maxlength: 15 },
    instagram: { type: String, default: '', trim: true, maxlength: 30 },
    handle: { type: String, default: null, lowercase: true, trim: true, maxlength: 24 },
    handleChangedAt: { type: Date, default: null },
    adultAt: { type: Date, required: true },
    blocked: { type: [Schema.Types.ObjectId], ref: 'User', default: [] },
    bannedUntil: { type: Date, default: null },
    sectionRequest: {
      type: new Schema(
        { note: { type: String, default: '', maxlength: 300 }, at: Date },
        { _id: false },
      ),
      default: null,
    },
    pingedAt: { type: Date, default: null },
    creditMinor: { type: Number, default: 0, min: 0 },
    pots: {
      bonus: { type: Number, default: 0, min: 0 },
      gift: { type: Number, default: 0, min: 0 },
      paid: { type: Number, default: 0, min: 0 },
    },
    billing: { type: String, enum: MATCH_BILLINGS, default: 'second' },
    country: { type: String, default: '', uppercase: true, match: /^([A-Z]{2})?$/ },
    age: { type: Number, default: null, min: 18, max: 99 },
    ageAt: { type: Date, default: null },
    city: { type: String, default: '', trim: true, maxlength: 60 },
    bio: { type: String, default: '', trim: true, maxlength: 160 },
    zones: {
      type: [
        new Schema<MatchZoneMembership>(
          {
            zone: { type: String, required: true },
            joinedAt: { type: Date, required: true },
            seenAt: { type: Date, required: true },
            read: { type: [Schema.Types.ObjectId], default: [] },
          },
          { _id: false },
        ),
      ],
      default: [],
    },
    plusUntil: { type: Date, default: null },
    verifiedAt: { type: Date, default: null },
    inviteCode: { type: String, default: null },
    invitedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null, index: true },
    inviteRewardedAt: { type: Date, default: null },
    streak: {
      count: { type: Number, default: 0 },
      best: { type: Number, default: 0 },
      lastDay: { type: String, default: '' },
    },
    emailAlerts: {
      dates: { type: Boolean, default: true },
      calls: { type: Boolean, default: true },
      nightly: { type: Boolean, default: true },
    },
    policySeen: { type: String, default: '' },
    seenAt: { type: Date, default: null },
    noticesSeenAt: { type: Date, default: null },
    nightlyEmailAt: { type: Date, default: null },
  },
  { timestamps: true },
);
/* Codes are made lazily, so most profiles have none: unique only among those that do. */
profileSchema.index(
  { inviteCode: 1 },
  { unique: true, partialFilterExpression: { inviteCode: { $type: 'string' } } },
);

/* How many people are in each zone. */
profileSchema.index({ 'zones.zone': 1 });
/* Zone feeds leave out anyone who blocked the reader, and anyone paused. */
profileSchema.index({ blocked: 1 });
profileSchema.index({ bannedUntil: 1 });

/* Most profiles have no handle yet: unique only among those that do. */
profileSchema.index(
  { handle: 1 },
  { unique: true, partialFilterExpression: { handle: { $type: 'string' } } },
);

export const MatchProfile: Model<IMatchProfile> =
  mongoose.models.MatchProfile ?? mongoose.model<IMatchProfile>('MatchProfile', profileSchema);

/* ---------------------------------------------------- push subscriptions --- */

/**
 * A browser that asked to be pinged when someone is free on Match. One per
 * device; a subscription the push service reports gone is deleted.
 */
export interface IMatchPush extends Document {
  _id: mongoose.Types.ObjectId;
  user: mongoose.Types.ObjectId;
  endpoint: string;
  keys: { p256dh: string; auth: string };
  createdAt: Date;
}

const pushSchema = new Schema<IMatchPush>(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    endpoint: { type: String, required: true, unique: true },
    keys: {
      p256dh: { type: String, required: true },
      auth: { type: String, required: true },
    },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

export const MatchPush: Model<IMatchPush> =
  mongoose.models.MatchPush ?? mongoose.model<IMatchPush>('MatchPush', pushSchema);

/* ------------------------------------------------------------- the days --- */

/** The most people online at once on a Match evening (Lagos date). */
export interface IMatchDay extends Document {
  day: string;
  peakOnline: number;
  peakMale: number;
  peakFemale: number;
}

const daySchema = new Schema<IMatchDay>({
  day: { type: String, required: true, unique: true },
  peakOnline: { type: Number, default: 0 },
  peakMale: { type: Number, default: 0 },
  peakFemale: { type: Number, default: 0 },
});

export const MatchDay: Model<IMatchDay> =
  mongoose.models.MatchDay ?? mongoose.model<IMatchDay>('MatchDay', daySchema);
