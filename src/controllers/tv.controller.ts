import type { Request, Response } from 'express';
import mongoose from 'mongoose';
import {
  TV_UTC_OFFSET_MIN,
  TvEpisode,
  TvShow,
  TvSlot,
  TvTemplate,
  type ITvEpisode,
  type ITvShow,
  type ITvTemplate,
} from '../models/Tv';
import { audit } from '../services/audit';
import {
  copyFromUrl,
  createTusUpload,
  deleteVideo,
  getVideo,
  readWebhookVideo,
  streamConfigured,
  verifyWebhook,
} from '../services/stream';
import { applyStreamState, fillSchedule, guide, overlaps, whatsOn } from '../services/tv';
import { ApiError } from '../utils/ApiError';
import { uniqueSlug } from '../utils/slug';
import type {
  CreateEpisodeInput,
  GuideQuery,
  ShowInput,
  SlotInput,
  TemplateInput,
} from '../validators/tv.validators';

/* ------------------------------------------------------------- public -- */

/** What is on now. Never cached: it is a function of the clock. */
export async function getNow(_req: Request, res: Response): Promise<void> {
  res.set('Cache-Control', 'no-store');
  res.json({ success: true, data: await whatsOn() });
}

export async function getGuide(req: Request, res: Response): Promise<void> {
  const { from, to } = req.query as unknown as GuideQuery;
  res.json({ success: true, data: await guide(from, to) });
}

/* --------------------------------------------------------- serialisers -- */

function toShow(show: ITvShow) {
  return {
    id: show._id.toString(),
    title: show.title,
    slug: show.slug,
    description: show.description,
    host: show.host,
    artworkUrl: show.artworkUrl,
    active: show.active,
  };
}

function toAdminEpisode(episode: ITvEpisode) {
  return {
    id: episode._id.toString(),
    show: episode.show?.toString() ?? null,
    title: episode.title,
    description: episode.description,
    source: episode.source,
    status: episode.status,
    error: episode.error,
    filler: episode.filler,
    durationSec: episode.durationSec,
    playbackUrl: episode.playbackUrl,
    thumbnailUrl: episode.thumbnailUrl,
    createdAt: episode.createdAt,
  };
}

const pad = (n: number) => String(n).padStart(2, '0');

function toTemplate(template: ITvTemplate) {
  return {
    id: template._id.toString(),
    show: template.show.toString(),
    weekdays: template.weekdays,
    time: `${pad(Math.floor(template.startMinute / 60))}:${pad(template.startMinute % 60)}`,
    durationMin: template.durationMin,
    active: template.active,
  };
}

const idOf = (req: Request): mongoose.Types.ObjectId => {
  if (!mongoose.isValidObjectId(req.params.id)) throw ApiError.notFound();
  return new mongoose.Types.ObjectId(req.params.id);
};

/* ----------------------------------------------------------- overview -- */

/** Everything the staff TV page needs in one read. */
export async function adminOverview(_req: Request, res: Response): Promise<void> {
  const [shows, episodes, templates] = await Promise.all([
    TvShow.find().sort({ title: 1 }),
    TvEpisode.find().sort({ createdAt: -1 }).limit(300),
    TvTemplate.find().sort({ startMinute: 1 }),
  ]);
  res.json({
    success: true,
    data: {
      streamConfigured: streamConfigured(),
      utcOffsetMin: TV_UTC_OFFSET_MIN,
      shows: shows.map(toShow),
      episodes: episodes.map(toAdminEpisode),
      templates: templates.map(toTemplate),
    },
  });
}

/* -------------------------------------------------------------- shows -- */

export async function createShow(req: Request, res: Response): Promise<void> {
  const input = req.body as ShowInput;
  const slug = await uniqueSlug(input.title, async (s) =>
    Boolean(await TvShow.exists({ slug: s })),
  );
  const show = await TvShow.create({ ...input, slug });
  await audit(req, {
    action: 'tv.show.saved',
    targetType: 'tv',
    targetId: show._id.toString(),
    targetLabel: show.title,
    summary: `Created the show ${show.title}`,
  });
  res.status(201).json({ success: true, data: toShow(show) });
}

