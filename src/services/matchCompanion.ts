import crypto from 'node:crypto';
import type { Server } from 'node:http';
import WebSocket, { WebSocketServer, type RawData } from 'ws';
import { env } from '../config/env';
import { MatchCompanionCall, MatchCompanionMemory } from '../models/MatchCompanion';
import { MatchProfile } from '../models/MatchProfile';
import { ApiError } from '../utils/ApiError';
import {
  companionOf,
  instructionsFor,
  memoryPrompt,
  cleanNotes,
  type Companion,
} from './companions';
import { addCaption, addUsage, geminiText, GeminiLive, noUsage } from './geminiLive';
import { MATCH_PRICES, NotEnoughCredit, refund, spend } from './matchWallet';

/**
 * Calls to an AI companion: the caller's browser on one side, the voice model
 * on the other, and Deck in the middle.
 *
 * In the middle because of the money. Google's browser passes only control who
 * can start a call, not when it ends, so a browser talking to the model
 * directly could keep talking after its credit ran out. Here the sound stops
 * when the time paid for does.
 *
 * Time is bought ten seconds ahead, as in calls between people, and what isn't
 * used goes back. Nothing is charged until the companion is on the line.
 */

export const COMPANION_PATH = '/api/match/companion/live';
/** Marks a companion call's lines in the ledger, so its refunds are told apart. */
export const COMPANION_REF = 'mai_';

const BLOCK_SECONDS = 10;
const BLOCK_MINOR = BLOCK_SECONDS * MATCH_PRICES.companionSecond;
/** A call needs a minute's credit to start, so it never ends at hello. */
const START_MINOR = 60 * MATCH_PRICES.companionSecond;
const RENEW_EARLY_MS = 2_500;
/** A goodbye is prompted when the credit left covers this long. */
const GOODBYE_MS = 14_000;
const TICKET_MS = 30_000;
const CONNECT_MS = 15_000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** 16 kHz, 16-bit mono: the most a microphone can honestly send in a second. */
const BYTES_PER_SECOND = 32_000;
/** What a call's words are cut to before they become notes. */
const WORDS_KEPT = 24_000;
/** During a call, she is handed the words so far every few turns, this much of them. */
const RECAP_TURNS = 3;
const RECAP_KEPT = 5_000;
/** Long enough for a last sentence to be heard before the line closes. */
const LAST_WORDS_MS = 7_000;

type EndReason = 'left' | 'credit' | 'limit' | 'lost' | 'failed' | 'replaced' | 'restart' | 'age';

const tickets = new Map<string, { userId: string; companion: Companion; until: number }>();
const live = new Map<string, CompanionCall>();

/** Seconds of companion time this person has had in the last day. */
async function secondsToday(userId: string): Promise<number> {
  const rows = await MatchCompanionCall.find({
    user: userId,
    startedAt: { $gt: new Date(Date.now() - DAY_MS) },
  })
    .select('seconds')
    .lean();
  return rows.reduce((sum, row) => sum + row.seconds, 0);
}

/** A call that stops the next one: they said they are under 18, and staff haven't cleared it. */
export const AGE_BLOCK = { endReason: 'age', ageClearedAt: null };

/** A one-use pass to open a call, for someone who can pay for its first seconds. */
export async function companionTicket(userId: string, characterId: string): Promise<string> {
  const companion = companionOf(characterId);
  if (!companion) throw ApiError.notFound('That companion isn’t here');
  if (!env.companion.apiKey) {
    throw new ApiError(503, 'AI calls aren’t set up yet — add GEMINI_API_KEY to the server.');
  }
  /* They told a companion they are under 18: support has to look before they can call again. */
  if (await MatchCompanionCall.exists({ user: userId, ...AGE_BLOCK })) {
    throw ApiError.forbidden(
      'Match is only for people 18 and over. If you are and this is a mistake, write to support@onedeck.africa.',
    );
  }
  if ((await secondsToday(userId)) >= env.companion.dailySeconds) {
    throw ApiError.forbidden('That’s today’s limit for AI calls. Come back tomorrow.');
  }
  const profile = await MatchProfile.findOne({ user: userId }).select('creditMinor');
  if (!profile || profile.creditMinor < START_MINOR) {
    throw new NotEnoughCredit(START_MINOR, profile?.creditMinor ?? 0, userId);
  }
  const now = Date.now();
  for (const [key, ticket] of tickets) if (ticket.until < now) tickets.delete(key);
  const key = crypto.randomBytes(24).toString('base64url');
  tickets.set(key, { userId, companion, until: now + TICKET_MS });
  return key;
}

