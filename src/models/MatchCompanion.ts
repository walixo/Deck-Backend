import mongoose, { Schema, type Model } from 'mongoose';

/**
 * What an AI companion keeps between calls, and what each call cost.
 *
 * The words of a call are never stored. When it ends they are boiled down to a
 * few lines of notes, which the person can read and delete, and then dropped.
 */

export interface IMatchCompanionMemory {
  user: mongoose.Types.ObjectId;
  character: string;
  /** A few short lines, in plain words. Given back to the character next call. */
  notes: string;
  calls: number;
  lastAt: Date;
}

const memorySchema = new Schema<IMatchCompanionMemory>({
  user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  character: { type: String, required: true },
  notes: { type: String, default: '', maxlength: 2000 },
  calls: { type: Number, default: 0 },
  lastAt: { type: Date, required: true },
});
memorySchema.index({ user: 1, character: 1 }, { unique: true });

export const MatchCompanionMemory: Model<IMatchCompanionMemory> =
  mongoose.models.MatchCompanionMemory ??
  mongoose.model<IMatchCompanionMemory>('MatchCompanionMemory', memorySchema);

/** One call to a companion: how long, what they paid, and what it cost Deck. */
export interface IMatchCompanionCall {
  callId: string;
  user: mongoose.Types.ObjectId;
  character: string;
  startedAt: Date;
  seconds: number;
  spentMinor: number;
  /** What the voice model charged, US dollars, worked out from its token counts. */
  costUsd: number;
  tokens: { audioIn: number; textIn: number; cached: number; audioOut: number; textOut: number };
  endReason: string;
}

const count = { type: Number, default: 0 };
const callSchema = new Schema<IMatchCompanionCall>({
  callId: { type: String, required: true, unique: true },
  user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  character: { type: String, required: true },
  startedAt: { type: Date, required: true },
  seconds: count,
  spentMinor: count,
  costUsd: count,
  tokens: { audioIn: count, textIn: count, cached: count, audioOut: count, textOut: count },
  endReason: { type: String, default: '' },
});
callSchema.index({ user: 1, startedAt: -1 });

export const MatchCompanionCall: Model<IMatchCompanionCall> =
  mongoose.models.MatchCompanionCall ??
  mongoose.model<IMatchCompanionCall>('MatchCompanionCall', callSchema);
