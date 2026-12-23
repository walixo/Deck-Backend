import mongoose, { Schema, type Model } from 'mongoose';

/**
 * Something that happened to someone on Match while they may not have been
 * looking: what the bell in the lobby lists. Kept for 30 days.
 */

export const MATCH_NOTICE_KINDS = ['date', 'missed', 'gift', 'reply', 'invite'] as const;
export type MatchNoticeKind = (typeof MATCH_NOTICE_KINDS)[number];

export interface IMatchNotice {
  user: mongoose.Types.ObjectId;
  kind: MatchNoticeKind;
  /** What it is about. News about the same thing replaces the last, so there is one line each. */
  about: string;
  title: string;
  body: string;
  /** Who caused it, so a block can clear it. Never sent to anyone. */
  from: mongoose.Types.ObjectId | null;
  at: Date;
}

const KEEP_SECONDS = 30 * 24 * 60 * 60;

const noticeSchema = new Schema<IMatchNotice>({
  user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  kind: { type: String, enum: MATCH_NOTICE_KINDS, required: true },
  about: { type: String, required: true },
  title: { type: String, required: true },
  body: { type: String, default: '' },
  from: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  at: { type: Date, required: true },
});
noticeSchema.index({ user: 1, kind: 1, about: 1 }, { unique: true });
noticeSchema.index({ user: 1, at: -1 });
noticeSchema.index({ at: 1 }, { expireAfterSeconds: KEEP_SECONDS });

export const MatchNotice: Model<IMatchNotice> =
  mongoose.models.MatchNotice ?? mongoose.model<IMatchNotice>('MatchNotice', noticeSchema);
