import { setTimeout as delay } from 'node:timers/promises'
import { db, databaseDialect } from '../config/database.js'
import { getDistributedLockOwnerId } from '../utils/distributedLock.js'
import { logger } from '../utils/logger.js'
import {
  getQrSessionLeaseName,
  resumeWhatsAppQrSessions,
  yieldIdleWhatsAppQrSession
} from './whatsappQrService.js'

const CHANNEL = 'ristak_whatsapp_qr_deploy'
const BOOT_RECOVERY_MS = 150_000
const NOTIFY_INTERVAL_MS = 3000
const VERSION = /^v?(\d+)\.(\d+)\.(\d+)$/
export const QR_WATCHDOG_LOCK = 'whatsapp-qr-watchdog'

function newerVersion(candidate, current) {
  const next = VERSION.exec(candidate)
  const local = VERSION.exec(current)
  if (!next || !local) return false
  for (let i = 1; i <= 3; i++) {
    if (Number(next[i]) !== Number(local[i])) return Number(next[i]) > Number(local[i])
  }
  return false
}

// NOTIFY sólo despierta al propietario. Se comprueba en la base que el emisor
// aún dirige el arranque y que el destinatario sigue siendo dueño del socket.
export async function handleQrDeploymentRequest(payload, isCurrent = () => true) {
  let request
  try { request = JSON.parse(payload) } catch { return false }
  const owner = getDistributedLockOwnerId()
  if (request?.target !== owner || request.sender === owner || typeof request.sender !== 'string' ||
      typeof request.phoneNumberId !== 'string' || !newerVersion(request.version, process.env.APP_VERSION)) return false

  const valid = await db.get(`
    SELECT 1 AS valid FROM distributed_locks boot JOIN distributed_locks session_lock
      ON session_lock.name = ? AND session_lock.owner_id = ?
    JOIN whatsapp_qr_sessions s ON s.phone_number_id = ? AND s.consent_accepted = 1
    JOIN whatsapp_api_phone_numbers p ON p.id = s.phone_number_id AND p.qr_send_enabled = 1
    WHERE boot.name = ? AND boot.owner_id = ?
      AND boot.locked_until > CURRENT_TIMESTAMP AND session_lock.locked_until > CURRENT_TIMESTAMP
  `, [getQrSessionLeaseName(request.phoneNumberId), owner, request.phoneNumberId, QR_WATCHDOG_LOCK, request.sender])
  if (!valid || !isCurrent()) return false
  const released = await yieldIdleWhatsAppQrSession(request.phoneNumberId)
  if (released) logger.info('[WhatsApp QR] Sesión cedida a la nueva versión durante el despliegue')
  return released
}

// Un solo cliente para todas las líneas de la instalación. Si se corta, el
// watchdog lo restaura en su siguiente revisión y los leases siguen mandando.
export function createQrDeploymentListener() {
  let client = null
  function stop() {
    const previous = client
    client = null
    if (previous) void previous.end().catch(() => {})
  }
  async function start() {
    if (client || !db.createNotificationClient || !VERSION.test(process.env.APP_VERSION)) return
    const current = db.createNotificationClient()
    client = current
    const isCurrent = () => client === current
    const disconnected = () => {
      if (!isCurrent()) return
      stop()
      logger.warn('[WhatsApp QR] Relevo anticipado no disponible. Se conserva la recuperación por lease.')
    }
    current.on('error', disconnected)
    current.on('end', disconnected)
    current.on('notification', event => {
      if (isCurrent() && event.channel === CHANNEL) {
        handleQrDeploymentRequest(event.payload, isCurrent).catch(() => {
          logger.warn('[WhatsApp QR] No se pudo validar el relevo. Se conserva la sesión actual.')
        })
      }
    })
    try {
      await current.connect()
      if (isCurrent()) await current.query(`LISTEN ${CHANNEL}`)
    } catch {
      disconnected()
    }
  }
  return { start, stop }
}

async function askOwnerToYield(phoneNumberId, target) {
  const version = process.env.APP_VERSION
  if (databaseDialect !== 'postgres' || !VERSION.test(version) || target === getDistributedLockOwnerId()) return
  const payload = JSON.stringify({ target, sender: getDistributedLockOwnerId(), version, phoneNumberId })
  await db.get('SELECT pg_notify(?, ?)', [CHANNEL, payload]).catch(() => {
    logger.warn('[WhatsApp QR] No se pudo avisar a la versión anterior. Se esperará la liberación del lease.')
  })
}

// Sólo durante un arranque con contención. Una lectura por ronda para todas
// las líneas bloqueadas, sin abrir sockets mientras siga vigente otro dueño.
export async function resumeQrSessionsAtBoot({ isActive, canResume, signal }) {
  if (!isActive()) return { resumed: 0 }
  const pending = new Set()
  const onBlocked = id => pending.add(id)
  const initial = await resumeWhatsAppQrSessions({ source: 'boot', onBlocked })
  if (!pending.size) return initial

  logger.info(`[WhatsApp QR] Esperando relevo de ${pending.size} sesión(es) de la instancia anterior`)
  const deadline = Date.now() + BOOT_RECOVERY_MS
  let nextNotice = 0
  let resumed = initial.resumed
  while (pending.size && isActive() && Date.now() < deadline) {
    const names = [...pending].map(getQrSessionLeaseName)
    const locks = await db.all(`
      SELECT name, owner_id FROM distributed_locks
      WHERE name IN (${names.map(() => '?').join(',')}) AND locked_until > CURRENT_TIMESTAMP
    `, names)
    const owners = new Map(locks.map(lock => [lock.name, lock.owner_id]))
    for (const id of pending) {
      if (owners.get(getQrSessionLeaseName(id)) === getDistributedLockOwnerId()) pending.delete(id)
    }
    if (!pending.size) break
    const ready = new Set([...pending].filter(id => !owners.has(getQrSessionLeaseName(id))))
    const notify = Date.now() >= nextNotice && deadline - Date.now() > NOTIFY_INTERVAL_MS
    if (ready.size || notify) {
      if (!isActive() || !(await canResume()) || !isActive()) break
      if (notify) {
        nextNotice = Date.now() + NOTIFY_INTERVAL_MS
        for (const id of pending) {
          const owner = owners.get(getQrSessionLeaseName(id))
          if (owner && isActive()) await askOwnerToYield(id, owner)
        }
      }
      if (ready.size && isActive()) {
        for (const id of ready) pending.delete(id)
        const result = await resumeWhatsAppQrSessions({ source: 'deploy', phoneNumberIds: ready, onBlocked })
        resumed += result.resumed
      }
    }
    if (!pending.size || !isActive()) break
    try {
      await delay(1000, undefined, { signal })
    } catch (error) {
      if (signal.aborted) break
      throw error
    }
  }
  return { resumed }
}
