import type mongoose from 'mongoose';
import {
  TV_UTC_OFFSET_MIN,
  TvEpisode,
  TvSlot,
  TvTemplate,
  type ITvEpisode,
  type ITvShow,
  type ITvSlot,
} from '../models/Tv';
import { getVideo, streamConfigured } from './stream';

/*
 * What Deck TV is playing, and the jobs that keep the schedule filled.
 *
 * The one idea everything here rests on: playback is a function of the clock.
 * Given a moment, the schedule names one video and how far into it we are.
 * Every viewer's player asks, seeks to that point and plays — so a viewer who
 * tunes in at 8:17 joins the 8pm show seventeen minutes in, exactly where
 * everyone else is. No stream is running anywhere when nobody is watching.
 */

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** How far ahead the weekly grid is turned into slots. */
export const SCHEDULE_DAYS = 14;
/** Grid slots get their episode this far ahead, so late uploads still make it. */
const PICK_AHEAD_MS = DAY;

/** Filler loops on a fixed origin, so its position is the same for everyone. */
const FILLER_EPOCH = Date.UTC(2026, 0, 1);

/* ------------------------------------------------------------ Lagos time -- */

/** UTC midnight-equivalent of the Lagos day containing `at`. */
export function lagosDayStart(at: Date): Date {
  const shifted = at.getTime() + TV_UTC_OFFSET_MIN * MINUTE;
  return new Date(Math.floor(shifted / DAY) * DAY - TV_UTC_OFFSET_MIN * MINUTE);
}

/** 0 = Sunday, in Lagos. */
export function lagosWeekday(at: Date): number {
  return new Date(at.getTime() + TV_UTC_OFFSET_MIN * MINUTE).getUTCDay();
}

/* ------------------------------------------------------------- airing -- */

export interface TvAiring {
  kind: 'programme' | 'filler';
  episode: PublicEpisode;
  /** When this video started (or would have started) playing. */
  startedAt: Date;
  /** When the player should ask again: the video ends or a programme starts. */
  until: Date;
}

export interface PublicEpisode {
  id: string;
  title: string;
  description: string;
  show: { id: string; title: string; slug: string } | null;
  playbackUrl: string;
  thumbnailUrl: string;
  durationSec: number;
}

export function toPublicEpisode(episode: ITvEpisode, show?: ITvShow | null): PublicEpisode {
  return {
    id: episode._id.toString(),
    title: episode.title,
    description: episode.description,
    show: show ? { id: show._id.toString(), title: show.title, slug: show.slug } : null,
    playbackUrl: episode.playbackUrl,
    thumbnailUrl: episode.thumbnailUrl,
    durationSec: episode.durationSec,
  };
}

export interface PublicSlot {
  id: string;
  startsAt: Date;
  endsAt: Date;
  show: { id: string; title: string; slug: string; host: string; artworkUrl: string } | null;
  episode: { id: string; title: string; thumbnailUrl: string } | null;
}

type PopulatedSlot = Omit<ITvSlot, 'show' | 'episode'> & {
  show: ITvShow | null;
  episode: ITvEpisode | null;
};

export function toPublicSlot(slot: PopulatedSlot): PublicSlot {
  return {
    id: slot._id.toString(),
    startsAt: slot.startsAt,
    endsAt: slot.endsAt,
    show: slot.show
      ? {
          id: slot.show._id.toString(),
          title: slot.show.title,
          slug: slot.show.slug,
          host: slot.show.host,
          artworkUrl: slot.show.artworkUrl,
        }
      : null,
    /* An episode that is not ready yet is not announced. */
    episode:
      slot.episode && slot.episode.status === 'ready'
        ? {
            id: slot.episode._id.toString(),
            title: slot.episode.title,
            thumbnailUrl: slot.episode.thumbnailUrl,
          }
        : null,
  };
}

const playable = (episode: ITvEpisode | null | undefined): episode is ITvEpisode =>
  Boolean(episode && episode.status === 'ready' && episode.playbackUrl && episode.durationSec > 0);

/**
 * Filler at moment `at`, cut off at `limit`.
 *
 * The filler pool plays as one endless loop whose position comes from the
 * clock, so two people watching the gap see the same clip at the same second.
 */
