import {
  buyBrandCard,
  listBrandCards,
  verifyBrandCard,
} from '../controllers/matchBrandCards.controller';
import {
  buyGiftCard,
  listGiftCards,
  redeemGiftCard,
  verifyGiftCard,
} from '../controllers/matchGiftCards.controller';
import {
  acceptDate,
  cancelDate,
  listDates,
  proposeDate,
  wantDate,
} from '../controllers/matchDates.controller';
import {
  forgetMe,
  listCompanions,
  startCompanionCall,
} from '../controllers/matchCompanion.controller';
import { listNotices, seeNotices } from '../controllers/matchNotices.controller';
import { Router, type Request } from 'express';
import {
  again,
  answerRing,
  callQuality,
  connected,
  invite,
  nextPrompt,
  recap,
  iceServers,
  keepTalking,
  createMe,
  declineRing,
  extend,
  getMe,
  hangUpRing,
  joinQueue,
  leaveCall,
  leaveQueue,
  matches,
  online,
  report,
  requestSection,
  ring,
  share,
  stopPaying,
  signal,
  emailOff,
  stream,
  subscribePush,
  unsubscribePush,
  updateMe,
} from '../controllers/match.controller';
import {
  buyPlus,
  createTopup,
  getSpending,
  getWallet,
  joinNight,
  sendGift,
  startVerification,
  submitVerification,
  verifyTopup,
} from '../controllers/matchWallet.controller';
import {
  createPost,
  createReply,
  deleteOwnPost,
  joinZone,
  leaveZone,
  listZones,
  markRead,
  readPost,
  relate,
  replies,
  reportPost,
  unrelate,
  zoneFeed,
} from '../controllers/matchZones.controller';
import { requireAuth } from '../middleware/auth';
import { rateLimit } from '../middleware/rateLimit';
import { validate } from '../middleware/validate';
import { asyncHandler } from '../utils/asyncHandler';
import {
  createMatchProfileSchema,
  matchDatePlanSchema,
  matchNoticesSeenSchema,
  matchBrandBuySchema,
  matchGiftCardSchema,
  matchGiftSchema,
  matchQualitySchema,
  matchRedeemSchema,
  matchPushSchema,
  matchQueueSchema,
  matchReportSchema,
  matchSectionRequestSchema,
  matchSignalSchema,
  matchTopupSchema,
  matchVerificationSchema,
  matchZonePostSchema,
  matchZoneReadSchema,
  updateMatchProfileSchema,
} from '../validators/match.validators';

/** Match — `/api/match`. Everything but the online count needs an account. */
const router = Router();
const auth = asyncHandler(requireAuth);

/* Generous for a person skipping through calls; tight for a script. */
const queueLimiter = rateLimit({ windowMs: 60_000, max: 30, message: 'Slow down a little' });
/* A call's set-up is a burst of network candidates. */
const signalLimiter = rateLimit({ windowMs: 60_000, max: 240 });
const reportLimiter = rateLimit({ windowMs: 60 * 60_000, max: 20 });
/*
 * Spending and top-ups: plenty for a person, little for a script. Counted per
 * account (it runs after sign-in), since many people share one mobile IP.
 */
const moneyLimiter = rateLimit({
  windowMs: 60_000,
  max: 30,
  message: 'Slow down a little',
  key: (req) => (req.user ? `user:${String(req.user._id)}` : undefined),
});

