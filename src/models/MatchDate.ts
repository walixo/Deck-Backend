import mongoose, { Schema, type Document, type Model } from 'mongoose';

/**
 * An in-person date two people agreed to want, after a Match call that ran
 * its full time. Made only when both tapped "Go on a date"; from then on
 * either one proposes a plan — a day, a time, a kind of place and, if they
 * like, the place itself — and the other accepts it or proposes another.
 *
 * Match never arranges or checks the meeting: it only keeps the plan both
 * agreed to, and either person can call it off at any time. A report or a
 * block between them calls it off too.
 */

export const MATCH_DATE_KINDS = ['coffee', 'food', 'drinks', 'walk', 'activity'] as const;
export type MatchDateKind = (typeof MATCH_DATE_KINDS)[number];

export const MATCH_DATE_STATUSES = ['planning', 'set', 'cancelled'] as const;
export type MatchDateStatus = (typeof MATCH_DATE_STATUSES)[number];

export interface MatchDatePlan {
  /** Who proposed it: the other person is the one who can accept it. */
  by: mongoose.Types.ObjectId;
  /** The Lagos date, YYYY-MM-DD. */
  day: string;
  /** Lagos time, HH:MM. */
  time: string;
  kind: MatchDateKind;
  /** Free text, optional: "Café Neo, Lekki". */
  place: string;
}

export interface IMatchDate extends Document {
  _id: mongoose.Types.ObjectId;
  /** The call it came from: one date per call. */
  callId: string;
  male: mongoose.Types.ObjectId;
  female: mongoose.Types.ObjectId;
  status: MatchDateStatus;
  /** The plan on the table; while `set`, the one both agreed to. Null until someone proposes. */
  plan: MatchDatePlan | null;
  setAt: Date | null;
  cancelledBy: mongoose.Types.ObjectId | null;
  cancelledAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const planSchema = new Schema<MatchDatePlan>(
  {
    by: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    day: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
    time: { type: String, required: true, match: /^\d{2}:\d{2}$/ },
    kind: { type: String, enum: MATCH_DATE_KINDS, required: true },
    place: { type: String, default: '', trim: true, maxlength: 80 },
  },
  { _id: false },
);

const dateSchema = new Schema<IMatchDate>(
  {
    callId: { type: String, required: true, unique: true },
    male: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    female: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    status: { type: String, enum: MATCH_DATE_STATUSES, default: 'planning' },
    plan: { type: planSchema, default: null },
    setAt: { type: Date, default: null },
    cancelledBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    cancelledAt: { type: Date, default: null },
  },
  { timestamps: true },
);

export const MatchDate: Model<IMatchDate> =
  mongoose.models.MatchDate ?? mongoose.model<IMatchDate>('MatchDate', dateSchema);
