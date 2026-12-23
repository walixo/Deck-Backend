import WebSocket from 'ws';
import { env } from '../config/env';

/**
 * Deck's line to Google's live voice model: one WebSocket per call, sound in
 * both directions, and the token counts that say what it cost.
 *
 * Only this file knows the model's message format, so changing model or
 * provider means changing one file.
 */

const LIVE_URL =
  'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
const TEXT_URL = 'https://generativelanguage.googleapis.com/v1beta/models';

/**
 * How much of the call the model carries as sound, in tokens (25 a second).
 * Every reply is billed for all of it again, so a long memory in sound costs
 * more than the call brings in. At the first number it is cut back to the
 * second; what was said before that is carried in writing (see `instruct`),
 * at a small fraction of the price.
 */
const CONTEXT = { trigger: 3_500, keep: 1_500 };

/** The one thing a companion can do besides talk. */
const HANG_UP = {
  name: 'end_call',
  description:
    'Ends the call. Use only when the caller has said they are under 18, straight after telling them kindly that Match is for adults.',
};

/** US dollars per million tokens for gemini-live-1, December 2026. */
const PRICE = {
  audioIn: 3,
  audioCached: 0.15,
  textIn: 0.75,
  textCached: 0.0375,
  audioOut: 12,
  textOut: 4.5,
};

export interface LiveUsage {
  audioIn: number;
  textIn: number;
  cached: number;
  audioOut: number;
  textOut: number;
  costUsd: number;
}

export const noUsage = (): LiveUsage => ({
  audioIn: 0,
  textIn: 0,
  cached: 0,
  audioOut: 0,
  textOut: 0,
  costUsd: 0,
});

interface ModalityCount {
  modality?: string;
  tokenCount?: number;
}
interface UsageMetadata {
  promptTokenCount?: number;
  thoughtsTokenCount?: number;
  promptTokensDetails?: ModalityCount[];
  cacheTokensDetails?: ModalityCount[];
  responseTokensDetails?: ModalityCount[];
}
interface ServerMessage {
  setupComplete?: unknown;
  goAway?: unknown;
  toolCall?: { functionCalls?: { name?: string }[] };
  usageMetadata?: UsageMetadata;
  serverContent?: {
    interrupted?: boolean;
    turnComplete?: boolean;
    inputTranscription?: { text?: string };
    outputTranscription?: { text?: string };
    modelTurn?: { parts?: { inlineData?: { data?: string } }[] };
  };
}

const split = (details: ModalityCount[] = []) => {
  let audio = 0;
  let text = 0;
  for (const { modality, tokenCount = 0 } of details) {
    if (modality === 'AUDIO') audio += tokenCount;
    else text += tokenCount;
  }
  return { audio, text };
};

/** Adds one reply's token counts, and what they cost, to a running total. */
export function addUsage(total: LiveUsage, usage: UsageMetadata): void {
  const prompt = split(usage.promptTokensDetails);
  const cached = split(usage.cacheTokensDetails);
  const reply = split(usage.responseTokensDetails);
  /* Without a breakdown, count it all as sound: the dearer reading. */
  if (!usage.promptTokensDetails) prompt.audio = usage.promptTokenCount ?? 0;
  const textOut = reply.text + (usage.thoughtsTokenCount ?? 0);
  total.audioIn += prompt.audio;
  total.textIn += prompt.text;
  total.cached += cached.audio + cached.text;
  total.audioOut += reply.audio;
  total.textOut += textOut;
  total.costUsd +=
    (Math.max(0, prompt.audio - cached.audio) * PRICE.audioIn +
      cached.audio * PRICE.audioCached +
      Math.max(0, prompt.text - cached.text) * PRICE.textIn +
      cached.text * PRICE.textCached +
      reply.audio * PRICE.audioOut +
      textOut * PRICE.textOut) /
    1_000_000;
}

/**
 * Adds the cost of a caption. Google bills these as written words but leaves
 * them out of its token counts, so this is an estimate: four letters a token.
 */
export function addCaption(total: LiveUsage, text: string): void {
  const tokens = text.length / 4;
  total.textOut += tokens;
  total.costUsd += (tokens * PRICE.textOut) / 1_000_000;
}

export interface LiveHandlers {
  onReady: () => void;
  /** 24 kHz, 16-bit mono sound. */
  onAudio: (pcm: Buffer) => void;
  onInterrupted: () => void;
  onTurnEnd: () => void;
  onWords: (who: 'them' | 'companion', text: string) => void;
  onUsage: (usage: UsageMetadata) => void;
  /** The companion chose to end the call, because of the caller's age. */
  onHangUp: () => void;
  /** The line closed or is about to, other than by `close`. */
  onLost: (why: string) => void;
}

