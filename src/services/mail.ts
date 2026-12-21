import { env } from '../config/env';

/**
 * Sends one email through Brevo's transactional API. No SDK: it is one POST.
 * Without `BREVO_API_KEY` (local development) the email is logged instead,
 * so every flow that sends one still runs end to end.
 */
export interface Mail {
  to: string;
  subject: string;
  text: string;
  html: string;
  /** A one-click unsubscribe address, sent as List-Unsubscribe so mail apps show their own button. */
  unsubscribe?: string;
}

const BREVO_URL = 'https://api.brevo.com/v3/smtp/email';

export async function sendMail(mail: Mail): Promise<boolean> {
  if (!env.brevo.apiKey) {
    console.info(`[mail] (not sent, no BREVO_API_KEY) "${mail.subject}"`);
    return false;
  }
  const response = await fetch(BREVO_URL, {
    method: 'POST',
    headers: {
      'api-key': env.brevo.apiKey,
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify({
      sender: { email: env.brevo.from, name: env.brevo.fromName },
      to: [{ email: mail.to }],
      subject: mail.subject,
      htmlContent: mail.html,
      textContent: mail.text,
      ...(mail.unsubscribe && {
        headers: {
          'List-Unsubscribe': `<${mail.unsubscribe}>`,
          'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
        },
      }),
    }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    console.warn(`[mail] Brevo refused "${mail.subject}": ${response.status}`);
    return false;
  }
  return true;
}