export async function updateShow(req: Request, res: Response): Promise<void> {
  const show = await TvShow.findById(idOf(req));
  if (!show) throw ApiError.notFound('No such show');
  show.set(req.body as Partial<ShowInput>);
  await show.save();
  await audit(req, {
    action: 'tv.show.saved',
    targetType: 'tv',
    targetId: show._id.toString(),
    targetLabel: show.title,
    summary: `Updated the show ${show.title}`,
  });
  res.json({ success: true, data: toShow(show) });
}

/**
 * Deleting a show takes its grid and its future airings with it. A show that
 * still has episodes is refused: those are videos somebody uploaded, and
 * removing them should be a decision of its own, one episode at a time.
 */
export async function deleteShow(req: Request, res: Response): Promise<void> {
  const show = await TvShow.findById(idOf(req));
  if (!show) throw ApiError.notFound('No such show');
  if (await TvEpisode.exists({ show: show._id })) {
    throw ApiError.conflict('Delete or move this show’s episodes first');
  }
  const templates = await TvTemplate.find({ show: show._id }).select('_id');
  await TvSlot.deleteMany({ show: show._id, startsAt: { $gt: new Date() } });
  await TvTemplate.deleteMany({ _id: { $in: templates.map((t) => t._id) } });
  await show.deleteOne();
  await audit(req, {
    action: 'tv.show.deleted',
    targetType: 'tv',
    targetId: show._id.toString(),
    targetLabel: show.title,
    summary: `Deleted the show ${show.title}`,
  });
  res.json({ success: true, data: { id: show._id.toString() } });
}

/* ----------------------------------------------------------- episodes -- */

async function assertShow(id: string | null): Promise<void> {
  if (id && !(await TvShow.exists({ _id: id }))) throw ApiError.badRequest('No such show');
}

/**
 * Adds an episode.
 *
 * For an upload, this answers with a one-time tus URL and the browser sends
 * the file straight to Cloudflare; the episode reads `uploading` until Stream
 * says otherwise (by webhook, or the polling job).
 */
export async function createEpisode(req: Request, res: Response): Promise<void> {
  const input = req.body as CreateEpisodeInput;
  await assertShow(input.show);
  const base = {
    show: input.show,
    title: input.title,
    description: input.description,
    filler: input.filler,
    addedBy: req.user?._id ?? null,
  };

  let episode: ITvEpisode;
  let uploadUrl: string | null = null;

  if (input.method === 'upload') {
    const upload = await createTusUpload({
      lengthBytes: input.sizeBytes,
      name: input.title,
      maxDurationSeconds: 6 * 60 * 60,
    });
    uploadUrl = upload.uploadUrl;
    episode = await TvEpisode.create({
      ...base,
      source: 'stream',
      streamUid: upload.uid,
      status: 'uploading',
    });
  } else if (input.method === 'copy') {
    const { uid } = await copyFromUrl(input.url, input.title);
    episode = await TvEpisode.create({
      ...base,
      source: 'stream',
      streamUid: uid,
      status: 'processing',
    });
  } else {
    episode = await TvEpisode.create({
      ...base,
      source: 'url',
      playbackUrl: input.url,
      thumbnailUrl: input.thumbnailUrl,
      durationSec: input.durationSec,
      status: 'ready',
    });
  }

  await audit(req, {
    action: 'tv.episode.added',
    targetType: 'tv',
    targetId: episode._id.toString(),
    targetLabel: episode.title,
    summary: `Added the episode ${episode.title} (${input.method})`,
  });
  res.status(201).json({ success: true, data: { episode: toAdminEpisode(episode), uploadUrl } });
}

export async function updateEpisode(req: Request, res: Response): Promise<void> {
  const episode = await TvEpisode.findById(idOf(req));
  if (!episode) throw ApiError.notFound('No such episode');
  const changes = req.body as { show?: string | null };
  if (changes.show !== undefined) await assertShow(changes.show);
  episode.set(changes);
  await episode.save();
  res.json({ success: true, data: toAdminEpisode(episode) });
}

