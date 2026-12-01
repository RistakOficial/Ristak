import { DateTime } from 'luxon'
import { db } from '../config/database.js'
import { parseStoredUtcDateTime } from '../utils/dateUtils.js'
import { logger } from '../utils/logger.js'
import { hasUserAccess } from '../utils/userAccess.js'
import { fetchCentralUrgentNotices, hasFeature, hasModuleFeature, isLicenseEnforced } from './licenseService.js'
import { noticeRecoveryReaders } from './urgentNoticeRecovery.js'

const FRESH_MS = 60_000
const STALE_MS = 10 * FRESH_MS
const RETRY_MS = 30_000
const ACTION_ACCESS = {
  whatsapp_qr: { modules: ['settings_whatsapp'], features: ['whatsapp'] },
  whatsapp_api: { modules: ['settings_whatsapp'], features: ['whatsapp', 'whatsapp_api'] },
  facebook: { modules: ['campaigns'], features: ['meta_ads'] },
  google_calendar: { modules: ['settings_calendars', 'appointments'], features: ['google_calendar'] },
  ai: { modules: ['ai_agent'], features: ['conversational_ai'] }
}

export const URGENT_NOTICE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function normalizeNotices(data) {
  if (!Array.isArray(data?.urgent_notices)) throw new Error('Respuesta inválida de avisos urgentes')

  const notices = new Map()
  for (const notice of data.urgent_notices) {
    if (typeof notice?.id !== 'string' || !URGENT_NOTICE_ID_PATTERN.test(notice.id)) continue
    if (notice.action !== 'info' && !Object.hasOwn(ACTION_ACCESS, notice.action)) continue
    if (typeof notice.title !== 'string' || !notice.title.trim() ||
      typeof notice.message !== 'string' || !notice.message.trim()) continue
    if (!Number.isInteger(notice.repeat_minutes) || notice.repeat_minutes < 15 || notice.repeat_minutes > 1_440) continue
    const publishedAt = parseStoredUtcDateTime(notice.published_at)?.toMillis()
    if (!Number.isFinite(publishedAt)) continue

    notices.set(notice.id, {
      id: notice.id,
      title: notice.title,
      message: notice.message,
      action: notice.action,
      repeat_minutes: notice.repeat_minutes,
      publishedAt
    })
  }
  return [...notices.values()]
}

export function createUrgentNoticesCache(load, { now = Date.now, onError = () => {} } = {}) {
  let notices = []
  let refreshAfter = 0
  let lastSuccessAt = null
  let pending = null

  return async function read() {
    if (pending) return pending
    if (now() < refreshAfter) return lastSuccessAt !== null && now() - lastSuccessAt <= STALE_MS ? notices : []

    pending = Promise.resolve().then(load)
      .then(normalizeNotices)
      .catch(error => {
        // El Installer puede no exponer la ruta todavía o retirar el acceso.
        if (error.status === 403 || error.status === 404) return []
        throw error
      })
      .then(next => {
        notices = next
        lastSuccessAt = now()
        refreshAfter = lastSuccessAt + FRESH_MS
        return notices
      })
      .catch(error => {
        onError(error)
        refreshAfter = now() + RETRY_MS
        return lastSuccessAt !== null && now() - lastSuccessAt <= STALE_MS ? notices : []
      })
      .finally(() => { pending = null })
    return pending
  }
}

const readCentralNotices = createUrgentNoticesCache(fetchCentralUrgentNotices, {
  onError: error => logger.warn(`[Avisos urgentes] No se pudo sincronizar con Installer (${error.status || error.code || 'respuesta inválida'}).`)
})

async function canResolve(notice, user, license) {
  const access = ACTION_ACCESS[notice.action]
  if (!access || !access.modules.every(module => hasUserAccess(user, module, 'write'))) return false

  const options = { state: license, email: user.email || user.username }
  const checks = await Promise.all([
    ...access.modules.map(module => hasModuleFeature(module, options)),
    ...access.features.map(feature => hasFeature(feature, options))
  ])
  return checks.every(Boolean)
}

export async function getUnresolvedUrgentNotices(notices, recoveryReaders = noticeRecoveryReaders) {
  const actions = new Set(notices.map(notice => notice.action).filter(action => Object.hasOwn(recoveryReaders, action)))
  const recoveries = new Map(await Promise.all([...actions].map(async action => {
    try {
      return [action, await recoveryReaders[action]()]
    } catch (error) {
      logger.warn(`[Avisos urgentes] No se pudo comprobar recuperación de ${action}: ${error.message}`)
      return [action, 0]
    }
  })))
  return notices.filter(notice => !((recoveries.get(notice.action) || 0) > notice.publishedAt))
}

async function getSnoozedNoticeIds(userId, noticeIds) {
  if (!noticeIds.length) return new Set()
  const rows = await db.all(`
    SELECT notice_id FROM urgent_notice_snoozes
    WHERE user_id = ? AND resume_at > ? AND notice_id IN (${noticeIds.map(() => '?').join(', ')})
  `, [userId, DateTime.utc().toISO(), ...noticeIds])
  return new Set(rows.map(row => row.notice_id))
}

export async function listUrgentNotices({ user, license }) {
  if (!isLicenseEnforced()) return []

  const notices = await readCentralNotices()
  const snoozed = await getSnoozedNoticeIds(user.userId, notices.map(notice => notice.id))
  const due = await getUnresolvedUrgentNotices(notices.filter(notice => !snoozed.has(notice.id)))
  return Promise.all(due.map(async ({ publishedAt, ...notice }) => ({
    ...notice,
    can_resolve: await canResolve(notice, user, license)
  })))
}

export async function snoozeUrgentNotice(userId, noticeId) {
  if (!isLicenseEnforced()) return

  const notice = (await readCentralNotices()).find(item => item.id === noticeId)
  if (!notice) return

  const now = DateTime.utc()
  const nowUtc = now.toISO()
  const resumeAt = now.plus({ minutes: notice.repeat_minutes }).toISO()
  await db.transaction(async tx => {
    await tx.run('DELETE FROM urgent_notice_snoozes WHERE user_id = ? AND resume_at <= ?', [userId, nowUtc])
    await tx.run(`
      INSERT INTO urgent_notice_snoozes (user_id, notice_id, resume_at) VALUES (?, ?, ?)
      ON CONFLICT (user_id, notice_id) DO NOTHING
    `, [userId, noticeId, resumeAt])
  })
}
