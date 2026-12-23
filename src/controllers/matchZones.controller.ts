import type { Request, Response } from 'express';
import mongoose from 'mongoose';
import { env } from '../config/env';
import { MatchReport } from '../models/MatchCall';
import { MatchProfile, type IMatchProfile } from '../models/MatchProfile';
import { MatchZonePost, type IMatchZonePost } from '../models/MatchZonePost';
import * as hub from '../services/matchHub';
import { remember } from '../services/matchNotices';
import { aliasIn, MATCH_ZONES, MAX_ZONES, zoneOf } from '../services/matchZones';
import { ApiError } from '../utils/ApiError';
import type {
  MatchReportInput,
  MatchZonePostInput,
  MatchZoneReadInput,
} from '../validators/match.validators';
import { ready } from './match.controller';
import { cancelDatesBetween } from './matchDates.controller';

/**
 * Zones: joining them, and what people say in them. Being matched through one
 * is the hub's work (`services/matchHub.ts`).
 *
 * Anyone with a Match profile can read a zone; only members post, reply or
 * relate. Nobody is ever sent an author's id, handle or anything from their
 * profile — only their made-up name for that zone.
 */

const PAGE = 30;
const REPLIES_MAX = 200;
/** This many different people reporting a post hides it until staff look. */
const REPORTS_TO_HIDE = 3;
/** Posts opened one at a time that a profile remembers, per zone. */
const READ_MAX = 200;

const memberOf = (profile: IMatchProfile, zone: string) =>
  (profile.zones ?? []).find((membership) => membership.zone === zone);

function zoneFrom(req: Request) {
  const zone = zoneOf(String(req.params.zone));
  if (!zone) throw ApiError.notFound('No such zone');
  return zone;
}

/** People whose posts this person shouldn't see: blocked either way, or paused. */
async function hiddenAuthors(me: IMatchProfile): Promise<mongoose.Types.ObjectId[]> {
  const others = await MatchProfile.find({
    $or: [{ blocked: me.user }, { bannedUntil: { $gt: new Date() } }],
  })
    .select('user')
    .lean();
  return [...me.blocked, ...others.map((other) => other.user)];
}

/** A post this person may see, or a 404 that gives nothing away. */
async function visiblePost(me: IMatchProfile, id: string): Promise<IMatchZonePost> {
  const post = mongoose.isValidObjectId(id)
    ? await MatchZonePost.findOne({
        _id: id,
        hiddenAt: null,
        user: { $nin: await hiddenAuthors(me) },
      })
    : null;
  if (!post) throw ApiError.notFound('That post is gone');
  return post;
}

function mustBelong(me: IMatchProfile, zone: string): void {
  if (!memberOf(me, zone)) {
    throw ApiError.forbidden(`Join ${zoneOf(zone)?.name ?? 'the zone'} first`);
  }
}

type PostFields = Pick<
  IMatchZonePost,
  '_id' | 'zone' | 'user' | 'text' | 'replies' | 'related' | 'createdAt'
>;

function toPost(post: PostFields, me: IMatchProfile) {
  const mine = post.user.equals(me.user);
  const membership = memberOf(me, post.zone);
  return {
    id: String(post._id),
    zone: post.zone,
    who: aliasIn(post.zone, String(post.user)),
    mine,
    text: post.text,
    replies: post.replies,
    related: post.related.length,
    iRelate: post.related.some((id) => id.equals(me.user)),
    unread: Boolean(
      !mine &&
      membership &&
      post.createdAt > membership.seenAt &&
      !membership.read.some((id) => id.equals(post._id)),
    ),
    at: post.createdAt,
  };
}

/* --------------------------------------------------------------- zones --- */

/**
 * Every zone, which ones the caller is in, and what is new in those. Someone
 * still signing up has no profile yet, and is choosing from this list.
 */
export async function listZones(req: Request, res: Response): Promise<void> {
  if (!(await MatchProfile.exists({ user: req.user!._id }))) {
    res.json({ success: true, data: await zonesFor(null) });
    return;
  }
  const me = await ready(req);
  res.json({ success: true, data: await zonesFor(me) });
}

