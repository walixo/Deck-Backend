import crypto from 'node:crypto';
import { env } from '../config/env';
import { ApiError } from '../utils/ApiError';

/**
 * Cloudflare Stream — where Deck TV's video lives.
 *
 * Stream takes an upload, encodes it into an adaptive HLS ladder and serves it
 * from Cloudflare's edge, so this server never handles a byte of video. All it
 * does is ask for upload URLs, read back each video's state, and delete videos
 * that staff remove.
 *
 * Uploads go straight from the staff member's browser to Cloudflare over tus
 * (resumable, chunked), because episodes are gigabytes and Render's request
 * limits are not. This server only mints the one-time upload URL.
 */

const cfg = env.cloudflareStream;

export const streamConfigured = (): boolean => Boolean(cfg.accountId && cfg.apiToken);

function base(): string {
  if (!streamConfigured()) {
    throw new ApiError(
      503,
      'Cloudflare Stream is not configured. Set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_STREAM_API_TOKEN.',
    );
  }
  return `${cfg.apiUrl}/accounts/${encodeURIComponent(cfg.accountId)}/stream`;
}

interface CloudflareEnvelope<T> {
  success: boolean;
  result: T;
  errors?: { code: number; message: string }[];
}

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(`${base()}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${cfg.apiToken}`,
      'Content-Type': 'application/json',
      ...init.headers,
    },
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await response.json().catch(() => null)) as CloudflareEnvelope<T> | null;
  if (!response.ok || !body?.success) {
    const reason = body?.errors?.map((e) => e.message).join('; ') || `HTTP ${response.status}`;
    throw new ApiError(502, `Cloudflare Stream refused the request: ${reason}`);
  }
  return body.result;
}

/** tus wants each metadata value base64-encoded, pairs comma-separated. */
const tusMetadata = (pairs: Record<string, string>): string =>
  Object.entries(pairs)
    .map(([key, value]) => `${key} ${Buffer.from(value).toString('base64')}`)
    .join(',');

/**
 * A one-time tus upload URL for a file of `lengthBytes`.
 *
 * Stream's "direct creator upload" over tus: the browser PATCHes chunks to the
 * returned URL with no credentials of ours. The video's uid comes back in a
 * response header, so the episode can be recorded before a byte is sent.
 */
export async function createTusUpload(input: {
  lengthBytes: number;
  name: string;
  maxDurationSeconds: number;
}): Promise<{ uploadUrl: string; uid: string }> {
  const response = await fetch(`${base()}?direct_user=true`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cfg.apiToken}`,
      'Tus-Resumable': '1.0.0',
      'Upload-Length': String(input.lengthBytes),
      'Upload-Metadata': tusMetadata({
        name: input.name,
        maxdurationseconds: String(input.maxDurationSeconds),
      }),
    },
    signal: AbortSignal.timeout(15_000),
  });
  const uploadUrl = response.headers.get('location');
  const uid = response.headers.get('stream-media-id');
  if (!response.ok || !uploadUrl || !uid) {
    const text = await response.text().catch(() => '');
    throw new ApiError(
      502,
      `Cloudflare Stream did not open an upload (HTTP ${response.status}) ${text}`.trim(),
    );
  }
  return { uploadUrl, uid };
}

/** Asks Stream to fetch a video from a public URL itself. */
export async function copyFromUrl(url: string, name: string): Promise<{ uid: string }> {
  const result = await call<{ uid: string }>('/copy', {
    method: 'POST',
    body: JSON.stringify({ url, meta: { name } }),
  });
  return { uid: result.uid };
}

export interface StreamVideo {
  /** `uploading` until every byte has arrived; then Stream encodes it. */
  state: 'uploading' | 'processing' | 'ready' | 'error';
  durationSec: number;
  hlsUrl: string;
  thumbnailUrl: string;
  error: string;
}

interface RawVideo {
  readyToStream: boolean;
  duration: number;
  thumbnail?: string;
  playback?: { hls?: string };
  status?: { state?: string; errorReasonText?: string; errReasonText?: string };
}

function readVideo(raw: RawVideo): StreamVideo {
  const failed = raw.status?.state === 'error';
  return {
    state: failed
      ? 'error'
      : raw.readyToStream
        ? 'ready'
        : raw.status?.state === 'pendingupload'
          ? 'uploading'
          : 'processing',
    /* -1 until Stream has read the file. */
    durationSec: raw.duration > 0 ? raw.duration : 0,
    hlsUrl: raw.playback?.hls ?? '',
    thumbnailUrl: raw.thumbnail ?? '',
    error: failed
      ? raw.status?.errorReasonText || raw.status?.errReasonText || 'Encoding failed'
      : '',
  };
}

export async function getVideo(uid: string): Promise<StreamVideo> {
  return readVideo(await call<RawVideo>(`/${encodeURIComponent(uid)}`));
}

/** The webhook carries the same video object the API returns. */
export const readWebhookVideo = (body: unknown): (StreamVideo & { uid: string }) | null => {
  const raw = body as RawVideo & { uid?: string };
  return raw && typeof raw.uid === 'string' ? { uid: raw.uid, ...readVideo(raw) } : null;
};

/** Deletes a video. A video that is already gone counts as deleted. */
export async function deleteVideo(uid: string): Promise<void> {
  const response = await fetch(`${base()}/${encodeURIComponent(uid)}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${cfg.apiToken}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok && response.status !== 404) {
    throw new ApiError(
      502,
      `Cloudflare Stream would not delete the video (HTTP ${response.status})`,
    );
  }
}

/**
 * Checks Stream's `Webhook-Signature: time=…,sig1=…` header.
 *
 * sig1 is an HMAC-SHA256 of `"{time}.{raw body}"` with the secret Cloudflare
 * returned when the webhook was registered. Anything older than five minutes
 * is refused, so a captured request cannot be replayed later.
 */
export function verifyWebhook(rawBody: Buffer, header: string | undefined): boolean {
  if (!cfg.webhookSecret || !header) return false;
  const parts = Object.fromEntries(
    header.split(',').map((part) => {
      const at = part.indexOf('=');
      return [part.slice(0, at).trim(), part.slice(at + 1).trim()];
    }),
  );
  const time = Number(parts.time);
  if (!Number.isFinite(time) || Math.abs(Date.now() / 1000 - time) > 300) return false;
  const expected = crypto
    .createHmac('sha256', cfg.webhookSecret)
    .update(`${parts.time}.${rawBody.toString('utf8')}`)
    .digest('hex');
  const given = String(parts.sig1 ?? '');
  return (
    given.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected))
  );
}