router.get('/online', online);
router.get('/me', auth, asyncHandler(getMe));
router.post('/me', auth, validate(createMatchProfileSchema), asyncHandler(createMe));
router.patch('/me', auth, validate(updateMatchProfileSchema), asyncHandler(updateMe));
router.post(
  '/me/section-request',
  reportLimiter,
  auth,
  validate(matchSectionRequestSchema),
  asyncHandler(requestSection),
);
router.post('/push', auth, validate(matchPushSchema), asyncHandler(subscribePush));
router.delete('/push', auth, asyncHandler(unsubscribePush));
router.get('/matches', auth, asyncHandler(matches));
/* Calling back someone you swapped with, by Match handle. */
router.post('/matches/:callId/ring', queueLimiter, auth, asyncHandler(ring));
router.post('/rings/:ringId/answer', auth, answerRing);
router.post('/rings/:ringId/decline', auth, declineRing);
router.delete('/rings/:ringId', auth, hangUpRing);
/* "Go on a date": both tap after a call, then plan it together. */
router.post('/calls/:callId/date', queueLimiter, auth, asyncHandler(wantDate));
router.get('/dates', auth, asyncHandler(listDates));
router.post(
  '/dates/:dateId/plan',
  queueLimiter,
  auth,
  validate(matchDatePlanSchema),
  asyncHandler(proposeDate),
);
router.post('/dates/:dateId/accept', queueLimiter, auth, asyncHandler(acceptDate));
router.post('/dates/:dateId/cancel', queueLimiter, auth, asyncHandler(cancelDate));
/* The bell: what happened while they were away. */
router.get('/notices', auth, asyncHandler(listNotices));
router.post('/notices/seen', auth, validate(matchNoticesSeenSchema), asyncHandler(seeNotices));
router.get('/stream', auth, asyncHandler(stream));
/* The unsubscribe link in Match emails: signed, so no sign-in. POST is mail apps' one-click button. */
router.get('/email/off', queueLimiter, asyncHandler(emailOff));
router.post('/email/off', queueLimiter, asyncHandler(emailOff));
router.post('/queue', queueLimiter, auth, validate(matchQueueSchema), asyncHandler(joinQueue));
router.delete('/queue', auth, leaveQueue);
router.post('/calls/:callId/signal', signalLimiter, auth, validate(matchSignalSchema), signal);
/* Asked for before joining the line; the relay's credentials are short-lived. */
const iceLimiter = rateLimit({
  windowMs: 60_000,
  max: 20,
  key: (req) => (req.user ? `user:${String(req.user._id)}` : undefined),
});
router.get('/ice', auth, iceLimiter, asyncHandler(iceServers));
router.post('/calls/:callId/connected', auth, connected);
router.post('/calls/:callId/extend', auth, extend);
router.post('/calls/:callId/pay', auth, moneyLimiter, asyncHandler(keepTalking));
router.delete('/calls/:callId/pay', auth, asyncHandler(stopPaying));
router.post(
  '/calls/:callId/gift',
  auth,
  moneyLimiter,
  validate(matchGiftSchema),
  asyncHandler(sendGift),
);
/* Sent after every call, so counted per account, generously. */
const qualityLimiter = rateLimit({
  windowMs: 60 * 60_000,
  max: 120,
  key: (req) => (req.user ? `user:${String(req.user._id)}` : undefined),
});
router.post(
  '/calls/:callId/quality',
  auth,
  qualityLimiter,
  validate(matchQualitySchema),
  asyncHandler(callQuality),
);
router.post('/calls/:callId/leave', auth, leaveCall);
router.post('/calls/:callId/prompt', queueLimiter, auth, nextPrompt);
router.post('/calls/:callId/again', queueLimiter, auth, again);
router.get('/invite', auth, asyncHandler(invite));
router.get('/recap', auth, asyncHandler(recap));
router.post('/calls/:callId/share', auth, asyncHandler(share));
router.post(
  '/calls/:callId/report',
  reportLimiter,
  auth,
  validate(matchReportSchema),
  asyncHandler(report),
);

