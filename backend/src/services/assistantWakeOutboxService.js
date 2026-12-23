import { createHash, randomUUID } from 'node:crypto'
import { db } from '../config/database.js'
import {
  getActiveAssistantWakeConnection,
  getActiveAssistantWakeConnections
} from './assistantWakeConnectionService.js'
import { sendAssistantWakeEmail } from './emailService.js'
import { canRunBackgroundJob } from './licenseService.js'
import { logger } from '../utils/logger.js'

const RETENTION_MS = 30 * 86400_000
const DELIVERY_LIFETIME_MS = 24 * 3600_000
const MAX_ATTEMPTS = 8
const MAX_BATCH_EVENTS = 200
const COALESCE_MS = 1500
const LOCK_NAME = 'assistant-wake-outbox-v1'
let nextRetentionSweepAt = 0
const at = milliseconds => new Date(milliseconds).toISOString()
const changes = result => Number(result?.changes ?? result?.rowCount ?? 0)

function eventKey(eventId) {
  if (typeof eventId !== 'string' || !eventId || eventId.length > 1024) {
    throw new TypeError('Se requiere la identidad canónica del evento entrante.')
  }
  return createHash('sha256').update(eventId).digest('hex')
}

/**
 * Inserción transaccional local: los proveedores deben llamar una vez que
 * persistieron un inbound humano nuevo, pasando la misma transacción.
 * Nunca depende de SMTP ni contacta clientes durante el commit del mensaje.
 */
export async function enqueueAssistantWake({ eventId, database = db, connectionId = null } = {}) {
  const key = eventKey(eventId)
  // Los fixtures SQLite sin migraciones OAuth y las instalaciones no conectadas
  // salen por la tabla local vacía: no necesitan leer grants ni escribir la cola.
  let binding
  try {
    binding = await database.get('SELECT connection_id FROM assistant_wake_connections LIMIT 1')
  } catch (error) {
    // Bootstrap SQLite legado (fixtures sin catálogo versionado). PostgreSQL
    // siempre exige las migraciones antes de abrir ingesta: no ocultar 42P01
    // ni otros errores que podrían invalidar una transacción PostgreSQL.
    if (/no such table:\s*assistant_wake_connections\b/i.test(String(error?.message || ''))) {
      return { queued: false, count: 0 }
    }
    throw error
  }
  if (!binding) return { queued: false, count: 0 }
  const now = Date.now()
  const result = await database.run(
    `INSERT INTO assistant_wake_outbox (connection_id, event_key, created_at, next_attempt_at)
     SELECT c.connection_id, ?, ?, ?
     FROM assistant_wake_connections c
     JOIN oauth_grants g ON g.grant_id = c.grant_id AND g.user_id = c.user_id
     JOIN oauth_clients a ON a.client_id = g.client_id
     JOIN users u ON u.id = c.user_id
     WHERE g.revoked_at IS NULL AND a.revoked_at IS NULL
       AND g.version = c.grant_version AND u.is_active = 1 AND u.role = 'admin'
       ${connectionId ? 'AND c.connection_id = ?' : ''}
     ON CONFLICT(connection_id, event_key) DO NOTHING`,
    [key, at(now), at(now + COALESCE_MS), ...(connectionId ? [connectionId] : [])]
  )
  return { queued: changes(result) > 0, count: changes(result) }
}

export async function enqueueAssistantWakeTest(connection) {
  const active = connection?.connectionId && await getActiveAssistantWakeConnection(connection.connectionId)
  if (!active || active.userId !== connection.userId || active.grantId !== connection.grantId) {
    const error = new Error('La conexión del asistente ya no está activa.')
    error.status = 409
    throw error
  }
  const eventId = `test:${randomUUID()}`
  const result = await enqueueAssistantWake({ eventId, connectionId: active.connectionId })
  return { queued: result.queued, status: result.queued ? 'queued' : 'not_queued', eventId }
}

async function claimBatch(connectionId, now) {
  const instant = at(now)
  return db.transaction(async tx => {
    // Primero recupera un lote completo que quedó pendiente de acuse.
    // El ID permanece estable tras cualquier reintento o reinicio del servidor.
    const previous = await tx.get(
      `SELECT batch_id, attempts FROM assistant_wake_outbox
       WHERE connection_id = ? AND finished_at IS NULL
         AND batch_id IS NOT NULL AND next_attempt_at <= ?
       ORDER BY next_attempt_at, created_at LIMIT 1`,
      [connectionId, instant]
    )
    if (previous) return previous

    const events = await tx.all(
      `SELECT event_key FROM assistant_wake_outbox
       WHERE connection_id = ? AND finished_at IS NULL
         AND batch_id IS NULL AND next_attempt_at <= ?
       ORDER BY created_at, event_key LIMIT ?`,
      [connectionId, instant, MAX_BATCH_EVENTS]
    )
    if (!events.length) return null
    const batchId = randomUUID()
    await tx.run(
      `UPDATE assistant_wake_outbox SET batch_id = ?
       WHERE connection_id = ? AND finished_at IS NULL AND batch_id IS NULL
         AND event_key IN (${events.map(() => '?').join(', ')})`,
      [batchId, connectionId, ...events.map(row => row.event_key)]
    )
    return { batch_id: batchId, attempts: 0 }
  })
}

