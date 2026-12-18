import { z } from 'zod';
import { imageField } from './fields';

const objectId = z.string().regex(/^[0-9a-f]{24}$/, 'Not a valid id');
const httpsUrl = z
  .string()
  .trim()
  .url('Please enter a full URL, including https://')
  .refine((url) => url.startsWith('https://'), 'Video URLs must be https');

export const guideQuerySchema = z
  .object({
    from: z.coerce.date(),
    to: z.coerce.date(),
  })
  .refine((q) => q.to > q.from, { message: '`to` must be after `from`', path: ['to'] })
  .refine((q) => q.to.getTime() - q.from.getTime() <= 8 * 24 * 60 * 60 * 1000, {
    message: 'The guide covers at most eight days at a time',
    path: ['to'],
  });
export type GuideQuery = z.infer<typeof guideQuerySchema>;

export const showSchema = z.object({
  title: z.string().trim().min(2, 'Give the show a name').max(80),
  description: z.string().trim().max(600).default(''),
  host: z.string().trim().max(80).default(''),
  artworkUrl: imageField.or(z.literal('')).default(''),
  active: z.boolean().default(true),
});
export const updateShowSchema = showSchema.partial();
export type ShowInput = z.infer<typeof showSchema>;

const episodeFields = {
  /** Null (or absent) makes it filler that belongs to no show. */
  show: objectId.nullable().default(null),
  title: z.string().trim().min(2, 'Give the episode a title').max(120),
  description: z.string().trim().max(1000).default(''),
  filler: z.boolean().default(false),
};

/**
 * Three ways in:
 *  - `upload`: a file the browser is about to send to Stream over tus;
 *  - `copy`: a public video URL that Stream fetches and encodes itself;
 *  - `url`: a video already hosted and encoded elsewhere, played as-is.
 */
export const createEpisodeSchema = z.discriminatedUnion('method', [
  z.object({
    method: z.literal('upload'),
    ...episodeFields,
    /* Stream caps a single upload at 30 GB. */
    sizeBytes: z
      .number()
      .int()
      .positive()
      .max(30 * 1024 ** 3),
  }),
  z.object({ method: z.literal('copy'), ...episodeFields, url: httpsUrl }),
  z.object({
    method: z.literal('url'),
    ...episodeFields,
    url: httpsUrl,
    durationSec: z
      .number()
      .int()
      .min(5)
      .max(6 * 60 * 60),
    thumbnailUrl: httpsUrl.or(z.literal('')).default(''),
  }),
]);
export type CreateEpisodeInput = z.infer<typeof createEpisodeSchema>;

export const updateEpisodeSchema = z.object({
  show: objectId.nullable().optional(),
  title: z.string().trim().min(2).max(120).optional(),
  description: z.string().trim().max(1000).optional(),
  filler: z.boolean().optional(),
});

export const templateSchema = z.object({
  show: objectId,
  weekdays: z
    .array(z.number().int().min(0).max(6))
    .min(1, 'Pick at least one day')
    .transform((days) => [...new Set(days)].sort()),
  /** "HH:MM" on the Lagos clock. */
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Use a 24-hour time like 20:00'),
  durationMin: z
    .number()
    .int()
    .min(5)
    .max(6 * 60),
  active: z.boolean().default(true),
});
export type TemplateInput = z.infer<typeof templateSchema>;

export const slotSchema = z
  .object({
    startsAt: z.coerce.date(),
    /** Defaults to the episode's own length. */
    endsAt: z.coerce.date().optional(),
    episode: objectId,
  })
  .refine((s) => !s.endsAt || s.endsAt > s.startsAt, {
    message: 'The slot must end after it starts',
    path: ['endsAt'],
  });
export type SlotInput = z.infer<typeof slotSchema>;

export const listSlotsQuerySchema = z.object({
  from: z.coerce.date().optional(),
  days: z.coerce.number().int().min(1).max(14).default(7),
});