async function zonesFor(me: IMatchProfile | null) {
  const hidden = me ? await hiddenAuthors(me) : [];
  const [sizes, unread] = await Promise.all([
    MatchProfile.aggregate<{ _id: string; n: number }>([
      { $match: { 'zones.zone': { $exists: true } } },
      { $unwind: '$zones' },
      { $group: { _id: '$zones.zone', n: { $sum: 1 } } },
    ]),
    Promise.all(
      (me?.zones ?? []).map(async (membership) => ({
        zone: membership.zone,
        n: await MatchZonePost.countDocuments({
          zone: membership.zone,
          parent: null,
          hiddenAt: null,
          createdAt: { $gt: membership.seenAt },
          _id: { $nin: membership.read },
          user: { $nin: [...hidden, me!.user] },
        }),
      })),
    ),
  ]);
  const size = new Map(sizes.map((row) => [row._id, row.n]));
  const news = new Map(unread.map((row) => [row.zone, row.n]));
  return {
    max: MAX_ZONES,
    zones: MATCH_ZONES.map((zone) => {
      const members = size.get(zone.slug) ?? 0;
      return {
        slug: zone.slug,
        name: zone.name,
        line: zone.line,
        /* Small numbers put people off; like the online count, they wait. */
        members: members >= env.matchCountsFrom ? members : null,
        joined: Boolean(me && memberOf(me, zone.slug)),
        unread: news.get(zone.slug) ?? 0,
      };
    }),
  };
}

export async function joinZone(req: Request, res: Response): Promise<void> {
  const zone = zoneFrom(req);
  const me = await ready(req);
  const now = new Date();
  /* One conditional write, so two quick taps can't join twice or pass the limit. */
  const joined = await MatchProfile.findOneAndUpdate(
    {
      _id: me._id,
      'zones.zone': { $ne: zone.slug },
      [`zones.${MAX_ZONES - 1}`]: { $exists: false },
    },
    { $push: { zones: { zone: zone.slug, joinedAt: now, seenAt: now, read: [] } } },
    { new: true },
  );
  if (!joined && !memberOf(me, zone.slug)) {
    const current = await MatchProfile.findById(me._id);
    if (!current || !memberOf(current, zone.slug)) {
      throw ApiError.conflict(`You can be in ${MAX_ZONES} zones. Leave one to join another.`);
    }
  }
  const profile = joined ?? me;
  hub.update(hub.presenceOf(profile));
  res.json({ success: true, data: await zonesFor(profile) });
}

export async function leaveZone(req: Request, res: Response): Promise<void> {
  const zone = zoneFrom(req);
  const me = await ready(req);
  const profile =
    (await MatchProfile.findOneAndUpdate(
      { _id: me._id },
      { $pull: { zones: { zone: zone.slug } } },
      { new: true },
    )) ?? me;
  hub.update(hub.presenceOf(profile));
  res.json({ success: true, data: await zonesFor(profile) });
}

/* --------------------------------------------------------------- posts --- */

/** Posts from one zone, or from every zone the caller is in; newest first. */
export async function zoneFeed(req: Request, res: Response): Promise<void> {
  const me = await ready(req);
  const asked = typeof req.query.zone === 'string' ? req.query.zone : '';
  if (asked && !zoneOf(asked)) throw ApiError.notFound('No such zone');
  const zones = asked ? [asked] : (me.zones ?? []).map((membership) => membership.zone);
  const before = typeof req.query.before === 'string' ? req.query.before : '';
  if (before && !mongoose.isValidObjectId(before)) throw ApiError.badRequest('Bad page');
  const posts = await MatchZonePost.find({
    zone: { $in: zones },
    parent: null,
    hiddenAt: null,
    user: { $nin: await hiddenAuthors(me) },
    ...(before ? { _id: { $lt: new mongoose.Types.ObjectId(before) } } : {}),
  })
    .sort({ _id: -1 })
    .limit(PAGE + 1)
    .lean();
  const page = posts.slice(0, PAGE);
  res.json({
    success: true,
    data: {
      posts: page.map((post) => toPost(post, me)),
      next: posts.length > PAGE ? String(page[page.length - 1]._id) : null,
    },
  });
}