class CompanionCall {
  private readonly id = `${COMPANION_REF}${crypto.randomBytes(9).toString('base64url')}`;
  private model: GeminiLive | null = null;
  private readonly usage = noUsage();
  private readonly words: { who: 'them' | 'companion'; text: string }[] = [];
  private notes = '';
  private calls = 0;
  private turns = 0;
  private liveAt = 0;
  private paidUntil = 0;
  private paidSeconds = 0;
  private spentMinor = 0;
  private balanceMinor = 0;
  private buying = false;
  private broke = false;
  private saidGoodbye = false;
  /** Set as soon as they say so, so hanging up first doesn't hide it. */
  private tooYoung = false;
  private saving: Promise<void> = Promise.resolve();
  private allowedSeconds = 0;
  private heardBytes = 0;
  private ended = false;
  private tick: NodeJS.Timeout | null = null;
  private readonly patience: NodeJS.Timeout;

  constructor(
    private readonly socket: WebSocket,
    private readonly userId: string,
    private readonly companion: Companion,
  ) {
    this.patience = setTimeout(() => void this.end('failed'), CONNECT_MS);
    socket.on('message', (data, binary) => this.fromCaller(data, binary));
    socket.on('close', () => void this.end('left'));
    socket.on('error', () => void this.end('left'));
  }

  async begin(): Promise<void> {
    const [memory, used, blocked] = await Promise.all([
      MatchCompanionMemory.findOne({ user: this.userId, character: this.companion.id }).lean(),
      secondsToday(this.userId),
      /* Again here: their pass may be from before they said it. */
      MatchCompanionCall.exists({ user: this.userId, ...AGE_BLOCK }),
    ]);
    if (this.ended) return;
    if (blocked) return void this.end('age');
    this.notes = memory?.notes ?? '';
    this.calls = memory?.calls ?? 0;
    this.allowedSeconds = env.companion.dailySeconds - used;
    this.model = new GeminiLive(
      this.companion.voice,
      instructionsFor(this.companion, this.notes, this.calls),
      {
        onReady: () => void this.answered(),
        onAudio: (pcm) => {
          if (this.liveAt && this.socket.readyState === WebSocket.OPEN) this.socket.send(pcm);
        },
        onInterrupted: () => this.tell({ type: 'interrupted' }),
        onTurnEnd: () => this.turnOver(),
        onWords: (who, text) => this.heard(who, text),
        onUsage: (usage) => addUsage(this.usage, usage),
        onHangUp: () => {
          if (this.tooYoung) return;
          this.tooYoung = true;
          /* Saved now, not after the goodbye, so no other call can start meanwhile. */
          this.saving = this.save('age', 0);
          setTimeout(() => void this.end('age'), LAST_WORDS_MS);
        },
        onLost: (why) => {
          // eslint-disable-next-line no-console
          console.error(`[companion] ${this.id} lost the voice service: ${why}`);
          void this.end(this.liveAt ? 'lost' : 'failed');
        },
      },
    );
  }

  /** The companion is on the line: the first seconds are bought, and time starts. */
  private async answered(): Promise<void> {
    clearTimeout(this.patience);
    if (!(await this.buy())) return void this.end('credit');
    if (this.ended) return;
    this.liveAt = Date.now();
    this.paidUntil = this.liveAt + BLOCK_SECONDS * 1000;
    this.tell({ type: 'live' });
    this.model?.note(
      this.notes
        ? 'The call just connected. Greet them like someone you are glad to hear from again, in one short sentence.'
        : 'The call just connected. Greet them, say your name and that you are an AI, in one or two short sentences.',
    );
    this.tick = setInterval(() => this.everySecond(), 1000);
    this.everySecond();
  }

  /** Buys the next ten seconds. Handed straight back if the call ended meanwhile. */
  private async buy(): Promise<boolean> {
    this.buying = true;
    try {
      this.balanceMinor = await spend(
        this.userId,
        BLOCK_MINOR,
        'companion',
        this.id,
        `AI call · ${this.companion.name}`,
      );
    } catch {
      this.broke = true;
      return false;
    } finally {
      this.buying = false;
    }
    if (this.ended) {
      /* Nothing awaits a renewal, so a throw here would take the server down. */
      await refund(this.userId, BLOCK_MINOR, this.id, 'Call ended first').catch((error: Error) => {
        // eslint-disable-next-line no-console
        console.error(`[companion] ${this.id} refund failed: ${error.message}`);
      });
      return false;
    }
    this.spentMinor += BLOCK_MINOR;
    this.paidSeconds += BLOCK_SECONDS;
    this.paidUntil += BLOCK_SECONDS * 1000;
    return true;
  }

