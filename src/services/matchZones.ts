import { createHmac } from 'node:crypto';
import { env } from '../config/env';

/**
 * Zones: small communities inside Match, each about one thing people have in
 * common. Someone joins a few, posts and replies in them, and can be matched
 * with another member — see `pairUp` in the hub.
 *
 * The list is Deck's, kept here rather than made by members: a handful of
 * busy zones beats a hundred empty ones, and nobody can open one about
 * something Match wouldn't want. A slug is stored on profiles and posts, so
 * rename a zone by its `name`, and never reuse a slug.
 *
 * `questions` replace the usual icebreakers when a call comes from a zone.
 * There must be more of them than a call can swap through (three).
 */
export interface Zone {
  slug: string;
  name: string;
  line: string;
  questions: readonly string[];
}

export const MATCH_ZONES: readonly Zone[] = [
  {
    slug: 'music',
    name: 'Music',
    line: 'Afrobeats, amapiano and whatever is on repeat',
    questions: [
      'What’s on repeat for you this week?',
      'Best live show you’ve ever been to?',
      'Which album has no skips?',
      'Which artist deserves far more love?',
      'What song takes you straight back to school?',
    ],
  },
  {
    slug: 'football',
    name: 'Football',
    line: 'Match days, transfers and banter',
    questions: [
      'Which club, and who got you into it?',
      'Best goal you’ve ever watched live?',
      'Which player would you bring back in their prime?',
      'What’s your most unpopular football opinion?',
      'Watching at home, or at a viewing centre?',
    ],
  },
  {
    slug: 'food',
    name: 'Food',
    line: 'Cooking, eating out and jollof arguments',
    questions: [
      'What’s the one dish you cook best?',
      'Where would you take someone who has never eaten Nigerian food?',
      'Which food do you refuse to share?',
      'What’s the best thing you’ve eaten this month?',
      'Which food does everyone love that you don’t?',
    ],
  },
  {
    slug: 'screen',
    name: 'Film and TV',
    line: 'Nollywood, series and what to watch next',
    questions: [
      'What are you watching right now?',
      'Which film can you quote from start to finish?',
      'What’s the best Nollywood film to start with?',
      'Which ending are you still angry about?',
      'Cinema, or your own sofa?',
    ],
  },
  {
    slug: 'building',
    name: 'Building something',
    line: 'Side projects, businesses and big plans',
    questions: [
      'What are you building, and why that?',
      'What did your first attempt teach you?',
      'If money were sorted, what would you start tomorrow?',
      'What part of the work do you secretly enjoy?',
      'Who gave you the push to begin?',
    ],
  },
  {
    slug: 'tech',
    name: 'Tech',
    line: 'Gadgets, code and what’s coming',
    questions: [
      'What’s the most useful app on your phone?',
      'Which gadget did you regret buying?',
      'What would you like someone to build?',
      'What got you into tech?',
      'What’s one thing you’d never hand over to AI?',
    ],
  },
  {
    slug: 'gaming',
    name: 'Gaming',
    line: 'Console, mobile and couch co-op',
    questions: [
      'What are you playing at the moment?',
      'Which game took over your life for a while?',
      'What was the first game you loved?',
      'Do you play to win or to relax?',
      'Which game would you teach a complete beginner?',
    ],
  },
  {
    slug: 'books',
    name: 'Books',
    line: 'Readers, writers and unfinished piles',
    questions: [
      'What are you reading now?',
      'Which book do you keep giving to people?',
      'Which character has stayed with you?',
      'Do you finish books you don’t like?',
      'Paper, phone or audiobook?',
    ],
  },
  {
    slug: 'travel',
    name: 'Travel',
    line: 'Road trips, flights and places to see',
    questions: [
      'Where are you going next?',
      'Which place surprised you the most?',
      'Planned to the hour, or see what happens?',
      'What’s the best road trip in the country?',
      'What do you always forget to pack?',
    ],
  },
  {
    slug: 'fitness',
    name: 'Fitness',
    line: 'Gym, running and getting started again',
    questions: [
      'What gets you moving on a lazy day?',
      'What’s your favourite way to exercise?',
      'What goal are you working towards?',
      'Morning workout or evening?',
      'What’s on your workout playlist?',
    ],
  },
  {
    slug: 'faith',
    name: 'Faith',
    line: 'Belief, community and everyday life',
    questions: [
      'What does a good Sunday or Friday look like for you?',
      'What’s a song or verse that lifts you?',
      'Who has shaped how you see the world?',
      'What are you grateful for this week?',
      'What does community mean to you?',
    ],
  },
  {
    slug: 'deep-talk',
    name: 'Deep talk',
    line: 'Life, feelings and the things we overthink',
    questions: [
      'What have you changed your mind about lately?',
      'What do people often get wrong about you?',
      'What’s something you’re proud of but rarely mention?',
      'When do you feel most like yourself?',
      'What would you tell yourself five years ago?',
    ],
  },
];

