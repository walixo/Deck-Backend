import {
  adminBrandCards,
  refundBrandOrder,
  retryBrandOrder,
  syncBrandCards,
  updateBrandProduct,
} from '../controllers/matchBrandCards.controller';
import { updateSite } from '../controllers/site.controller';
import { siteSettingsSchema } from '../validators/site.validators';
import {
  issueMatchGiftCards,
  listMatchGiftCards,
  matchGiftCardBatch,
  voidMatchGiftCard,
} from '../controllers/matchGiftCardsAdmin.controller';
import { Router } from 'express';
import {
  getOverview,
  getProxyDiagnostics,
  listAllOrders,
  listAuditEvents,
  listUsers,
  updateOrderStatus,
  updateUserRole,
  setUserVerified,
} from '../controllers/admin.controller';
import { getInsights } from '../controllers/adminInsights.controller';
import { createCategory, deleteCategory, updateCategory } from '../controllers/category.controller';
import { listFundraiseApplications, reviewFundraise } from '../controllers/fundraise.controller';
import {
  listAcquisitionApplications,
  reviewAcquisition,
} from '../controllers/acquisition.controller';
import { listCustomQueue, reviewCustomDesign } from '../controllers/custom.controller';
import { rescheduleItem, setFutureGen } from '../controllers/item.controller';
import { createPost, deletePost, listAllPosts, updatePost } from '../controllers/post.controller';
import { listAllGames, reviewGame } from '../controllers/game.controller';
import {
  declineMatchSection,
  dismissMatchReports,
  approveMatchVerification,
  declineMatchVerification,
  deleteMatchNight,
  listMatchNights,
  listMatchVerifications,
  clearMatchAiBlock,
  matchAiBlocks,
  matchReports,
  matchQuality,
  matchRevenue,
  matchSectionRequests,
  matchStats,
  removeZonePost,
  saveMatchNight,
  pauseMatchUser,
  setMatchSection,
  unpauseMatchUser,
} from '../controllers/matchAdmin.controller';
import {
  matchBrandProductSchema,
  matchGiftCardIssueSchema,
  matchNightSchema,
  matchPauseSchema,
  matchSectionSchema,
  matchVerificationDecisionSchema,
} from '../validators/match.validators';
import { requireAuth } from '../middleware/auth';
import { requireAdmin } from '../middleware/requireAdmin';
import {
  listIssuersForReview,
  listPartnersForReview,
  reviewIssuer,
  reviewPartner,
} from '../controllers/vault.controller';
import { reviewIssuerSchema } from '../validators/vault.validators';
import { listAgentGamesForReview, reviewAgentGame } from '../controllers/agentGame.controller';
import { reviewAgentGameSchema } from '../validators/agentGame.validators';
import { validate } from '../middleware/validate';
import { asyncHandler } from '../utils/asyncHandler';
import {
  listAuditSchema,
  listOrdersSchema,
  listUsersSchema,
  updateOrderStatusSchema,
  updateRoleSchema,
  verifyUserSchema,
} from '../validators/admin.validators';
import { createCategorySchema, updateCategorySchema } from '../validators/category.validators';
import { reviewFundraiseSchema } from '../validators/fundraise.validators';
import { reviewAcquisitionSchema } from '../validators/acquisition.validators';
import { reviewCustomDesignSchema } from '../validators/custom.validators';
import { rescheduleItemSchema, setFutureGenSchema } from '../validators/item.validators';
import { createPostSchema, updatePostSchema } from '../validators/post.validators';
import { reviewGameSchema } from '../validators/game.validators';
import {
  createCandidate,
  listCandidates,
  listListingRequests,
  publishImport,
  rejectImport,
  resolveListingRequest,
  searchFounders,
  updateCandidate,
} from '../controllers/import.controller';
import {
  candidateSchema,
  rejectCandidateSchema,
  resolveListingRequestSchema,
  updateCandidateSchema,
} from '../validators/import.validators';

