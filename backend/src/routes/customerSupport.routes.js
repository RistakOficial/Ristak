import express from 'express'
import { rateLimit } from 'express-rate-limit'
import { requireAuth } from '../middleware/authMiddleware.js'
import {
  fetchCentralSupportConfig,
  fetchCentralSupportThread,
  postCentralSupportMessage
} from '../services/licenseService.js'

const router = express.Router()
const MESSAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const PHONE_NUMBER = /^\+[1-9]\d{7,14}$/
const THREAD_CURSOR = /^[A-Za-z0-9_-]{1,160}$/
const MAX_MESSAGE_LENGTH = 4_000

router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store')
  next()
})
router.use(requireAuth)

function actorFromSession(user) {
  return {
    actorId: String(user.userId),
    actorName: user.username || user.email || '',
    actorEmail: user.email || ''
  }
}

function supportMessage(message) {
  if (typeof message?.id !== 'string' || typeof message?.text !== 'string' ||
      !['customer', 'support'].includes(message.direction) ||
      typeof message.createdAt !== 'string' || !Number.isFinite(Date.parse(message.createdAt))) return null
  return {
    id: message.id,
    direction: message.direction,
    text: message.text,
    createdAt: message.createdAt
  }
}

function centralFailure(res, error) {
  if (error?.status === 429) {
    return res.status(429).json({ error: 'Espera un momento antes de volver a intentar.' })
  }
  return res.status(503).json({ error: 'No pudimos conectar con el chat de soporte. Intenta de nuevo en unos minutos.' })
}

router.get('/config', async (req, res) => {
  const supportSession = req.user.supportAccess === true
  const unavailable = { enabled: false, whatsappNumber: null, ...(supportSession ? { reason: 'support_session' } : {}) }
  try {
    const config = await fetchCentralSupportConfig()
    res.json({
      ...unavailable,
      enabled: !supportSession && config.enabled === true,
      whatsappNumber: PHONE_NUMBER.test(config.whatsappNumber || '') ? config.whatsappNumber : null
    })
  } catch (error) {
    if (supportSession || error?.status === 404) return res.json(unavailable)
    return centralFailure(res, error)
  }
})

router.use((req, res, next) => {
  // El administrador de soporte entra con la identidad local del cliente.
  // Puede consultar el contacto público, pero no leer ni escribir su hilo.
  if (req.user.supportAccess === true) return res.status(403).json({ error: 'El chat de soporte requiere tu sesión de cliente.' })
  next()
})

router.get('/thread', async (req, res) => {
  const { before } = req.query
  if (before !== undefined && (typeof before !== 'string' || !THREAD_CURSOR.test(before))) {
    return res.status(400).json({ error: 'No se pudo abrir esa página del historial.' })
  }
  try {
    const thread = await fetchCentralSupportThread(actorFromSession(req.user), before)
    if (!Array.isArray(thread.messages)) return centralFailure(res)
    res.json({
      messages: thread.messages.map(supportMessage).filter(Boolean),
      nextCursor: typeof thread.nextCursor === 'string' && THREAD_CURSOR.test(thread.nextCursor)
        ? thread.nextCursor
        : null
    })
  } catch (error) {
    if (error?.status === 400 && before) return res.status(400).json({ error: 'No se pudo abrir esa página del historial.' })
    return centralFailure(res, error)
  }
})

const limitSupportMessages = rateLimit({
  windowMs: 60_000,
  limit: 15,
  keyGenerator: req => String(req.user.userId),
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: { error: 'Espera un momento antes de volver a enviar.' }
})

router.post('/messages', limitSupportMessages, async (req, res) => {
  const { messageId, text } = req.body || {}
  const content = typeof text === 'string' ? text.trim() : ''
  if (typeof messageId !== 'string' || !MESSAGE_ID.test(messageId) || !content || content.length > MAX_MESSAGE_LENGTH) {
    return res.status(400).json({ error: 'Escribe un mensaje de hasta 4,000 caracteres.' })
  }

  try {
    const result = await postCentralSupportMessage(actorFromSession(req.user), { messageId, text: content })
    const message = supportMessage(result.message)
    if (!message) return centralFailure(res)
    res.json({ message })
  } catch (error) {
    return centralFailure(res, error)
  }
})

export default router
