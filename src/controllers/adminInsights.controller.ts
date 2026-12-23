import type { Request, Response } from 'express';
import type { FilterQuery, Model, PipelineStage } from 'mongoose';
import { CURRENCY, ORDER_STATUSES } from '../constants';
import { Acquisition } from '../models/Acquisition';
import { AgentGame } from '../models/AgentGame';
import { CustomDesign } from '../models/CustomDesign';
import { Game } from '../models/Game';
import { ImportCandidate } from '../models/ImportCandidate';
import { Item } from '../models/Item';
import { ListingRequest } from '../models/ListingRequest';
import { MatchReport } from '../models/MatchCall';
import { MatchVerification } from '../models/MatchMoney';
import { MatchProfile } from '../models/MatchProfile';
import { Order } from '../models/Order';
import { User } from '../models/User';
import { EARNING_ORDER_STATUSES } from '../services/ledger';
import { addDays, startOfUtcDay, toDateKey } from '../utils/date';

/** Per-day totals, keyed YYYY-MM-DD in UTC like every other day on Deck. */
type Days = Map<string, number>;

interface Span {
  current: number;
  /** The same length of time immediately before, or the same dates a year ago. */
  previous: number;
}

interface Metric {
  months: number[];
  total: number;
  days30: Span;
  days90: Span;
  days180: Span;
  /** The twelve months charted, against the same dates a year earlier. */
  year: Span;
}

const MONTHS = 12;

/** The first day of each month charted, oldest first, ending with this one. */
function monthStarts(now: Date): Date[] {
  return Array.from(
    { length: MONTHS },
    (_, index) =>
      new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - (MONTHS - 1 - index), 1)),
  );
}

const yearBefore = (key: string) => `${Number(key.slice(0, 4)) - 1}${key.slice(4)}`;

/** Inclusive at both ends. Day keys sort as text, so this needs no dates. */
function sumBetween(days: Days, from: string, to: string): number {
  let total = 0;
  for (const [day, value] of days) if (day >= from && day <= to) total += value;
  return total;
}

function summarise(days: Days, now: Date): Metric {
  const today = toDateKey(now);
  const starts = monthStarts(now);
  const months = starts.map((start) => {
    const month = toDateKey(start).slice(0, 7);
    return sumBetween(days, `${month}-01`, `${month}-31`);
  });
  const last = (length: number): Span => ({
    current: sumBetween(days, toDateKey(addDays(now, 1 - length)), today),
    previous: sumBetween(
      days,
      toDateKey(addDays(now, 1 - 2 * length)),
      toDateKey(addDays(now, -length)),
    ),
  });
  const first = toDateKey(starts[0]);
  const total = sumBetween(days, first, today);

  return {
    months,
    total,
    days30: last(30),
    days90: last(90),
    days180: last(180),
    year: { current: total, previous: sumBetween(days, yearBefore(first), yearBefore(today)) },
  };
}

const byDay = (at: unknown, value: unknown): PipelineStage[] => [
  {
    $group: {
      _id: { $dateToString: { format: '%Y-%m-%d', date: at as never } },
      value: { $sum: value },
    },
  },
];

const toDays = (rows: { _id: string; value: number }[]): Days =>
  new Map(rows.map((row) => [row._id, row.value]));

/** How many of something were created each day. */
async function createdByDay<T>(model: Model<T>, since: Date): Promise<Days> {
  return toDays(
    await model.aggregate<{ _id: string; value: number }>([
      { $match: { createdAt: { $gte: since } } as FilterQuery<T> },
      ...byDay('$createdAt', 1),
    ]),
  );
}

/**
 * The dashboard's history: twelve months of money, orders, people and launches,
 * how each compares with the period before, and what is waiting in the queues
 * the overview does not already count.
 *
 * Read-only, and derived on each request from the records themselves — nothing
 * here is stored, so it cannot drift from the pages it summarises. Comparisons
 * are always equal lengths of time: setting half a month against a whole one
 * would show a fall on the first of every month.
 */
export async function getInsights(_req: Request, res: Response): Promise<void> {
  const now = new Date();
  /* A day's margin, because the year-ago comparison starts on this date. */
  const since = addDays(
    startOfUtcDay(new Date(Date.UTC(now.getUTCFullYear() - 1, now.getUTCMonth() - 11, 1))),
    -1,
  );

  /* The day it was paid. Orders from before that was recorded fall back to the
     day they were placed. */
  const paidAt = { $ifNull: ['$payment.paidAt', '$createdAt'] };
  const settled = [
    { $match: { status: { $in: [...EARNING_ORDER_STATUSES] } } },
    { $match: { $expr: { $gte: [paidAt, since] } } },
  ];

  const [
    collected,
    orders,
    people,
    launches,
    statusRows,
    fundraises,
    imports,
    listingRequests,
    acquisitions,
    custom,
    games,
    challenges,
    reported,
    verifications,
    sectionRequests,
  ] = await Promise.all([
    Order.aggregate<{ _id: string; value: number }>([
      ...settled,
      ...byDay(paidAt, '$totalMinor'),
    ]).then(toDays),
    Order.aggregate<{ _id: string; value: number }>([...settled, ...byDay(paidAt, 1)]).then(toDays),
    createdByDay(User, since),
    createdByDay(Item, since),
    Order.aggregate<{ _id: string; count: number }>([
      { $group: { _id: '$status', count: { $sum: 1 } } },
    ]),
    Item.countDocuments({ 'fundraise.status': 'pending' }),
    ImportCandidate.countDocuments({ status: 'pending' }),
    ListingRequest.countDocuments({ status: 'open' }),
    Acquisition.countDocuments({ status: 'pending' }),
    CustomDesign.countDocuments({ status: 'submitted' }),
    Game.countDocuments({ status: 'pending' }),
    AgentGame.countDocuments({
      $or: [{ status: 'pending' }, { status: 'approved', updatePending: true }],
    }),
    MatchReport.distinct('reported', { status: 'open' }),
    MatchVerification.countDocuments({ status: 'pending' }),
    MatchProfile.countDocuments({ sectionRequest: { $ne: null } }),
  ]);

  const countOf = new Map(statusRows.map((row) => [row._id, row.count]));

  res.json({
    success: true,
    data: {
      currency: CURRENCY,
      months: monthStarts(now).map((start) => toDateKey(start).slice(0, 7)),
      metrics: {
        collected: summarise(collected, now),
        orders: summarise(orders, now),
        people: summarise(people, now),
        launches: summarise(launches, now),
      },
      ordersByStatus: ORDER_STATUSES.map((status) => ({ status, count: countOf.get(status) ?? 0 })),
      waiting: {
        fundraises,
        imports: imports + listingRequests,
        acquisitions,
        custom,
        games,
        challenges,
        match: reported.length + verifications + sectionRequests,
      },
    },
  });
}
