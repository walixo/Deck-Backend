import { Router } from 'express';
import {
  adminOverview,
  createEpisode,
  createShow,
  createSlot,
  createTemplate,
  deleteEpisode,
  deleteShow,
  deleteSlot,
  deleteTemplate,
  getGuide,
  getNow,
  listSlots,
  refreshEpisode,
  runFill,
  updateEpisode,
  updateShow,
  updateTemplate,
} from '../controllers/tv.controller';
import { requireAuth } from '../middleware/auth';
import { requireAdmin } from '../middleware/requireAdmin';
import { validate } from '../middleware/validate';
import { asyncHandler } from '../utils/asyncHandler';
import {
  createEpisodeSchema,
  guideQuerySchema,
  listSlotsQuerySchema,
  showSchema,
  slotSchema,
  templateSchema,
  updateEpisodeSchema,
  updateShowSchema,
} from '../validators/tv.validators';

/*
 * Deck TV. Watching is public and needs no account; everything that changes
 * the channel is staff-only. The Stream webhook is not here — it needs the raw
 * body, so it is mounted in app.ts ahead of the JSON parser.
 */
const router = Router();

router.get('/now', asyncHandler(getNow));
router.get('/guide', validate(guideQuerySchema, 'query'), asyncHandler(getGuide));

const admin = Router();
admin.use(asyncHandler(requireAuth), requireAdmin);

admin.get('/', asyncHandler(adminOverview));

admin.post('/shows', validate(showSchema), asyncHandler(createShow));
admin.patch('/shows/:id', validate(updateShowSchema), asyncHandler(updateShow));
admin.delete('/shows/:id', asyncHandler(deleteShow));

admin.post('/episodes', validate(createEpisodeSchema), asyncHandler(createEpisode));
admin.patch('/episodes/:id', validate(updateEpisodeSchema), asyncHandler(updateEpisode));
admin.post('/episodes/:id/refresh', asyncHandler(refreshEpisode));
admin.delete('/episodes/:id', asyncHandler(deleteEpisode));

admin.post('/templates', validate(templateSchema), asyncHandler(createTemplate));
admin.put('/templates/:id', validate(templateSchema), asyncHandler(updateTemplate));
admin.delete('/templates/:id', asyncHandler(deleteTemplate));

admin.get('/slots', validate(listSlotsQuerySchema, 'query'), asyncHandler(listSlots));
admin.post('/slots', validate(slotSchema), asyncHandler(createSlot));
admin.delete('/slots/:id', asyncHandler(deleteSlot));
admin.post('/schedule/fill', asyncHandler(runFill));

router.use('/admin', admin);

export default router;