const router = Router();

/* One gate for the whole surface. Every route below is staff-only, and saying
   so once is harder to get wrong than repeating it per handler. */
router.use(asyncHandler(requireAuth), requireAdmin);

router.get('/overview', asyncHandler(getOverview));
router.get('/insights', asyncHandler(getInsights));

/* Vault: the gate on the supply side. An issuer is not sellable to
   distributors until somebody here approves it. */
router.get('/vault/issuers', asyncHandler(listIssuersForReview));
router.patch('/vault/issuers/:id', validate(reviewIssuerSchema), asyncHandler(reviewIssuer));
router.get('/vault/partners', asyncHandler(listPartnersForReview));
router.patch('/vault/partners/:id', asyncHandler(reviewPartner));

router.get('/users', validate(listUsersSchema, 'query'), asyncHandler(listUsers));
router.patch('/users/:id/role', validate(updateRoleSchema), asyncHandler(updateUserRole));
router.patch('/users/:id/verify', validate(verifyUserSchema), asyncHandler(setUserVerified));

router.get('/orders', validate(listOrdersSchema, 'query'), asyncHandler(listAllOrders));
router.patch(
  '/orders/:reference/status',
  validate(updateOrderStatusSchema),
  asyncHandler(updateOrderStatus),
);

/* Lives here rather than on /api/items because it is not an edit: it decides
   which daily board a launch competes on, and can rewrite a finished one. */
router.patch('/items/:id/schedule', validate(rescheduleItemSchema), asyncHandler(rescheduleItem));

/* Future Gen membership. Staff-curated for the same reason fundraises are
   staff-approved: the page ends in strangers sending money to teenagers. */
router.patch('/items/:id/future-gen', validate(setFutureGenSchema), asyncHandler(setFutureGen));

/* Categories are staff-managed: they decide the shape of the whole board, and
   a slug typo becomes a broken filter URL for everyone. */
router.post('/categories', validate(createCategorySchema), asyncHandler(createCategory));
router.patch('/categories/:id', validate(updateCategorySchema), asyncHandler(updateCategory));
router.delete('/categories/:id', asyncHandler(deleteCategory));

/* Acquisitions: the queue, and the yes/no on each. Approving one puts Deck's
   name beside somebody's asking price, so it is reviewed like a fundraise. */
router.get('/acquisitions', asyncHandler(listAcquisitionApplications));
router.patch(
  '/acquisitions/:slug',
  validate(reviewAcquisitionSchema),
  asyncHandler(reviewAcquisition),
);

/* Custom prints. The one review that ends with a parcel in the post carrying
   Deck's return address, so it is gated and audited like the money ones. */
/* Imported listings: the staging queue, founder lookup, and the requests the
   public sends about listings Deck made. See controllers/import.controller. */
router.get('/imports', asyncHandler(listCandidates));
router.post('/imports', validate(candidateSchema), asyncHandler(createCandidate));
router.patch('/imports/:id', validate(updateCandidateSchema), asyncHandler(updateCandidate));
router.post('/imports/:id/publish', asyncHandler(publishImport));
router.post('/imports/:id/reject', validate(rejectCandidateSchema), asyncHandler(rejectImport));
router.get('/founders', asyncHandler(searchFounders));
router.get('/listing-requests', asyncHandler(listListingRequests));
router.patch(
  '/listing-requests/:id',
  validate(resolveListingRequestSchema),
  asyncHandler(resolveListingRequest),
);

router.get('/custom', asyncHandler(listCustomQueue));
router.patch(
  '/custom/:reference',
  validate(reviewCustomDesignSchema),
  asyncHandler(reviewCustomDesign),
);

router.get('/fundraises', asyncHandler(listFundraiseApplications));
router.patch('/fundraises/:slug', validate(reviewFundraiseSchema), asyncHandler(reviewFundraise));