async function finishBatch(connectionId, batchId, instant, attempts, outcome) {
  await db.run(
    `UPDATE assistant_wake_outbox SET finished_at = ?, attempts = ?, outcome = ?
     WHERE connection_id = ? AND batch_id = ? AND finished_at IS NULL`,
    [instant, attempts, outcome, connectionId, batchId]
  )
}

async function failBatch(connectionId, batch, now) {
  const attempts = Number(batch.attempts || 0) + 1
  if (attempts >= MAX_ATTEMPTS) {
    await finishBatch(connectionId, batch.batch_id, at(now), attempts, 'exhausted')
    logger.warn('[Asistente] Señal no aceptada tras agotar reintentos.')
    return
  }
  const retryMs = Math.min(15 * 60_000, 30_000 * (2 ** (attempts - 1)))
  await db.run(
    `UPDATE assistant_wake_outbox SET attempts = ?, next_attempt_at = ?
     WHERE connection_id = ? AND batch_id = ? AND finished_at IS NULL`,
    [attempts, at(now + retryMs), connectionId, batch.batch_id]
  )
}

async function deliverConnection(connectionId, now) {
  const batch = await claimBatch(connectionId, now)
  if (!batch) return 'empty'
  // Relee inmediatamente antes del envío: grant revocado, cambio de usuario,
  // SMTP, destinatario o desconexión impiden el despacho.
  const connection = await getActiveAssistantWakeConnection(connectionId)
  if (!connection) return 'inactive'
  try {
    await sendAssistantWakeEmail({
      sender: connection.sender,
      recipient: connection.recipient,
      subject: connection.subject,
      batchId: batch.batch_id
    })
    await finishBatch(connectionId, batch.batch_id, at(Date.now()), Number(batch.attempts || 0) + 1, 'accepted')
    return 'accepted'
  } catch {
    await failBatch(connectionId, batch, Date.now())
    return 'failed'
  }
}

/** Estadísticas del vínculo del actor, ventana de retención de 30 días. */
export async function getAssistantWakeDeliveryStatus(connectionId) {
  const row = await db.get(
    `SELECT
       COALESCE(SUM(CASE WHEN finished_at IS NULL THEN 1 ELSE 0 END), 0) AS pending,
       COALESCE(SUM(CASE WHEN outcome = 'accepted' THEN 1 ELSE 0 END), 0) AS accepted,
       COALESCE(SUM(CASE WHEN outcome = 'exhausted' THEN 1 ELSE 0 END), 0) AS failed,
       COALESCE(SUM(CASE WHEN outcome = 'expired' THEN 1 ELSE 0 END), 0) AS expired,
       MAX(CASE WHEN outcome = 'accepted' THEN finished_at ELSE NULL END) AS last_accepted_at,
       MAX(finished_at) AS last_finished_at
     FROM assistant_wake_outbox WHERE connection_id = ?`,
    [connectionId]
  )
  return {
    pending: Number(row?.pending || 0),
    accepted: Number(row?.accepted || 0),
    failed: Number(row?.failed || 0),
    expired: Number(row?.expired || 0),
    lastAcceptedAt: row?.last_accepted_at || null,
    lastFinishedAt: row?.last_finished_at || null
  }
}

/**
 * Una sesión de DB mantiene el candado distribuido durante el despacho SMTP
 * (timeouts acotados). Una caída libera el candado y el lote persistido queda
 * reintentable con el MISMO Message-ID. SMTP no garantiza exactly-once; se
 * envía sólo una señal inocua y el asistente deduplica las acciones de negocio.
 */
export async function drainAssistantWakeOutbox() {
  // Una instalación conectada pero tranquila sólo hace una lectura indexada:
  // no carga licencias/credenciales ni adquiere locks SMTP por cada tick vacío.
  const tick = Date.now()
  const due = await db.get('SELECT 1 AS due FROM assistant_wake_outbox WHERE finished_at IS NULL AND next_attempt_at <= ? LIMIT 1', [at(tick)])
  if (!due && tick < nextRetentionSweepAt) return { accepted: 0 }
  if (due && !(await canRunBackgroundJob('chat'))) return { accepted: 0 }
  let accepted = 0
  try {
    await db.withAdvisoryLock(LOCK_NAME, async () => {
      const now = Date.now()
      if (now >= nextRetentionSweepAt) {
        await db.run('DELETE FROM assistant_wake_outbox WHERE created_at < ?', [at(now - RETENTION_MS)])
        nextRetentionSweepAt = now + 60 * 60_000
      }
      if (!due) return
      await db.run(
        "UPDATE assistant_wake_outbox SET finished_at = ?, outcome = 'expired' WHERE finished_at IS NULL AND created_at < ?",
        [at(now), at(now - DELIVERY_LIFETIME_MS)]
      )
      for (const connection of await getActiveAssistantWakeConnections()) {
        if (await deliverConnection(connection.connectionId, now) === 'accepted') accepted++
      }
    }, { pinConnection: false })
  } catch (error) {
    if (String(error?.code || '') !== 'DATABASE_ADVISORY_LOCK_BUSY') throw error
  }
  return { accepted }
}