/** Enough to say who you are, few enough that each one means something. */
export const MAX_ZONES = 5;

const bySlug = new Map(MATCH_ZONES.map((zone) => [zone.slug, zone]));
export const zoneOf = (slug: string): Zone | undefined => bySlug.get(slug);

/* ------------------------------------------------------- made-up names --- */

const FIRST =
  'Amber Bold Brave Breezy Bright Calm Candid Cheerful Clever Cosy Curious Daring Dreamy Easy Gentle Golden Happy Hidden Honest Humble Jolly Kind Lively Loyal Lucky Mellow Merry Misty Nimble Patient Playful Polite Proud Quick Quiet Rosy Silver Sincere Smooth Spicy Steady Sunny Swift Tender Velvet Warm Wild Witty'.split(
    ' ',
  );
const SECOND =
  'Agama Baobab Breeze Cashew Cloud Cocoa Comet Coral Dove Drum Falcon Fern Firefly Gazelle Ginger Guava Harbour Heron Hibiscus Iroko Island Kite Lagoon Lantern Lemon Mango Maple Meadow Moon Nutmeg Ocean Orchid Palm Papaya Pebble Pepper Plum Rain River Robin Sparrow Star Sunbird Thunder Tide Tiger Turtle Willow'.split(
    ' ',
  );

export interface ZoneAlias {
  name: string;
  /** Picks the two colours of their orb: 0 to 359. */
  tone: number;
}

/**
 * The made-up name someone goes by in one zone. Match promises their handle
 * is only ever seen by people they swapped with, so posts can't carry it.
 *
 * Worked out from the person and the zone rather than stored: the same person
 * is always the same name in a zone, even after leaving and coming back, and
 * a different one in every other zone, so nobody can follow them between
 * zones. The secret keeps anyone from working it backwards.
 */
export function aliasIn(zone: string, userId: string): ZoneAlias {
  const hash = createHmac('sha256', env.jwtSecret).update(`match-zone:${zone}:${userId}`).digest();
  return {
    name: `${FIRST[hash.readUInt16BE(0) % FIRST.length]} ${SECOND[hash.readUInt16BE(2) % SECOND.length]}`,
    tone: hash.readUInt16BE(4) % 360,
  };
}

/* ------------------------------------------------------ contact details --- */

/**
 * Whether a post gives away a way to reach someone. On Match two people swap
 * usernames only when both choose to, after they have talked; a phone number
 * in a post would go round that, and would be public.
 */
export function hasContactDetails(text: string): boolean {
  const digits = /(?:\+?\d[\s().-]*){10,}/;
  const link =
    /(?:https?:\/\/|www\.)\S+|\b[a-z0-9-]+\.(?:com|co|me|net|org|io|ng|africa|link|gg|tv|app|xyz)\b/i;
  const handle = /(?:^|\s)@[a-z0-9_.]{2,}/i;
  return digits.test(text) || link.test(text) || handle.test(text);
}