export class GeminiLive {
  private readonly socket: WebSocket;
  private closed = false;

  constructor(voice: string, instructions: string, handlers: LiveHandlers) {
    const lost = (why: string) => {
      if (this.closed) return;
      this.close();
      handlers.onLost(why);
    };
    this.socket = new WebSocket(
      `${env.companion.liveUrl || LIVE_URL}?key=${encodeURIComponent(env.companion.apiKey)}`,
      { handshakeTimeout: 10_000 },
    );
    this.socket.on('open', () =>
      this.send({
        setup: {
          model: `models/${env.companion.model}`,
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
          },
          systemInstruction: { parts: [{ text: instructions }] },
          tools: [{ functionDeclarations: [HANG_UP] }],
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          contextWindowCompression: {
            triggerTokens: String(CONTEXT.trigger),
            slidingWindow: { targetTokens: String(CONTEXT.keep) },
          },
        },
      }),
    );
    this.socket.on('message', (raw) => {
      if (this.closed) return;
      let message: ServerMessage;
      try {
        message = JSON.parse(raw.toString()) as ServerMessage;
      } catch {
        return;
      }
      if (message.setupComplete) handlers.onReady();
      if (message.usageMetadata) handlers.onUsage(message.usageMetadata);
      const content = message.serverContent;
      if (content) {
        if (content.interrupted) handlers.onInterrupted();
        if (content.inputTranscription?.text)
          handlers.onWords('them', content.inputTranscription.text);
        if (content.outputTranscription?.text)
          handlers.onWords('companion', content.outputTranscription.text);
        for (const part of content.modelTurn?.parts ?? [])
          if (part.inlineData?.data) handlers.onAudio(Buffer.from(part.inlineData.data, 'base64'));
        if (content.turnComplete) handlers.onTurnEnd();
      }
      if (message.toolCall?.functionCalls?.some((call) => call.name === HANG_UP.name))
        handlers.onHangUp();
      if (message.goAway) lost('the voice service asked to reconnect');
    });
    /* Never the error itself: its URL carries the key. */
    this.socket.on('unexpected-response', (_req, res) => lost(`refused with ${res.statusCode}`));
    this.socket.on('error', () => lost('connection error'));
    this.socket.on('close', (code, reason) =>
      lost(`closed ${code} ${reason.toString().slice(0, 200)}`.trim()),
    );
  }

  private send(message: object): void {
    if (this.socket.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }

  /** 16 kHz, 16-bit mono sound from the caller. */
  hear(pcm: Buffer): void {
    this.send({
      realtimeInput: { audio: { data: pcm.toString('base64'), mimeType: 'audio/pcm;rate=16000' } },
    });
  }

  /** A note to the character, which the caller never hears. */
  note(text: string): void {
    this.send({ realtimeInput: { text: `[${text}]` } });
  }

  /** Replaces what the character was told at the start, mid-call. */
  instruct(instructions: string): void {
    this.send({ contextUpdate: { systemInstruction: { parts: [{ text: instructions }] } } });
  }

  close(): void {
    this.closed = true;
    if (this.socket.readyState === WebSocket.CONNECTING) this.socket.terminate();
    else this.socket.close(1000);
  }
}

const RETRY_MS = [1_000, 4_000, 15_000, 30_000];

/**
 * A plain written answer, for turning a call into notes. Tried again if the
 * service is busy, which it now and then is, taking the models in turn; nobody
 * is waiting on this.
 */
export async function geminiText(prompt: string): Promise<string> {
  const models = env.companion.textModels;
  for (const [attempt, pause] of RETRY_MS.entries()) {
    try {
      return await askText(prompt, models[attempt % models.length]);
    } catch {
      await new Promise((resolve) => setTimeout(resolve, pause));
    }
  }
  return askText(prompt, models[0]);
}

async function askText(prompt: string, model: string): Promise<string> {
  const response = await fetch(`${env.companion.textUrl || TEXT_URL}/${model}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.companion.apiKey },
    body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }] }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`text model answered ${response.status}`);
  const body = (await response.json()) as {
    candidates?: { content?: { parts?: { text?: string }[] } }[];
  };
  return (body.candidates?.[0]?.content?.parts ?? [])
    .map((part) => part.text ?? '')
    .join('')
    .trim();
}