/* Zones. Posting is counted per account; reading and tapping are looser. */
const perAccount = (req: Request) => (req.user ? `user:${String(req.user._id)}` : undefined);
const postLimiter = rateLimit({
  windowMs: 60 * 60_000,
  max: 12,
  message: 'That’s a lot of posts — take a short break',
  key: perAccount,
});
const replyLimiter = rateLimit({
  windowMs: 10 * 60_000,
  max: 40,
  message: 'Slow down a little',
  key: perAccount,
});
const tapLimiter = rateLimit({ windowMs: 60_000, max: 120, key: perAccount });
router.get('/zones', auth, asyncHandler(listZones));
router.get('/zones/feed', auth, asyncHandler(zoneFeed));
router.post('/zones/read', auth, tapLimiter, validate(matchZoneReadSchema), asyncHandler(markRead));
router.post('/zones/:zone/join', auth, tapLimiter, asyncHandler(joinZone));
router.delete('/zones/:zone/join', auth, tapLimiter, asyncHandler(leaveZone));
router.post(
  '/zones/:zone/posts',
  auth,
  postLimiter,
  validate(matchZonePostSchema),
  asyncHandler(createPost),
);
router.get('/zones/posts/:postId/replies', auth, asyncHandler(replies));
router.post(
  '/zones/posts/:postId/replies',
  auth,
  replyLimiter,
  validate(matchZonePostSchema),
  asyncHandler(createReply),
);
router.post('/zones/posts/:postId/read', auth, tapLimiter, asyncHandler(readPost));
router.post('/zones/posts/:postId/relate', auth, tapLimiter, asyncHandler(relate));
router.delete('/zones/posts/:postId/relate', auth, tapLimiter, asyncHandler(unrelate));
router.post(
  '/zones/posts/:postId/report',
  auth,
  reportLimiter,
  validate(matchReportSchema),
  asyncHandler(reportPost),
);
router.delete('/zones/posts/:postId', auth, tapLimiter, asyncHandler(deleteOwnPost));

/* AI companions. The call itself is a WebSocket, in services/matchCompanion.ts. */
router.get('/companions', auth, asyncHandler(listCompanions));
router.post('/companions/:companion/calls', auth, moneyLimiter, asyncHandler(startCompanionCall));
router.delete('/companions/:companion/memory', auth, tapLimiter, asyncHandler(forgetMe));

/* The wallet. */
router.get('/wallet', auth, asyncHandler(getWallet));
/* Where their credit went: this month, last month or the past 7 days. */
router.get('/wallet/spending', auth, asyncHandler(getSpending));
router.post(
  '/wallet/topups',
  auth,
  moneyLimiter,
  validate(matchTopupSchema),
  asyncHandler(createTopup),
);
router.post('/wallet/topups/:reference/verify', auth, asyncHandler(verifyTopup));
router.post('/plus', auth, moneyLimiter, asyncHandler(buyPlus));
router.post('/night/entry', auth, moneyLimiter, asyncHandler(joinNight));
router.post('/verification/start', auth, moneyLimiter, asyncHandler(startVerification));
router.post(
  '/verification',
  auth,
  moneyLimiter,
  validate(matchVerificationSchema),
  asyncHandler(submitVerification),
);

/* Gift cards. Redeeming is held to a few tries, so codes can't be guessed. */
const redeemLimiter = rateLimit({
  windowMs: 15 * 60_000,
  max: 10,
  message: 'Too many tries — wait a few minutes and check the code',
  key: (req) => (req.user ? `user:${String(req.user._id)}` : undefined),
});
router.get('/giftcards', auth, asyncHandler(listGiftCards));
router.post(
  '/giftcards',
  auth,
  moneyLimiter,
  validate(matchGiftCardSchema),
  asyncHandler(buyGiftCard),
);
router.post('/giftcards/:reference/verify', auth, asyncHandler(verifyGiftCard));
router.post(
  '/giftcards/redeem',
  auth,
  redeemLimiter,
  validate(matchRedeemSchema),
  asyncHandler(redeemGiftCard),
);

/* Other brands' gift cards, through Reloadly. */
router.get('/brand-cards', auth, asyncHandler(listBrandCards));
router.post(
  '/brand-cards',
  auth,
  moneyLimiter,
  validate(matchBrandBuySchema),
  asyncHandler(buyBrandCard),
);
router.post('/brand-cards/:reference/verify', auth, asyncHandler(verifyBrandCard));

export default router;