  private everySecond(): void {
    if (this.ended) return;
    const now = Date.now();
    const limitAt = this.liveAt + this.allowedSeconds * 1000;
    if (now >= this.paidUntil && !this.buying) return void this.end('credit');
    if (now >= limitAt) return void this.end('limit');
    if (this.paidUntil - now < RENEW_EARLY_MS && !this.buying && !this.broke) void this.buy();

    const affordableMs =
      this.paidUntil - now + Math.floor(this.balanceMinor / BLOCK_MINOR) * BLOCK_SECONDS * 1000;
    const leftMs = Math.min(affordableMs, limitAt - now);
    if (leftMs < GOODBYE_MS && !this.saidGoodbye) {
      this.saidGoodbye = true;
      this.model?.note(
        'The call ends in about ten seconds. Say one short, warm goodbye now. Do not ask them to stay or to pay.',
      );
    }
    this.tell({
      type: 'meter',
      seconds: Math.floor((now - this.liveAt) / 1000),
      spentMinor: this.spentMinor,
      balanceMinor: this.balanceMinor,
      leftSeconds: Math.max(0, Math.round(leftMs / 1000)),
      cost: this.costView(),
    });
  }

  /** What the call is costing Deck. Sent only outside production: callers never see it. */
  private costView() {
    if (env.isProduction) return undefined;
    const { costUsd, audioIn, textIn, cached } = this.usage;
    const sent = audioIn + textIn;
    return {
      minor: Math.round(costUsd * env.companion.ngnPerUsd * 100),
      cachedShare: sent ? cached / sent : 0,
      tokens: Math.round(sent + this.usage.audioOut + this.usage.textOut),
    };
  }

  private fromCaller(data: RawData, binary: boolean): void {
    if (this.ended) return;
    if (!binary) {
      if (data.toString().slice(0, 40).includes('"leave"')) void this.end('left');
      return;
    }
    if (!this.liveAt || !this.model) return;
    const pcm = Buffer.isBuffer(data) ? data : Buffer.concat([data].flat() as Buffer[]);
    /* Sound sent faster than anyone can speak would run up Deck's bill. */
    const fair = ((Date.now() - this.liveAt) / 1000 + 3) * BYTES_PER_SECOND;
    if (pcm.length % 2 || this.heardBytes + pcm.length > fair) return;
    this.heardBytes += pcm.length;
    this.model.hear(pcm);
  }

  /** After every few turns, the call so far goes to her in writing. */
  private turnOver(): void {
    this.tell({ type: 'turn' });
    if (++this.turns % RECAP_TURNS) return;
    this.model?.instruct(
      instructionsFor(this.companion, this.notes, this.calls, this.transcript(RECAP_KEPT)),
    );
  }

  /** What was said, most recent last, cut to its last `length` letters. */
  private transcript(length: number): string {
    return this.words
      .map((line) => `${line.who === 'them' ? 'Them' : this.companion.name}: ${line.text.trim()}`)
      .join('\n')
      .slice(-length);
  }

  private heard(who: 'them' | 'companion', text: string): void {
    addCaption(this.usage, text);
    const last = this.words[this.words.length - 1];
    if (last?.who === who) last.text += text;
    else this.words.push({ who, text });
    this.tell({ type: 'words', who, text });
  }