/* The arcade's review queue. Approving a game puts somebody else's page one
   click from Deck's, so it goes through the same gate as everything else that
   leaves the building. */
router.get('/games', asyncHandler(listAllGames));
router.get('/agent-games', asyncHandler(listAgentGamesForReview));
router.patch(
  '/agent-games/:slug/review',
  validate(reviewAgentGameSchema),
  asyncHandler(reviewAgentGame),
);
router.patch('/games/:id/review', validate(reviewGameSchema), asyncHandler(reviewGame));

/* Match: the numbers, reports and section requests. */
router.get('/match/stats', asyncHandler(matchStats));
router.get('/match/reports', asyncHandler(matchReports));
router.get('/match/section-requests', asyncHandler(matchSectionRequests));
router.post(
  '/match/people/:userId/pause',
  validate(matchPauseSchema),
  asyncHandler(pauseMatchUser),
);
router.post('/match/people/:userId/unpause', asyncHandler(unpauseMatchUser));
router.delete('/match/zone-posts/:postId', asyncHandler(removeZonePost));
router.post('/match/people/:userId/dismiss', asyncHandler(dismissMatchReports));
router.patch(
  '/match/people/:userId/section',
  validate(matchSectionSchema),
  asyncHandler(setMatchSection),
);
router.delete('/match/people/:userId/section-request', asyncHandler(declineMatchSection));
router.put('/site', validate(siteSettingsSchema), asyncHandler(updateSite));
router.get('/match/ai-blocks', asyncHandler(matchAiBlocks));
router.delete('/match/people/:userId/ai-block', asyncHandler(clearMatchAiBlock));

router.get('/match/quality', asyncHandler(matchQuality));
router.get('/match/brand-cards', asyncHandler(adminBrandCards));
router.post('/match/brand-cards/sync', asyncHandler(syncBrandCards));
router.patch(
  '/match/brand-cards/:productId',
  validate(matchBrandProductSchema),
  asyncHandler(updateBrandProduct),
);
router.post('/match/brand-cards/orders/:reference/retry', asyncHandler(retryBrandOrder));
router.post('/match/brand-cards/orders/:reference/refund', asyncHandler(refundBrandOrder));
router.get('/match/revenue', asyncHandler(matchRevenue));
router.get('/match/nights', asyncHandler(listMatchNights));
router.put('/match/nights', validate(matchNightSchema), asyncHandler(saveMatchNight));
router.delete('/match/nights/:day', asyncHandler(deleteMatchNight));
router.get('/match/giftcards', asyncHandler(listMatchGiftCards));
router.get('/match/giftcards/batch', asyncHandler(matchGiftCardBatch));
router.post(
  '/match/giftcards/issue',
  validate(matchGiftCardIssueSchema),
  asyncHandler(issueMatchGiftCards),
);
router.post('/match/giftcards/:reference/void', asyncHandler(voidMatchGiftCard));
router.get('/match/verifications', asyncHandler(listMatchVerifications));
router.post('/match/verifications/:id/approve', asyncHandler(approveMatchVerification));
router.post(
  '/match/verifications/:id/decline',
  validate(matchVerificationDecisionSchema),
  asyncHandler(declineMatchVerification),
);

router.get('/posts', asyncHandler(listAllPosts));
router.post('/posts', validate(createPostSchema), asyncHandler(createPost));
router.patch('/posts/:id', validate(updatePostSchema), asyncHandler(updatePost));
router.delete('/posts/:id', asyncHandler(deletePost));

/* Read-only, deliberately. There is no route to amend the trail, and the model
   refuses it even if one were added by mistake. */
router.get('/audit', validate(listAuditSchema, 'query'), asyncHandler(listAuditEvents));

/* Infrastructure, not content: answers "is TRUST_PROXY set to the right number
   on this host, through this route". See the controller for why that cannot be
   worked out from a config file. */
router.get('/diagnostics/proxy', getProxyDiagnostics);

export default router;
