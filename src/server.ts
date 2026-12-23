import { createApp } from './app';
import { connectDatabase, disconnectDatabase } from './config/db';
import { env } from './config/env';
import { checkBachsKey } from './services/bachs';
import { assertSigningKey } from './services/gameIdKeys';
import { loadAgainPairs, loadTalkedCounts } from './services/matchHub';
import { endCompanionCalls, startCompanions } from './services/matchCompanion';
import { startInvites } from './services/matchInvites';
import { startStreaks } from './services/matchStreaks';
import { startBrandRetries } from './services/brandCards';
import { startNights } from './services/matchNights';
import { migratePots } from './services/matchWallet';
import { startMatchMail } from './services/matchMail';
import { startMatchPings } from './services/matchPing';
import { startScheduler, stopScheduler } from './services/scheduler';

/**
 * How long a shutdown may take before the process stops being polite.
 *
 * Platforms send SIGTERM and then SIGKILL a short while later — ten seconds on
 * most, thirty on some. Exiting under our own power inside that window means
 * the logs say why the process stopped; being killed means they say nothing,
 * and a keep-alive connection that never closes is enough to cause it.
 */
const SHUTDOWN_GRACE_MS = 8_000;

async function bootstrap(): Promise<void> {
  await connectDatabase();
  /* Reports a missing or malformed GameID key in the deploy log. */
  assertSigningKey();

  const app = createApp();

  const server = app.listen(env.port, () => {
    // eslint-disable-next-line no-console
    console.log(`[server] Deck API listening on http://localhost:${env.port}`);
  });

  /* Here and only here — not in createApp — so scripts and tests that build
     the app never start sweeping orders or sending transfers by accident. */
  startScheduler();
  startMatchPings();
  startMatchMail();
  startNights();
  startBrandRetries();
  /* Balances from before credit had pots were all paid for. */
  migratePots().catch((error: Error) => {
    // eslint-disable-next-line no-console
    console.error(`[match] could not sort credit into pots: ${error.message}`);
  });
  loadTalkedCounts().catch((error: Error) => {
    // eslint-disable-next-line no-console
    console.error(`[match] could not load who has talked to whom: ${error.message}`);
  });
  loadAgainPairs().catch((error: Error) => {
    // eslint-disable-next-line no-console
    console.error(`[match] could not load who wants to talk again: ${error.message}`);
  });
  startInvites();
  if (env.companion.enabled) startCompanions(server);
  startStreaks();

  /* In the background: a slow provider must not hold up the server starting. */
  void checkBachsKey();

  /*
   * Vault's encryption key, checked at boot rather than at first use.
   *
   * Without it the server starts perfectly happily and every Vault endpoint
   * answers — right up until somebody buys a card, because the key is only
   * reached when a code is sealed or revealed. That puts the failure after the
   * distributor's wallet has already been debited, in front of a customer, on
   * a deployment that looked healthy. Saying so at boot costs one line and
   * moves the discovery to where it belongs.
   *
   * A warning rather than a refusal to start: the rest of Deck does not depend
   * on Vault, and taking the whole API down over one unconfigured product
   * would be the worse failure.
   */
  if (!env.vault.secret) {
    // eslint-disable-next-line no-console
    console.warn(
      '[vault] VAULT_SECRET is not set — card codes cannot be issued or read. ' +
        'Vault will accept orders and then fail when it mints. Set it before going live, ' +
        'and back it up with the database: losing it makes every issued code unreadable.',
    );
  }

  let closing = false;

  const shutdown = (signal: string): void => {
    /* A platform that has already sent SIGTERM will often send it again while
       it waits. Running the teardown twice closes a connection that is already
       closing and throws on the way out. */
    if (closing) return;
    closing = true;
    stopScheduler();

    // eslint-disable-next-line no-console
    console.log(`\n[server] ${signal} received, shutting down`);

    /* Unref'd, so this timer is not itself a reason for the process to stay
       alive — it only fires if something else is holding the loop open. */
    const forced = setTimeout(() => {
      // eslint-disable-next-line no-console
      console.error('[server] shutdown timed out, exiting anyway');
      process.exit(1);
    }, SHUTDOWN_GRACE_MS);
    forced.unref();

    /* AI calls hold a connection open and hold credit: both are let go first. */
    const companions = endCompanionCalls();

    server.close(() => {
      /*
       * Mongo last, and actually closed.
       *
       * Every script in this codebase disconnects when it finishes and the
       * server was the one thing that did not — it dropped the socket instead,
       * which Atlas logs as an error on its side and which gives an in-flight
       * write no chance to land. Closing the HTTP server first means no new
       * request can arrive to need the connection we are about to end.
       */
      void companions
        .then(disconnectDatabase)
        .catch(() => undefined)
        .finally(() => process.exit(0));
    });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

bootstrap().catch((error) => {
  // eslint-disable-next-line no-console
  console.error('[server] failed to start:', error);
  process.exit(1);
});