async function fillerAt(at: Date, limit: Date | null): Promise<TvAiring | null> {
  const pool = (
    await TvEpisode.find({ filler: true, status: 'ready' }).sort({ createdAt: 1 })
  ).filter(playable);
  if (!pool.length) return null;

  const total = pool.reduce((sum, episode) => sum + episode.durationSec * 1000, 0);
  let position = (at.getTime() - FILLER_EPOCH) % total;
  for (const episode of pool) {
    const length = episode.durationSec * 1000;
    if (position < length) {
      const startedAt = new Date(at.getTime() - position);
      const ends = startedAt.getTime() + length;
      const until = new Date(limit ? Math.min(ends, limit.getTime()) : ends);
      return { kind: 'filler', episode: toPublicEpisode(episode, null), startedAt, until };
    }
    position -= length;
  }
  return null;
}

export interface TvNow {
  serverNow: Date;
  /** Null when there is nothing at all to play. */
  airing: TvAiring | null;
  /** The programme slot we are inside, if any — even while filler plays. */
  slot: PublicSlot | null;
  next: PublicSlot | null;
  /** When to ask again if nothing is airing. */
  until: Date;
}

/** What is on at `at`. */
export async function whatsOn(at: Date = new Date()): Promise<TvNow> {
  const [current, next] = await Promise.all([
    TvSlot.findOne({ startsAt: { $lte: at }, endsAt: { $gt: at } })
      .sort({ startsAt: -1 })
      .populate<{ show: ITvShow | null }>('show')
      .populate<{ episode: ITvEpisode | null }>('episode'),
    TvSlot.findOne({ startsAt: { $gt: at } })
      .sort({ startsAt: 1 })
      .populate<{ show: ITvShow | null }>('show')
      .populate<{ episode: ITvEpisode | null }>('episode'),
  ]);

  const slot = current ? toPublicSlot(current as unknown as PopulatedSlot) : null;
  const nextSlot = next ? toPublicSlot(next as unknown as PopulatedSlot) : null;
  /* Filler and idle checks run up to the next programme boundary. */
  const boundary = current ? current.endsAt : next ? next.startsAt : null;

  let airing: TvAiring | null = null;
  if (current && playable(current.episode)) {
    const ends = current.startsAt.getTime() + current.episode.durationSec * 1000;
    if (at.getTime() < ends) {
      airing = {
        kind: 'programme',
        episode: toPublicEpisode(current.episode, current.show),
        startedAt: current.startsAt,
        until: new Date(Math.min(ends, current.endsAt.getTime())),
      };
    }
  }
  airing ??= await fillerAt(at, boundary);

  return {
    serverNow: at,
    airing,
    slot,
    next: nextSlot,
    until: airing?.until ?? boundary ?? new Date(at.getTime() + MINUTE),
  };
}

/** Slots overlapping [from, to), for the guide. */
export async function guide(from: Date, to: Date): Promise<PublicSlot[]> {
  const slots = await TvSlot.find({ startsAt: { $lt: to }, endsAt: { $gt: from } })
    .sort({ startsAt: 1 })
    .populate<{ show: ITvShow | null }>('show')
    .populate<{ episode: ITvEpisode | null }>('episode');
  return slots.map((slot) => toPublicSlot(slot as unknown as PopulatedSlot));
}

/** True when [startsAt, endsAt) overlaps an existing slot (other than `except`). */
export async function overlaps(
  startsAt: Date,
  endsAt: Date,
  except?: mongoose.Types.ObjectId,
): Promise<boolean> {
  const clash = await TvSlot.exists({
    startsAt: { $lt: endsAt },
    endsAt: { $gt: startsAt },
    ...(except ? { _id: { $ne: except } } : {}),
  });
  return Boolean(clash);
}

/* --------------------------------------------------------------- jobs -- */

/**
 * The show's next episode to air: the ready one aired least, oldest first.
 *
 * New episodes therefore air before reruns, and once everything has aired the
 * show cycles through its back catalogue evenly rather than repeating one.
 */