/** Asks Stream now, rather than waiting for the job. */
export async function refreshEpisode(req: Request, res: Response): Promise<void> {
  const episode = await TvEpisode.findById(idOf(req));
  if (!episode) throw ApiError.notFound('No such episode');
  if (episode.source === 'stream') {
    await applyStreamState(episode.streamUid, await getVideo(episode.streamUid));
  }
  const fresh = await TvEpisode.findById(episode._id);
  res.json({ success: true, data: toAdminEpisode(fresh ?? episode) });
}

/**
 * Deletes an episode and its video on Stream.
 *
 * Future airings lose it: a grid slot goes back to "pick an episode" and a
 * hand-placed one is removed, since it existed only to show this video.
 */
export async function deleteEpisode(req: Request, res: Response): Promise<void> {
  const episode = await TvEpisode.findById(idOf(req));
  if (!episode) throw ApiError.notFound('No such episode');
  const now = new Date();
  if (
    await TvSlot.exists({ episode: episode._id, startsAt: { $lte: now }, endsAt: { $gt: now } })
  ) {
    throw ApiError.conflict('That episode is on air right now');
  }
  if (episode.source === 'stream' && episode.streamUid && streamConfigured()) {
    await deleteVideo(episode.streamUid);
  }
  await TvSlot.deleteMany({ episode: episode._id, template: null, startsAt: { $gt: now } });
  await TvSlot.updateMany(
    { episode: episode._id, template: { $ne: null }, startsAt: { $gt: now } },
    { episode: null },
  );
  await episode.deleteOne();
  await audit(req, {
    action: 'tv.episode.deleted',
    targetType: 'tv',
    targetId: episode._id.toString(),
    targetLabel: episode.title,
    summary: `Deleted the episode ${episode.title}`,
  });
  res.json({ success: true, data: { id: episode._id.toString() } });
}

/* ---------------------------------------------------------- templates -- */

const minuteOf = (time: string): number => {
  const [h, m] = time.split(':').map(Number);
  return h * 60 + m;
};

/** A grid change rebuilds that template's future, not-yet-started airings. */
async function rebuild(templateId: mongoose.Types.ObjectId): Promise<void> {
  await TvSlot.deleteMany({ template: templateId, startsAt: { $gt: new Date() } });
  await fillSchedule();
}

async function auditSchedule(req: Request, summary: string, id: string): Promise<void> {
  await audit(req, {
    action: 'tv.schedule.changed',
    targetType: 'tv',
    targetId: id,
    targetLabel: 'Deck TV schedule',
    summary,
  });
}

export async function createTemplate(req: Request, res: Response): Promise<void> {
  const input = req.body as TemplateInput;
  await assertShow(input.show);
  const template = await TvTemplate.create({
    show: input.show,
    weekdays: input.weekdays,
    startMinute: minuteOf(input.time),
    durationMin: input.durationMin,
    active: input.active,
  });
  await rebuild(template._id);
  await auditSchedule(req, `Added a regular slot at ${input.time}`, template._id.toString());
  res.status(201).json({ success: true, data: toTemplate(template) });
}

export async function updateTemplate(req: Request, res: Response): Promise<void> {
  const template = await TvTemplate.findById(idOf(req));
  if (!template) throw ApiError.notFound('No such slot');
  const input = req.body as TemplateInput;
  await assertShow(input.show);
  template.set({
    show: input.show,
    weekdays: input.weekdays,
    startMinute: minuteOf(input.time),
    durationMin: input.durationMin,
    active: input.active,
  });
  await template.save();
  await rebuild(template._id);
  await auditSchedule(req, `Changed a regular slot to ${input.time}`, template._id.toString());
  res.json({ success: true, data: toTemplate(template) });
}

export async function deleteTemplate(req: Request, res: Response): Promise<void> {
  const template = await TvTemplate.findById(idOf(req));
  if (!template) throw ApiError.notFound('No such slot');
  await TvSlot.deleteMany({ template: template._id, startsAt: { $gt: new Date() } });
  await template.deleteOne();
  await auditSchedule(req, 'Removed a regular slot', template._id.toString());
  res.json({ success: true, data: { id: template._id.toString() } });
}