export async function createPost(req: Request, res: Response): Promise<void> {
  const zone = zoneFrom(req);
  const me = await ready(req);
  mustBelong(me, zone.slug);
  const { text } = req.body as MatchZonePostInput;
  const post = await MatchZonePost.create({ zone: zone.slug, user: me.user, text });
  const who = aliasIn(zone.slug, String(me.user));
  hub.announceInZone(zone.slug, hub.presenceOf(me), () => ({
    kind: 'post',
    zone: zone.slug,
    postId: String(post._id),
    who,
  }));
  res.status(201).json({ success: true, data: toPost(post, me) });
}

/** What people said back, oldest first. */
export async function replies(req: Request, res: Response): Promise<void> {
  const me = await ready(req);
  const post = await visiblePost(me, String(req.params.postId));
  const found = await MatchZonePost.find({
    parent: post._id,
    hiddenAt: null,
    user: { $nin: await hiddenAuthors(me) },
  })
    .sort({ _id: 1 })
    .limit(REPLIES_MAX)
    .lean();
  res.json({
    success: true,
    data: found.map((reply) => toReply(reply, post, me)),
  });
}

const toReply = (reply: PostFields, post: IMatchZonePost, me: IMatchProfile) => ({
  id: String(reply._id),
  who: aliasIn(reply.zone, String(reply.user)),
  mine: reply.user.equals(me.user),
  /** Written by whoever wrote the post. */
  author: reply.user.equals(post.user),
  text: reply.text,
  at: reply.createdAt,
});

export async function createReply(req: Request, res: Response): Promise<void> {
  const me = await ready(req);
  const post = await visiblePost(me, String(req.params.postId));
  if (post.parent) throw ApiError.badRequest('Reply to the post itself');
  mustBelong(me, post.zone);
  const { text } = req.body as MatchZonePostInput;
  const reply = await MatchZonePost.create({
    zone: post.zone,
    user: me.user,
    parent: post._id,
    text,
  });
  await MatchZonePost.updateOne({ _id: post._id }, { $inc: { replies: 1 } });
  const who = aliasIn(post.zone, String(me.user));
  hub.announceInZone(post.zone, hub.presenceOf(me), (userId) => ({
    kind: 'reply',
    zone: post.zone,
    postId: String(post._id),
    who,
    /** On something this person wrote. */
    toYou: String(post.user) === userId,
  }));
  if (!post.user.equals(me.user)) {
    void remember(String(post.user), {
      kind: 'reply',
      about: String(post._id),
      title: `${who.name} replied to your post`,
      body: `In ${zoneOf(post.zone)?.name ?? 'your zone'}.`,
      from: String(me.user),
    });
  }
  res.status(201).json({ success: true, data: toReply(reply, post, me) });
}

async function setRelate(req: Request, res: Response, on: boolean): Promise<void> {
  const me = await ready(req);
  const post = await visiblePost(me, String(req.params.postId));
  mustBelong(me, post.zone);
  if (post.user.equals(me.user)) throw ApiError.badRequest('That one is yours');
  const next = await MatchZonePost.findByIdAndUpdate(
    post._id,
    on ? { $addToSet: { related: me.user } } : { $pull: { related: me.user } },
    { new: true },
  );
  res.json({ success: true, data: { related: next?.related.length ?? 0, iRelate: on } });
}
export const relate = (req: Request, res: Response) => setRelate(req, res, true);
export const unrelate = (req: Request, res: Response) => setRelate(req, res, false);

/** Opened one post: it stops counting as new. */
export async function readPost(req: Request, res: Response): Promise<void> {
  const me = await ready(req);
  const post = await visiblePost(me, String(req.params.postId));
  await MatchProfile.updateOne(
    { _id: me._id, zones: { $elemMatch: { zone: post.zone, read: { $ne: post._id } } } },
    { $push: { 'zones.$.read': { $each: [post._id], $slice: -READ_MAX } } },
  );
  res.json({ success: true, data: { read: true } });
}

