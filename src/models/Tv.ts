import mongoose, { Schema, type Document, type Model } from 'mongoose';

/*
 * Deck TV — a channel with a schedule, built from recorded episodes.
 *
 * Nothing here streams. The schedule says what is on air at every moment, and
 * a viewer's player joins the episode at the right second, so everyone tuned
 * in is watching the same thing at the same time. The video itself is served
 * by Cloudflare Stream (or, for an episode added by URL, wherever that URL is).
 *
 * Four collections:
 *
 *   TvShow      a programme: "Launch Night", "Founders"
 *   TvEpisode   one video of a show, or a piece of filler
 *   TvTemplate  the regular weekly grid: this show, these weekdays, this time
 *   TvSlot      one concrete airing: from, to, which episode
 *
 * Templates are turned into slots for the next two weeks by a background job,
 * so the guide is a plain indexed read and staff can override any single
 * airing without touching the regular grid.
 */

/** Deck TV runs on Lagos time, like Match. Africa/Lagos is UTC+1 all year. */
export const TV_UTC_OFFSET_MIN = 60;

export interface ITvShow extends Document {
  _id: mongoose.Types.ObjectId;
  title: string;
  slug: string;
  description: string;
  host: string;
  artworkUrl: string;
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const showSchema = new Schema<ITvShow>(
  {
    title: { type: String, required: true, trim: true, maxlength: 80 },
    slug: { type: String, required: true, unique: true, lowercase: true, trim: true },
    description: { type: String, trim: true, maxlength: 600, default: '' },
    host: { type: String, trim: true, maxlength: 80, default: '' },
    artworkUrl: { type: String, trim: true, maxlength: 600, default: '' },
    active: { type: Boolean, default: true },
  },
  { timestamps: true },
);

export const TvShow: Model<ITvShow> =
  mongoose.models.TvShow ?? mongoose.model<ITvShow>('TvShow', showSchema);

export const TV_EPISODE_STATUSES = ['uploading', 'processing', 'ready', 'error'] as const;
export type TvEpisodeStatus = (typeof TV_EPISODE_STATUSES)[number];

/**
 * `stream` is a Cloudflare Stream video, identified by its uid; its playback
 * URL, length and thumbnail are filled in once Stream has encoded it.
 * `url` is a video hosted elsewhere — an .m3u8 or .mp4 — with the length
 * given by whoever added it. It exists so the channel can run before Stream is
 * set up, and for filler that already lives somewhere.
 */
export const TV_EPISODE_SOURCES = ['stream', 'url'] as const;
export type TvEpisodeSource = (typeof TV_EPISODE_SOURCES)[number];

export interface ITvEpisode extends Document {
  _id: mongoose.Types.ObjectId;
  /** Null for filler that belongs to no show. */
  show: mongoose.Types.ObjectId | null;
  title: string;
  description: string;
  source: TvEpisodeSource;
  streamUid: string;
  playbackUrl: string;
  thumbnailUrl: string;
  durationSec: number;
  status: TvEpisodeStatus;
  error: string;
  /** Plays in the gaps between programmes. */
  filler: boolean;
  addedBy: mongoose.Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

const episodeSchema = new Schema<ITvEpisode>(
  {
    show: { type: Schema.Types.ObjectId, ref: 'TvShow', default: null, index: true },
    title: { type: String, required: true, trim: true, maxlength: 120 },
    description: { type: String, trim: true, maxlength: 1000, default: '' },
    source: { type: String, enum: TV_EPISODE_SOURCES, required: true },
    streamUid: { type: String, trim: true, default: '', index: true },
    playbackUrl: { type: String, trim: true, maxlength: 1000, default: '' },
    thumbnailUrl: { type: String, trim: true, maxlength: 1000, default: '' },
    durationSec: { type: Number, min: 0, default: 0 },
    status: { type: String, enum: TV_EPISODE_STATUSES, required: true, index: true },
    error: { type: String, trim: true, maxlength: 400, default: '' },
    filler: { type: Boolean, default: false, index: true },
    addedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true },
);

export const TvEpisode: Model<ITvEpisode> =
  mongoose.models.TvEpisode ?? mongoose.model<ITvEpisode>('TvEpisode', episodeSchema);

/** A regular airing: `show` on these weekdays at this Lagos time, for this long. */
export interface ITvTemplate extends Document {
  _id: mongoose.Types.ObjectId;
  show: mongoose.Types.ObjectId;
  /** 0 = Sunday … 6 = Saturday, in Lagos. */
  weekdays: number[];
  /** Minutes after Lagos midnight. */
  startMinute: number;
  durationMin: number;
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}

const templateSchema = new Schema<ITvTemplate>(
  {
    show: { type: Schema.Types.ObjectId, ref: 'TvShow', required: true, index: true },
    weekdays: { type: [Number], required: true },
    startMinute: { type: Number, required: true, min: 0, max: 24 * 60 - 1 },
    durationMin: { type: Number, required: true, min: 5, max: 6 * 60 },
    active: { type: Boolean, default: true },
  },
  { timestamps: true },
);

export const TvTemplate: Model<ITvTemplate> =
  mongoose.models.TvTemplate ?? mongoose.model<ITvTemplate>('TvTemplate', templateSchema);

/**
 * One airing.
 *
 * `episode` may be null on a slot made from the weekly grid: the episode is
 * chosen a day ahead (see `services/tv.ts`), so one uploaded this afternoon
 * can still make tonight's show. Until then the guide shows the show alone.
 *
 * The slot is the programme's whole length on the grid. An episode shorter
 * than its slot is followed by filler until the slot ends; a longer one is cut
 * at the end of the slot, as on any channel — the next programme starts on time.
 */
export interface ITvSlot extends Document {
  _id: mongoose.Types.ObjectId;
  startsAt: Date;
  endsAt: Date;
  show: mongoose.Types.ObjectId | null;
  episode: mongoose.Types.ObjectId | null;
  template: mongoose.Types.ObjectId | null;
  createdAt: Date;
  updatedAt: Date;
}

const slotSchema = new Schema<ITvSlot>(
  {
    startsAt: { type: Date, required: true },
    endsAt: { type: Date, required: true },
    show: { type: Schema.Types.ObjectId, ref: 'TvShow', default: null },
    episode: { type: Schema.Types.ObjectId, ref: 'TvEpisode', default: null },
    template: { type: Schema.Types.ObjectId, ref: 'TvTemplate', default: null },
  },
  { timestamps: true },
);

/* What is on now, and the guide: both are range reads on time. */
slotSchema.index({ startsAt: 1, endsAt: 1 });
/* One airing per template per start, so materialising twice is harmless. */
slotSchema.index(
  { template: 1, startsAt: 1 },
  { unique: true, partialFilterExpression: { template: { $type: 'objectId' } } },
);

export const TvSlot: Model<ITvSlot> =
  mongoose.models.TvSlot ?? mongoose.model<ITvSlot>('TvSlot', slotSchema);
