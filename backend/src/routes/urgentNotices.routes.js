import express from 'express'
import { requireAuth } from '../middleware/authMiddleware.js'
import { listUrgentNotices, snoozeUrgentNotice, URGENT_NOTICE_ID_PATTERN } from '../services/urgentNoticesService.js'

const router = express.Router()

router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store')
  next()
})
router.use(requireAuth)

router.get('/', async (req, res, next) => {
  try {
    const notices = await listUrgentNotices({ user: req.user, license: req.license })
    res.json({ success: true, notices })
  } catch (error) {
    next(error)
  }
})

router.post('/:id/snooze', async (req, res, next) => {
  if (!URGENT_NOTICE_ID_PATTERN.test(req.params.id)) {
    return res.status(400).json({ success: false, error: 'El identificador del aviso no es válido.' })
  }

  try {
    await snoozeUrgentNotice(req.user.userId, req.params.id)
    res.json({ success: true })
  } catch (error) {
    next(error)
  }
})

export default router