/* -------------------------------------------------------------- slots -- */

/** The concrete schedule, for the staff page: who made each slot is shown. */
export async function listSlots(req: Request, res: Response): Promise<void> {
  const { from, days } = req.query as unknown as { from?: Date; days: number };
  const start = from ?? new Date(Date.now() - 60 * 60 * 1000);
  const end = new Date(start.getTime() + days * 24 * 60 * 60 * 1000);
  const slots = await TvSlot.find({ startsAt: { $lt: end }, endsAt: { $gt: start } }).sort({
    startsAt: 1,
  });
  res.json({
    success: true,
    data: slots.map((slot) => ({
      id: slot._id.toString(),
      startsAt: slot.startsAt,
      endsAt: slot.endsAt,
      show: slot.show?.toString() ?? null,
      episode: slot.episode?.toString() ?? null,
      fromGrid: Boolean(slot.template),
    })),
  });
}

/** Books one episode at one time, outside the regular grid. */
export async function createSlot(req: Request, res: Response): Promise<void> {
  const input = req.body as SlotInput;
  const episode = await TvEpisode.findById(input.episode);
  if (!episode) throw ApiError.badRequest('No such episode');
  if (episode.filler) throw ApiError.badRequest('Filler plays on its own, between programmes');
  if (!input.endsAt && !episode.durationSec) {
    throw ApiError.badRequest('This episode’s length is not known yet — give the slot an end time');
  }
  const endsAt = input.endsAt ?? new Date(input.startsAt.getTime() + episode.durationSec * 1000);
  if (endsAt <= new Date()) throw ApiError.badRequest('That time has already passed');
  if (await overlaps(input.startsAt, endsAt)) {
    throw ApiError.conflict('Something is already on at that time — remove it first');
  }
  const slot = await TvSlot.create({
    startsAt: input.startsAt,
    endsAt,
    show: episode.show,
    episode: episode._id,
  });
  await auditSchedule(
    req,
    `Booked ${episode.title} at ${input.startsAt.toISOString()}`,
    slot._id.toString(),
  );
  res.status(201).json({ success: true, data: { id: slot._id.toString() } });
}

/**
 * Removes an airing. One already finished is history and stays; one on air
 * now can be pulled, which is what a channel needs when something goes wrong.
 */
export async function deleteSlot(req: Request, res: Response): Promise<void> {
  const slot = await TvSlot.findById(idOf(req));
  if (!slot) throw ApiError.notFound('No such slot');
  if (slot.endsAt <= new Date()) throw ApiError.conflict('That airing has already finished');
  await slot.deleteOne();
  await auditSchedule(
    req,
    `Removed the airing at ${slot.startsAt.toISOString()}`,
    slot._id.toString(),
  );
  res.json({ success: true, data: { id: slot._id.toString() } });
}

export async function runFill(_req: Request, res: Response): Promise<void> {
  res.json({ success: true, data: await fillSchedule() });
}

/* ------------------------------------------------------------ webhook -- */

/**
 * Cloudflare Stream's webhook: a video finished encoding, or failed.
 *
 * Mounted with a raw body parser, because the signature covers the exact
 * bytes. Unsigned or stale requests are refused; an unknown video is
 * acknowledged and ignored, so Cloudflare does not keep retrying it.
 */
export async function streamWebhook(req: Request, res: Response): Promise<void> {
  const raw = req.body as Buffer;
  if (!Buffer.isBuffer(raw) || !verifyWebhook(raw, req.get('Webhook-Signature'))) {
    throw ApiError.unauthorized('Bad signature');
  }
  let body: unknown;
  try {
    body = JSON.parse(raw.toString('utf8'));
  } catch {
    throw ApiError.badRequest('Not JSON');
  }
  const video = readWebhookVideo(body);
  if (video) await applyStreamState(video.uid, video);
  res.json({ success: true });
}