  private tell(message: object): void {
    if (this.socket.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }

  async end(reason: EndReason): Promise<void> {
    if (this.ended) return;
    if (this.tooYoung) reason = 'age';
    this.ended = true;
    const endedAt = Date.now();
    clearTimeout(this.patience);
    if (this.tick) clearInterval(this.tick);
    this.model?.close();
    if (live.get(this.userId) === this) live.delete(this.userId);

    let seconds = 0;
    if (this.paidSeconds > 0) {
      const unused = this.liveAt
        ? Math.max(0, Math.floor((this.paidUntil - endedAt) / 1000))
        : this.paidSeconds;
      const back = Math.min(unused, this.paidSeconds);
      seconds = this.paidSeconds - back;
      if (back > 0) {
        const minor = back * MATCH_PRICES.companionSecond;
        try {
          this.balanceMinor = await refund(this.userId, minor, this.id, 'AI call time not used');
          this.spentMinor -= minor;
        } catch (error) {
          // eslint-disable-next-line no-console
          console.error(`[companion] ${this.id} refund failed: ${(error as Error).message}`);
        }
      }
    }
    this.tell({
      type: 'ended',
      reason,
      seconds,
      spentMinor: this.spentMinor,
      balanceMinor: this.balanceMinor,
      cost: this.costView(),
    });
    this.socket.close(1000);
    if (!this.liveAt) return;
    await this.saving;
    await this.save(reason, seconds);
    /* Not waited for: a new call must not be held up by the last one's notes. */
    if (reason !== 'restart' && reason !== 'age') void this.remember();
  }

  /** Writes the call's record, or brings the one already written up to date. */
  private async save(endReason: EndReason, seconds: number): Promise<void> {
    const { costUsd, ...tokens } = this.usage;
    await MatchCompanionCall.updateOne(
      { callId: this.id },
      {
        $set: { seconds, spentMinor: this.spentMinor, costUsd, tokens, endReason },
        $setOnInsert: {
          user: this.userId,
          character: this.companion.id,
          startedAt: new Date(this.liveAt),
          ageClearedAt: null,
        },
      },
      { upsert: true },
    ).catch((error: Error) => {
      // eslint-disable-next-line no-console
      console.error(`[companion] ${this.id} was not saved: ${error.message}`);
    });
  }

  /** Boils the call down to notes, then lets the words go. */
  private async remember(): Promise<void> {
    const said = this.words.some((line) => line.who === 'them' && line.text.trim());
    const transcript = this.transcript(WORDS_KEPT);
    this.words.length = 0;
    if (!said) return;
    const key = { user: this.userId, character: this.companion.id };
    try {
      const before = await MatchCompanionMemory.findOne(key).select('notes').lean();
      const notes = cleanNotes(
        await geminiText(memoryPrompt(this.companion, before?.notes ?? '', transcript)),
      );
      /* Matching on the old notes: if they were cleared meanwhile, they stay cleared. */
      await MatchCompanionMemory.updateOne(
        before ? { ...key, notes: before.notes } : key,
        { $set: { notes: notes.slice(0, 1500), lastAt: new Date() }, $inc: { calls: 1 } },
        { upsert: !before },
      );
    } catch (error) {
      // eslint-disable-next-line no-console
      console.error(`[companion] ${this.id} notes failed: ${(error as Error).message}`);
    }
  }
}

/** Where the browser opens a call: this server directly, or null for the page's own address. */
export const companionSocketUrl = (): string | null =>
  env.companion.publicUrl
    ? `${env.companion.publicUrl.replace(/^http/, 'ws')}${COMPANION_PATH}`
    : null;

/** Deck's own sites; in development, any port on localhost and its subdomains. */
function allowedOrigin(origin: string | undefined): boolean {
  if (!origin) return false;
  if (env.clientOrigins.includes(origin)) return true;
  return !env.isProduction && /^http:\/\/([a-z]+\.)?localhost(:\d+)?$/.test(origin);
}

/** Listens for companion calls on the API's own server. */
export function startCompanions(server: Server): void {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    const path = (req.url ?? '').split('?')[0];
    if (path !== COMPANION_PATH || !allowedOrigin(req.headers.origin)) {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      return;
    }
    sockets.handleUpgrade(req, socket, head, (ws) => {
      /* The pass comes as the first message, so it never lands in a log. */
      const late = setTimeout(() => ws.close(1008), 5_000);
      ws.on('error', () => undefined);
      ws.once('message', (data) => {
        clearTimeout(late);
        const key = data.toString().slice(0, 64);
        const ticket = tickets.get(key);
        tickets.delete(key);
        if (!ticket || ticket.until < Date.now()) return ws.close(1008);
        const call = new CompanionCall(ws, ticket.userId, ticket.companion);
        const before = live.get(ticket.userId);
        live.set(ticket.userId, call);
        void (before?.end('replaced') ?? Promise.resolve())
          .then(() => call.begin())
          .catch(() => call.end('failed'));
      });
    });
  });
}

/** Before a restart: every call ends, and unused time goes back. */
export async function endCompanionCalls(): Promise<void> {
  await Promise.allSettled([...live.values()].map((call) => call.end('restart')));
}
