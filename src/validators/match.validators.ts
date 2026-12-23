import { z } from 'zod';
import { MATCH_REPORT_REASONS } from '../models/MatchCall';
import { MATCH_DATE_KINDS } from '../models/MatchDate';
import { MATCH_GIFTS } from '../models/MatchMoney';
import { MATCH_BILLINGS, MATCH_GENDERS } from '../models/MatchProfile';
import { ZONE_POST_MAX } from '../models/MatchZonePost';
import { handleProblem } from '../services/gameId';
import { hasContactDetails, MAX_ZONES, zoneOf } from '../services/matchZones';

/**
 * A username typed with or without its @, or pasted as a profile link; stored
 * bare. Empty clears it.
 */
const handleField = (site: RegExp, pattern: RegExp, message: string) =>
  z
    .string()
    .trim()
    .transform((value) =>
      value
        .replace(site, '')
        .replace(/^@/, '')
        .replace(/[/?#].*$/, ''),
    )
    .refine((value) => value === '' || pattern.test(value), message);

const xField = handleField(
  /^(https?:\/\/)?(www\.)?(x|twitter)\.com\//i,
  /^[A-Za-z0-9_]{1,15}$/,
  'X usernames are up to 15 letters, numbers or underscores',
);
const instagramField = handleField(
  /^(https?:\/\/)?(www\.)?instagram\.com\//i,
  /^[A-Za-z0-9._]{1,30}$/,
  'Instagram usernames are up to 30 letters, numbers, dots or underscores',
);

/**
 * A Match handle: the same rules as a GameID handle (and `match` itself is
 * kept back), typed with or without its @, stored lowercase.
 */
const matchHandleField = z
  .string()
  .trim()
  .toLowerCase()
  .transform((value) => value.replace(/^@/, ''))
  .superRefine((value, ctx) => {
    const problem = value === 'match' ? 'That handle is not available' : handleProblem(value);
    if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
  });

/** A two-letter ISO country code, or empty to clear it. */
const countryField = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^([A-Z]{2})?$/, 'Choose a country');

/** Whole years, 18 and over: Match is adults only, whatever the checkbox says. */
const ageField = z.coerce
  .number({ invalid_type_error: 'Enter your age', required_error: 'Enter your age' })
  .int('Enter your age in whole years')
  .min(18, 'Match is for people 18 and over')
  .max(99, 'Enter your real age');
/* Line breaks are flattened: a bio is one line wherever it is shown. */
const cityField = z
  .string({ required_error: 'Enter your city' })
  .trim()
  .min(1, 'Enter your city')
  .max(60, 'Cities are up to 60 characters');
const bioField = z
  .string({ required_error: 'Write a line about yourself' })
  .transform((value) => value.replace(/\s+/g, ' ').trim())
  .pipe(z.string().min(1, 'Write a line about yourself').max(160, 'Keep it to 160 characters'));

export const createMatchProfileSchema = z
  .object({
    gender: z.enum(MATCH_GENDERS),
    x: xField.optional(),
    instagram: instagramField.optional(),
    handle: matchHandleField.optional(),
    country: countryField.optional(),
    age: ageField,
    city: cityField,
    bio: bioField,
    adult: z.literal(true, { errorMap: () => ({ message: 'Match is for people 18 and over' }) }),
    /** Zones picked while signing up, by slug. */
    zones: z
      .array(z.string().refine((slug) => zoneOf(slug), 'No such zone'))
      .max(MAX_ZONES, `Choose up to ${MAX_ZONES} zones`)
      .transform((slugs) => [...new Set(slugs)])
      .optional(),
    /** A friend's invite code, from the link they shared. */
    invite: z.string().trim().max(20).optional(),
  })
  .strict();

/** How far they have read in the bell: when the newest one shown happened. */
export const matchNoticesSeenSchema = z.object({ until: z.string().datetime() });
export type MatchNoticesSeenInput = z.infer<typeof matchNoticesSeenSchema>;

export const updateMatchProfileSchema = z
  .object({
    x: xField.optional(),
    instagram: instagramField.optional(),
    handle: matchHandleField.optional(),
    /* Accepted so a client may resend its whole form; a different value is refused. */
    gender: z.enum(MATCH_GENDERS).optional(),
    country: countryField.optional(),
    age: ageField.optional(),
    city: cityField.optional(),
    bio: bioField.optional(),
    billing: z.enum(MATCH_BILLINGS).optional(),
    /** The policy version whose notice they closed. */
    policySeen: z.string().max(20).optional(),
    /* Any of the three; the ones left out keep their setting. */
    emailAlerts: z
      .object({
        dates: z.boolean().optional(),
        calls: z.boolean().optional(),
        nightly: z.boolean().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const matchSignalSchema = z.object({ data: z.record(z.unknown()) }).strict();

export const matchReportSchema = z
  .object({
    reason: z.enum(MATCH_REPORT_REASONS),
    note: z.string().trim().max(500).optional(),
  })
  .strict();

const share = z.number().min(0).max(100).optional();
/** One browser's account of how a call sounded, sent as it ends. */
export const matchQualitySchema = z
  .object({
    connected: z.boolean(),
    route: z.enum(['direct', 'relay', 'none']),
    lossPct: share,
    concealedPct: share,
    jitterMs: z.number().min(0).max(60_000).optional(),
    rttMs: z.number().min(0).max(60_000).optional(),
    heardSeconds: z
      .number()
      .min(0)
      .max(24 * 3600)
      .optional(),
  })
  .strict();

export const matchPushSchema = z
  .object({
    endpoint: z
      .string()
      .url()
      .max(1000)
      .refine((value) => value.startsWith('https://'), 'Push endpoints use https'),
    keys: z
      .object({ p256dh: z.string().min(10).max(200), auth: z.string().min(8).max(100) })
      .strict(),
    expirationTime: z.number().nullable().optional(),
  })
  .strict();

/** Joining the line; `zone` asks for someone from one of your zones first. */
export const matchQueueSchema = z.object({ zone: z.string().max(40).optional() }).strict();

/** A post or a reply. Runs of blank lines are squeezed, so one post can't fill a screen. */
export const matchZonePostSchema = z
  .object({
    text: z
      .string({ required_error: 'Write something first' })
      .transform((value) =>
        value
          .replace(/[^\S\n]+/g, ' ')
          .replace(/\s*\n\s*/g, '\n')
          .trim(),
      )
      .pipe(
        z
          .string()
          .min(2, 'Write something first')
          .max(ZONE_POST_MAX, `Keep it to ${ZONE_POST_MAX} characters`)
          .refine(
            (value) => !hasContactDetails(value),
            'Leave out phone numbers, links and usernames — swap those after a call',
          ),
      ),
  })
  .strict();

/** Marks posts read: one zone's, or every zone's. */
export const matchZoneReadSchema = z.object({ zone: z.string().max(40).optional() }).strict();

export const matchSectionRequestSchema = z
  .object({ note: z.string().trim().max(300).optional() })
  .strict();

export const matchSectionSchema = z.object({ gender: z.enum(MATCH_GENDERS) }).strict();

export const matchPauseSchema = z.object({ days: z.number().int().min(1).max(365) }).strict();

export const matchTopupSchema = z.object({ amountMinor: z.number().int().positive() }).strict();

export const matchGiftSchema = z.object({ gift: z.enum(MATCH_GIFTS) }).strict();

/**
 * A date plan. The day and time are Lagos time; the controller checks the day
 * is today or within the next two weeks. Times are on the half hour, from
 * 8am to 9pm, so a first date is somewhere public at a sociable hour.
 */
export const matchDatePlanSchema = z
  .object({
    day: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Choose a day'),
    time: z.string().regex(/^(0[89]|1\d|2[01]):(00|30)$/, 'Choose a time between 8am and 9pm'),
    kind: z.enum(MATCH_DATE_KINDS),
    place: z
      .string()
      .transform((value) => value.replace(/\s+/g, ' ').trim())
      .pipe(z.string().max(80, 'Keep the place to 80 characters'))
      .optional()
      .default(''),
  })
  .strict();

const giftCardProducts = ['credit-1000', 'credit-2000', 'credit-5000', 'plus-30'] as const;
const shortText = (max: number) => z.string().trim().max(max).optional().default('');

/** Buying a gift card: what it holds, and an optional note for the card. */
export const matchGiftCardSchema = z
  .object({
    product: z.enum(giftCardProducts),
    toName: shortText(40),
    fromName: shortText(40),
    message: shortText(140),
  })
  .strict();

export const matchRedeemSchema = z
  .object({ code: z.string().trim().min(4, 'Enter the gift card code').max(32) })
  .strict();

/** Staff issuing free cards for a sponsor or a giveaway. */
export const matchGiftCardIssueSchema = z
  .object({
    product: z.enum(giftCardProducts),
    count: z.number().int().min(1).max(500),
    batch: z.string().trim().min(1, 'Say what these are for').max(80),
  })
  .strict();

/** Buying another brand's gift card: which, how much (in its currency), and who for. */
export const matchBrandBuySchema = z
  .object({
    productId: z.number().int().positive(),
    faceValue: z.number().positive().max(10_000_000),
    toName: z.string().trim().max(40).optional().default(''),
  })
  .strict();

/** Staff: a brand on or off sale, and its markup. */
export const matchBrandProductSchema = z
  .object({
    enabled: z.boolean().optional(),
    markupPct: z.number().min(0).max(100).optional(),
  })
  .strict()
  .refine((value) => value.enabled !== undefined || value.markupPct !== undefined, {
    message: 'Nothing to change',
  });

/** A selfie as a data URL; the screen shrinks it to a few hundred kilobytes. */
export const matchVerificationSchema = z
  .object({ photo: z.string().max(900_000, 'That photo is too large') })
  .strict();

const lagosDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'A date like 2026-11-06');

/** Staff: one evening's sponsor and/or theme. Either may be null to clear it. */
export const matchNightSchema = z
  .object({
    day: lagosDay,
    sponsor: z
      .object({
        name: z.string().trim().min(1).max(60),
        line: z.string().trim().max(140).default(''),
        url: z
          .string()
          .trim()
          .max(300)
          .refine((value) => value === '' || /^https:\/\//.test(value), 'Links start with https://')
          .default(''),
      })
      .strict()
      .nullable(),
    theme: z
      .object({
        title: z.string().trim().min(1).max(60),
        blurb: z.string().trim().max(200).default(''),
        entryMinor: z.number().int().min(0).max(10_000_00),
      })
      .strict()
      .nullable(),
  })
  .strict()
  .refine((night) => night.sponsor || night.theme, 'Add a sponsor, a theme, or both');

export const matchVerificationDecisionSchema = z
  .object({
    note: z.string().trim().max(300).optional(),
    /* Looks under 18: declined, refunded, and kept off Match. */
    underage: z.boolean().optional(),
  })
  .strict();

export type CreateMatchProfileInput = z.infer<typeof createMatchProfileSchema>;
export type UpdateMatchProfileInput = z.infer<typeof updateMatchProfileSchema>;
export type MatchQueueInput = z.infer<typeof matchQueueSchema>;
export type MatchZonePostInput = z.infer<typeof matchZonePostSchema>;
export type MatchZoneReadInput = z.infer<typeof matchZoneReadSchema>;
export type MatchSignalInput = z.infer<typeof matchSignalSchema>;
export type MatchReportInput = z.infer<typeof matchReportSchema>;
export type MatchPushInput = z.infer<typeof matchPushSchema>;
export type MatchSectionRequestInput = z.infer<typeof matchSectionRequestSchema>;
export type MatchSectionInput = z.infer<typeof matchSectionSchema>;
export type MatchPauseInput = z.infer<typeof matchPauseSchema>;
export type MatchTopupInput = z.infer<typeof matchTopupSchema>;
export type MatchGiftInput = z.infer<typeof matchGiftSchema>;
export type MatchBrandBuyInput = z.infer<typeof matchBrandBuySchema>;
export type MatchBrandProductInput = z.infer<typeof matchBrandProductSchema>;
export type MatchQualityInput = z.infer<typeof matchQualitySchema>;
export type MatchGiftCardInput = z.infer<typeof matchGiftCardSchema>;
export type MatchRedeemInput = z.infer<typeof matchRedeemSchema>;
export type MatchGiftCardIssueInput = z.infer<typeof matchGiftCardIssueSchema>;
export type MatchVerificationInput = z.infer<typeof matchVerificationSchema>;
export type MatchNightInput = z.infer<typeof matchNightSchema>;
export type MatchVerificationDecisionInput = z.infer<typeof matchVerificationDecisionSchema>;

export type MatchDatePlanInput = z.infer<typeof matchDatePlanSchema>;