/** Marks everything read, in one zone or in all of them. */
export async function markRead(req: Request, res: Response): Promise<void> {
  const { zone } = req.body as MatchZoneReadInput;
  const me = await ready(req);
  await MatchProfile.updateOne(
    { _id: me._id },
    { $set: { 'zones.$[mine].seenAt': new Date(), 'zones.$[mine].read': [] } },
    { arrayFilters: [zone ? { 'mine.zone': zone } : { 'mine.zone': { $exists: true } }] },
  );
  res.json({ success: true, data: { read: true } });
}

/** Deletes a post with its replies, or one reply. */
export async function deletePost(post: IMatchZonePost): Promise<void> {
  const { deletedCount } = await MatchZonePost.deleteOne({ _id: post._id });
  if (!deletedCount) return;
  if (!post.parent) await MatchZonePost.deleteMany({ parent: post._id });
  /* A hidden reply was already taken off the count. */
  else if (!post.hiddenAt) await countReply(post.parent, -1);
}

/** Brings back what reports had hidden, once staff find nothing wrong. */
export async function restorePosts(user: mongoose.Types.ObjectId): Promise<void> {
  const hidden = await MatchZonePost.find({ user, hiddenAt: { $ne: null } }).select('parent');
  for (const post of hidden) {
    const back = await MatchZonePost.updateOne(
      { _id: post._id, hiddenAt: { $ne: null } },
      { hiddenAt: null },
    );
    if (back.modifiedCount && post.parent) await countReply(post.parent, 1);
  }
}

const countReply = (parent: mongoose.Types.ObjectId, by: 1 | -1) =>
  MatchZonePost.updateOne(
    { _id: parent, ...(by < 0 ? { replies: { $gt: 0 } } : {}) },
    { $inc: { replies: by } },
  );

export async function deleteOwnPost(req: Request, res: Response): Promise<void> {
  const me = await ready(req);
  const id = String(req.params.postId);
  const post = mongoose.isValidObjectId(id)
    ? await MatchZonePost.findOne({ _id: id, user: me.user })
    : null;
  if (!post) throw ApiError.notFound('That post is gone');
  await deletePost(post);
  res.json({ success: true, data: { deleted: true } });
}

/**
 * Reports something said in a zone. As with a call, the author is blocked for
 * the reporter at once — in every zone and in matching — and staff see it with
 * the words that were reported. Several reports hide it until they decide.
 */
export async function reportPost(req: Request, res: Response): Promise<void> {
  const input = req.body as MatchReportInput;
  const me = await ready(req);
  const post = await visiblePost(me, String(req.params.postId));
  if (post.user.equals(me.user)) throw ApiError.badRequest('That one is yours');
  const callId = `zone:${String(post._id)}`;
  try {
    await MatchReport.create({
      callId,
      reporter: me.user,
      reported: post.user,
      reason: input.reason,
      /* The words themselves, so staff can still judge if it is deleted. */
      note: `${zoneOf(post.zone)?.name ?? post.zone}: ${post.text}`.slice(0, 500),
    });
  } catch (error) {
    if ((error as { code?: number }).code !== 11000) throw error;
  }
  const mine = await MatchProfile.findOneAndUpdate(
    { _id: me._id },
    { $addToSet: { blocked: post.user } },
    { new: true },
  );
  if (mine) hub.update(hub.presenceOf(mine));
  /* No date survives a report. */
  await cancelDatesBetween(String(me.user), String(post.user), String(me.user));

  const reporters = await MatchReport.distinct('reporter', {
    callId,
    status: { $ne: 'dismissed' },
  });
  if (reporters.length >= REPORTS_TO_HIDE) {
    const hid = await MatchZonePost.updateOne(
      { _id: post._id, hiddenAt: null },
      { hiddenAt: new Date() },
    );
    if (hid.modifiedCount && post.parent) await countReply(post.parent, -1);
  }
  res.json({ success: true, data: { reported: true, blocked: true } });
}