async function pickEpisode(show: mongoose.Types.ObjectId): Promise<ITvEpisode | null> {
  const episodes = (
    await TvEpisode.find({ show, filler: false, status: 'ready' }).sort({ createdAt: 1 })
  ).filter(playable);
  if (!episodes.length) return null;

  const counts = await TvSlot.aggregate<{ _id: mongoose.Types.ObjectId; n: number }>([
    { $match: { episode: { $in: episodes.map((e) => e._id) } } },
    { $group: { _id: '$episode', n: { $sum: 1 } } },
  ]);
  const aired = new Map(counts.map((c) => [c._id.toString(), c.n]));
  return episodes.reduce((best, episode) =>
    (aired.get(episode._id.toString()) ?? 0) < (aired.get(best._id.toString()) ?? 0)
      ? episode
      : best,
  );
}

/**
 * Turns the weekly grid into slots for the next `SCHEDULE_DAYS`, then gives
 * every grid slot starting within a day its episode.
 *
 * Idempotent: a template's slot at a given start is unique, and a slot that
 * would overlap something staff placed by hand is skipped — a manual booking
 * always wins over the regular grid.
 */
export async function fillSchedule(now: Date = new Date()): Promise<{
  created: number;
  assigned: number;
}> {
  const templates = await TvTemplate.find({ active: true }).populate<{ show: ITvShow | null }>(
    'show',
  );
  const today = lagosDayStart(now);
  let created = 0;

  for (const template of templates) {
    if (!template.show?.active) continue;
    for (let day = 0; day < SCHEDULE_DAYS; day += 1) {
      const dayStart = new Date(today.getTime() + day * DAY);
      if (!template.weekdays.includes(lagosWeekday(dayStart))) continue;
      const startsAt = new Date(dayStart.getTime() + template.startMinute * MINUTE);
      const endsAt = new Date(startsAt.getTime() + template.durationMin * MINUTE);
      if (endsAt <= now) continue;
      if (await TvSlot.exists({ template: template._id, startsAt })) continue;
      if (await overlaps(startsAt, endsAt)) continue;
      try {
        await TvSlot.create({
          startsAt,
          endsAt,
          show: template.show._id,
          template: template._id,
        });
        created += 1;
      } catch (error) {
        /* Two runs racing on the same slot: the unique index settles it. */
        if ((error as { code?: number }).code !== 11000) throw error;
      }
    }
  }

  const due = await TvSlot.find({
    episode: null,
    show: { $ne: null },
    endsAt: { $gt: now },
    startsAt: { $lte: new Date(now.getTime() + PICK_AHEAD_MS) },
  }).sort({ startsAt: 1 });
  let assigned = 0;
  for (const slot of due) {
    const episode = await pickEpisode(slot.show as mongoose.Types.ObjectId);
    if (!episode) continue;
    slot.episode = episode._id;
    await slot.save();
    assigned += 1;
  }

  return { created, assigned };
}

/** Applies Stream's view of a video to the episodes using it. */
export async function applyStreamState(
  uid: string,
  video: Awaited<ReturnType<typeof getVideo>>,
): Promise<number> {
  const result = await TvEpisode.updateMany(
    { source: 'stream', streamUid: uid },
    {
      status: video.state,
      error: video.error,
      ...(video.durationSec ? { durationSec: Math.round(video.durationSec) } : {}),
      ...(video.hlsUrl ? { playbackUrl: video.hlsUrl } : {}),
      ...(video.thumbnailUrl ? { thumbnailUrl: video.thumbnailUrl } : {}),
    },
  );
  return result.modifiedCount;
}

/**
 * Asks Stream about every episode still uploading or encoding.
 *
 * The webhook normally gets there first; this is what makes the webhook
 * optional — a local checkout, or a deploy where it was never registered,
 * still sees episodes go ready within a couple of minutes.
 */
export async function refreshProcessing(): Promise<{ updated: number }> {
  if (!streamConfigured()) return { updated: 0 };
  const pending = await TvEpisode.find({
    source: 'stream',
    status: { $in: ['uploading', 'processing'] },
  }).limit(25);
  let updated = 0;
  for (const episode of pending) {
    try {
      updated += await applyStreamState(episode.streamUid, await getVideo(episode.streamUid));
    } catch (error) {
      // eslint-disable-next-line no-console
      console.error(`[tv] could not read Stream video ${episode.streamUid}:`, error);
    }
  }
  return { updated };
}

/** Both jobs, for the scheduler. */
export async function tvJobs(): Promise<{ created: number; assigned: number; updated: number }> {
  const { updated } = await refreshProcessing();
  return { ...(await fillSchedule()), updated };
}
