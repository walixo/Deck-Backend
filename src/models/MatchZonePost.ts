import mongoose, { Schema, type Document, type Model } from 'mongoose';

/**
 * Something said in a zone: a post, or a reply to one (`parent` set). The
 * author is kept so blocks, reports and deleting work, but no one on Match is
 * ever sent it — they see the author's made-up name for that zone.
 */
export const ZONE_POST_MAX = 280;

export interface IMatchZonePost extends Document {
  _id: mongoose.Types.ObjectId;
  zone: string;
  user: mongoose.Types.ObjectId;
  parent: mongoose.Types.ObjectId | null;
  text: string;
  /** Visible replies, kept on the post so a feed needn't count them. */
  replies: number;
  /** Who tapped "I relate". */
  related: mongoose.Types.ObjectId[];
  /** Out of sight after several reports, until staff decide. */
  hiddenAt: Date | null;
  createdAt: Date;
}

const postSchema = new Schema<IMatchZonePost>(
  {
    zone: { type: String, required: true },
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    parent: { type: Schema.Types.ObjectId, ref: 'MatchZonePost', default: null },
    text: { type: String, required: true, trim: true, maxlength: ZONE_POST_MAX },
    replies: { type: Number, default: 0, min: 0 },
    related: { type: [Schema.Types.ObjectId], default: [] },
    hiddenAt: { type: Date, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);
/* A zone's feed, newest first; and a post's replies, oldest first. */
postSchema.index({ zone: 1, parent: 1, _id: -1 });
postSchema.index({ parent: 1, _id: 1 });

export const MatchZonePost: Model<IMatchZonePost> =
  mongoose.models.MatchZonePost ?? mongoose.model<IMatchZonePost>('MatchZonePost', postSchema);
