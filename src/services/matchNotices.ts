import { MatchNotice, type MatchNoticeKind } from '../models/MatchNotice';
import { MatchProfile } from '../models/MatchProfile';
import { notify } from './matchHub';

/** What the bell in the lobby lists: see `models/MatchNotice.ts`. */

interface Notice {
  kind: MatchNoticeKind;
  /** What it is about: a date, a caller, a post. The latest news about it is the one kept. */
  about: string;
  title: string;
  body: string;
  from?: string;
}

/**
 * Keeps one for someone, and tells their open tabs to look. Never throws: what
 * happened matters more than the note about it.
 */
export async function remember(userId: string, notice: Notice): Promise<void> {
  const { kind, about, title, body, from } = notice;
  try {
    if (from && (await MatchProfile.exists({ user: userId, blocked: from }))) return;
    await MatchNotice.updateOne(
      { user: userId, kind, about },
      { $set: { title, body, from: from ?? null, at: new Date() } },
      { upsert: true },
    );
    notify(userId, 'notice', {});
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error(`[match] could not keep a ${kind} notice: ${(error as Error).message}`);
  }
}

/** After a report or a block, neither keeps news of the other. */
export async function forgetBetween(a: string, b: string): Promise<void> {
  await MatchNotice.deleteMany({
    $or: [
      { user: a, from: b },
      { user: b, from: a },
    ],
  });
}
