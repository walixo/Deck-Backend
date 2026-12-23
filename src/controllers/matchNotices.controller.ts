import type { Request, Response } from 'express';
import { MatchNotice } from '../models/MatchNotice';
import { MatchProfile } from '../models/MatchProfile';
import type { MatchNoticesSeenInput } from '../validators/match.validators';
import { ready } from './match.controller';

const SHOWN = 30;

/** The latest news for the bell, and how much of it is new. */
export async function listNotices(req: Request, res: Response): Promise<void> {
  const me = await ready(req);
  const since = me.noticesSeenAt ?? new Date(0);
  const [notices, unread] = await Promise.all([
    MatchNotice.find({ user: me.user }).sort({ at: -1 }).limit(SHOWN).lean(),
    MatchNotice.countDocuments({ user: me.user, at: { $gt: since } }),
  ]);
  res.json({
    success: true,
    data: {
      unread,
      notices: notices.map(({ _id, kind, title, body, at }) => ({
        id: String(_id),
        kind,
        title,
        body,
        at,
        unread: at > since,
      })),
    },
  });
}

/** Opened the bell: everything up to the newest one shown has been seen, and nothing after it. */
export async function seeNotices(req: Request, res: Response): Promise<void> {
  const { until } = req.body as MatchNoticesSeenInput;
  const seen = new Date(Math.min(Date.parse(until), Date.now()));
  await MatchProfile.updateOne({ user: req.user!._id }, { $max: { noticesSeenAt: seen } });
  res.json({ success: true, data: { seen: true } });
}
