import type { Request, Response } from 'express';
import { MatchCompanionMemory } from '../models/MatchCompanion';
import { env } from '../config/env';
import { COMPANIONS } from '../services/companions';
import { companionSocketUrl, companionTicket } from '../services/matchCompanion';
import { MATCH_PRICES } from '../services/matchWallet';
import { ApiError } from '../utils/ApiError';
import { ready } from './match.controller';

/** AI companions: who there is to talk to, starting a call, and what they remember. */

function on(): void {
  if (!env.companion.enabled) throw ApiError.notFound('AI calls aren’t available');
}

export async function listCompanions(req: Request, res: Response): Promise<void> {
  if (!env.companion.enabled) {
    res.json({ success: true, data: { secondMinor: 0, companions: [] } });
    return;
  }
  const memories = await MatchCompanionMemory.find({ user: req.user!._id }).lean();
  res.json({
    success: true,
    data: {
      secondMinor: MATCH_PRICES.companionSecond,
      companions: COMPANIONS.map(({ id, name, about }) => {
        const memory = memories.find((entry) => entry.character === id);
        return { id, name, about, notes: memory?.notes ?? '', calls: memory?.calls ?? 0 };
      }),
    },
  });
}

export async function startCompanionCall(req: Request, res: Response): Promise<void> {
  on();
  const profile = await ready(req);
  const ticket = await companionTicket(String(profile.user), String(req.params.companion));
  res.status(201).json({ success: true, data: { ticket, url: companionSocketUrl() } });
}

/** Clears what a companion remembers about them, for good. */
export async function forgetMe(req: Request, res: Response): Promise<void> {
  await MatchCompanionMemory.deleteOne({
    user: req.user!._id,
    character: String(req.params.companion),
  });
  res.json({ success: true, data: { cleared: true } });
}
