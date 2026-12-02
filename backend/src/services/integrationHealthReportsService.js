import { createHash, randomUUID } from 'node:crypto'
import { db } from '../config/database.js'
import { parseStoredUtcDateTime } from '../utils/dateUtils.js'

const SOURCES = {
  'whatsapp-qr': {
    provider: 'whatsapp',
    disconnected: 'whatsapp_qr_remote_logout',
    connected: 'whatsapp_qr_connection_verified'
  },
  'whatsapp-meta': {
    provider: 'whatsapp',
    disconnected: 'whatsapp_meta_authorization_required',
    connected: 'whatsapp_meta_connection_verified'
  },
  facebook: {
    provider: 'facebook',
    disconnected: 'facebook_authorization_required',
    connected: 'facebook_connection_verified'
  },
  openai: {
    provider: 'chatgpt',
    disconnected: 'openai_api_key_revoked',
    connected: 'openai_api_key_verified'
  }
}

const FIRST_RETRY_MS = 60_000
const MAX_RETRY_MS = 60 * FIRST_RETRY_MS
const BATCH_LIMIT = 8

export async function canReportIntegrationHealth() {
  const { isLicenseEnforced } = await import('./licenseService.js')
  return isLicenseEnforced()
}

async function sendCentralReport(event) {
  const { reportCentralIntegrationHealth } = await import('./licenseService.js')
  return reportCentralIntegrationHealth(event)
}

export async function recordIntegrationHealthTransition(source, sourceId, state, occurredAt, {
  database = db,
  managed = canReportIntegrationHealth
} = {}) {
  if (!await managed() || !Object.hasOwn(SOURCES, source) || typeof sourceId !== 'string' || !sourceId) return
  if (state !== 'connected' && state !== 'disconnected') return
  const instant = parseStoredUtcDateTime(occurredAt)?.toISO()
  if (!instant) return

  const { provider, [state]: reason } = SOURCES[source]
  const sourceKey = createHash('sha256').update(JSON.stringify([source, sourceId])).digest('hex')
  // The ID sent to Installer is random, even if the source ID contains a phone
  // number. The row also retains the newest state to deduplicate later reports.
  await database.run(`
    INSERT INTO integration_health_reports (
      source_key, connection_id, provider, state, occurred_at, observed_at, reason, pending, next_attempt_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (source_key) DO UPDATE SET
      state = excluded.state,
      observed_at = excluded.observed_at,
      occurred_at = CASE WHEN integration_health_reports.state = excluded.state
        THEN integration_health_reports.occurred_at ELSE excluded.occurred_at END,
      reason = excluded.reason,
      pending = CASE WHEN integration_health_reports.state = excluded.state
        THEN integration_health_reports.pending ELSE 1 END,
      next_attempt_at = CASE WHEN integration_health_reports.state = excluded.state
        THEN integration_health_reports.next_attempt_at ELSE excluded.next_attempt_at END,
      attempts = CASE WHEN integration_health_reports.state = excluded.state
        THEN integration_health_reports.attempts ELSE 0 END
    WHERE integration_health_reports.observed_at < excluded.observed_at
  `, [sourceKey, randomUUID(), provider, state, instant, instant, reason, state === 'disconnected' ? 1 : 0, instant])
}

export async function drainPendingIntegrationHealthReports({
  database = db,
  send = sendCentralReport,
  leaseValid = () => true,
  now = Date.now
} = {}) {
  const pending = await database.all(`
    SELECT source_key, connection_id, provider, state, occurred_at, reason, attempts
    FROM integration_health_reports WHERE pending = 1 AND next_attempt_at <= ?
    ORDER BY next_attempt_at, source_key LIMIT ?
  `, [new Date(now()).toISOString(), BATCH_LIMIT])

  for (const row of pending) {
    if (!leaseValid()) return
    const version = [row.source_key, row.occurred_at]
    const current = await database.get(`
      SELECT 1 AS pending FROM integration_health_reports
      WHERE source_key = ? AND occurred_at = ? AND pending = 1
    `, version)
    if (!current || !leaseValid()) continue

    try {
      await send({
        provider: row.provider,
        connectionId: row.connection_id,
        state: row.state,
        occurredAt: row.occurred_at,
        reason: row.reason
      })
    } catch {
      const retryDelay = Math.min(MAX_RETRY_MS, FIRST_RETRY_MS * 2 ** Math.min(6, row.attempts))
      await database.run(`
        UPDATE integration_health_reports SET attempts = attempts + 1, next_attempt_at = ?
        WHERE source_key = ? AND occurred_at = ? AND pending = 1
      `, [new Date(now() + retryDelay).toISOString(), ...version])
      continue
    }

    await database.run(`
      UPDATE integration_health_reports SET pending = 0
      WHERE source_key = ? AND occurred_at = ? AND pending = 1
    `, version)
  }
}
