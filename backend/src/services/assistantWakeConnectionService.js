import crypto from 'node:crypto'
import { db } from '../config/database.js'
import { hasGrantedScope } from '../utils/oauthTokens.js'
import { hasUserAccess } from '../utils/userAccess.js'
import { hasModuleFeature, isLicenseEnforced, getManagedOwnerEmail, isManagedOwnerEmail } from './licenseService.js'
import { getVerifiedWakeMailbox, sendAssistantWakeChallenge } from './emailService.js'

const SUBJECT_PREFIX = 'Ristak: bandeja pendiente '
const CONNECTION_SELECT = `
  SELECT w.connection_id, w.user_id, w.grant_id, w.grant_version,
         w.recipient, w.sender, w.subject, w.verification_method, w.created_at,
         g.version AS current_grant_version, g.scope, g.revoked_at,
         c.revoked_at AS client_revoked_at,
         u.role, u.is_active, u.email, u.access_config
  FROM assistant_wake_connections w
  JOIN oauth_grants g ON g.grant_id = w.grant_id AND g.user_id = w.user_id
  JOIN oauth_clients c ON c.client_id = g.client_id
  JOIN users u ON u.id = w.user_id
`

function failure(code, message, status = 403) {
  return Object.assign(new Error(message), { code, status })
}

function ownerActor(context) {
  const userId = context?.user?.id || context?.user?.userId
  const grantId = context?.grant?.id || context?.mcpUser?.grantId
  if (!userId || !grantId || context.supportDelegation || context?.user?.role !== 'admin') {
    throw failure('assistant_wake_admin_oauth_required', 'Se requiere la conexión OAuth de un administrador de esta instalación.')
  }
  return { userId, grantId }
}

function actorAllowed(row) {
  return row && Number(row.is_active) === 1 && row.role === 'admin' &&
    (!getManagedOwnerEmail() || isManagedOwnerEmail(row.email)) &&
    !row.revoked_at && !row.client_revoked_at &&
    hasGrantedScope(row.scope, ['ristak.read', 'ristak.write']) &&
    hasUserAccess(row, 'chat', 'read') && hasUserAccess(row, 'settings_api_access', 'write')
}

function isGoogleAddress(value) {
  return /^[a-z0-9][a-z0-9.+_-]{0,63}@(gmail|googlemail)\.com$/i.test(String(value || ''))
}

function verificationHash(challengeId, code) {
  return crypto.createHash('sha256').update(challengeId + ':' + code).digest('hex')
}

function verifyCode(challenge, code) {
  const expected = Buffer.from(challenge.secret_hash, 'hex')
  const found = Buffer.from(verificationHash(challenge.challenge_id, code), 'hex')
  return expected.length === found.length && crypto.timingSafeEqual(expected, found)
}

function mailboxMatches(row, mailbox) {
  return row && mailbox && row.sender === mailbox.sender &&
    (row.verification_method === 'direct' ? row.recipient === mailbox.recipient
      : row.verification_method === 'challenge' && isGoogleAddress(row.recipient))
}

function normalizedConnection(row) {
  return { connectionId: row.connection_id, userId: row.user_id,
    grantId: row.grant_id, recipient: row.recipient, sender: row.sender, subject: row.subject }
}

function activeRow(row, mailbox) {
  return actorAllowed(row) && Number(row.grant_version) === Number(row.current_grant_version)
    && mailboxMatches(row, mailbox)
}

async function licensed(user) {
  if (!isLicenseEnforced()) return true
  return await hasModuleFeature('chat', { email: user.email }) &&
    await hasModuleFeature('settings_api_access', { email: user.email })
}

async function checkActor(database, context) {
  const actor = ownerActor(context)
  const row = await database.get(`
    SELECT u.id, u.role, u.email, u.is_active, u.access_config,
           g.scope, g.version, g.revoked_at, c.revoked_at AS client_revoked_at
    FROM oauth_grants g JOIN users u ON u.id = g.user_id
    JOIN oauth_clients c ON c.client_id = g.client_id
    WHERE g.grant_id = ? AND g.user_id = ?
  `, [actor.grantId, actor.userId])
  if (!actorAllowed(row) || (context?.grant?.version != null && Number(context.grant.version) !== Number(row?.version)) || !await licensed(row)) {
    throw failure('assistant_wake_grant_inactive', 'La conexión no cuenta con permisos válidos de administración y chat.')
  }
  return { ...actor, version: Number(row.version) }
}

async function syncCron(reason) {
  // Carga diferida: el registro de crons importa este servicio para detectar la conexión.
  const { syncRegisteredIntegrationCronsForProvider } = await import('../jobs/integrationCronRegistry.js')
  await syncRegisteredIntegrationCronsForProvider('assistant-wake', { reason })
}

/** Read and revalidate the original authorization immediately before dispatch. */
export async function getActiveAssistantWakeConnections({ checkLicense = true } = {}) {
  try {
    if (!await db.get('SELECT connection_id FROM assistant_wake_connections LIMIT 1')) return []
  } catch (error) {
    if (error.code === '42P01' || /no such table: assistant_wake_connections/i.test(error.message)) return []
    throw error
  }
  const rows = await db.all(CONNECTION_SELECT)
  if (!rows.length) return []
  const mailbox = await getVerifiedWakeMailbox()
  const eligible = []
  for (const row of rows) {
    if (activeRow(row, mailbox) && (!checkLicense || await licensed(row))) eligible.push(normalizedConnection(row))
  }
  return eligible
}

export async function getActiveAssistantWakeConnection(connectionId) {
  const row = await db.get(CONNECTION_SELECT + ' WHERE w.connection_id = ?', [connectionId])
  if (!row) return null
  const mailbox = await getVerifiedWakeMailbox()
  return activeRow(row, mailbox) && await licensed(row) ? normalizedConnection(row) : null
}

async function getActorRow(database, actor) {
  return database.get(CONNECTION_SELECT + ' WHERE w.grant_id = ? AND w.user_id = ?',
    [actor.grantId, actor.userId])
}

function connectionStatus(row, mailbox) {
  const active = Boolean(activeRow(row, mailbox))
  return {
    success: true,
    available: true,
    connected: active,
    status: active ? 'connected' : row ? 'reconnect_required' : 'not_connected',
    ...(!mailbox ? { reason: 'verified_google_smtp_required' } : {}),
    ...(mailbox ? { sender: mailbox.sender, eligibleMailbox: mailbox.recipient, alternateGmailVerificationAvailable: true } : {}),
    ...(active ? { connectionId: row.connection_id, sender: row.sender,
      recipient: row.recipient, subject: row.subject } : {})
  }
}

export async function getAssistantWakeStatus(context) {
  const actor = await checkActor(db, context)
  const row = await getActorRow(db, actor)
  const status = connectionStatus(row, await getVerifiedWakeMailbox())
  if (status.connected) {
    const { getAssistantWakeDeliveryStatus } = await import('./assistantWakeOutboxService.js')
    status.delivery = await getAssistantWakeDeliveryStatus(status.connectionId)
  }
  return status
}

export async function connectAssistantWake(context, { authorizeWakeSignals } = {}) {
  if (authorizeWakeSignals !== true) {
    throw failure('assistant_wake_consent_required', 'Autoriza primero el envío de señales sin datos de clientes.', 400)
  }
  const mailbox = await getVerifiedWakeMailbox()
  if (!mailbox?.recipient) {
    throw failure('verified_google_smtp_required', 'Para la conexión directa, conecta y verifica tu buzón Gmail/Workspace en Configuración > Correo electrónico. El remitente debe ser exactamente el usuario SMTP.', 409)
  }
  const status = await db.transaction(async database => {
    const actor = await checkActor(database, context)
    const existing = await getActorRow(database, actor)
    if (activeRow(existing, mailbox)) return connectionStatus(existing, mailbox)
    // Una autorización nueva invalida las señales de la configuración anterior.
    if (existing) await database.run('DELETE FROM assistant_wake_connections WHERE connection_id = ?', [existing.connection_id])
    await database.run(`
      INSERT INTO assistant_wake_connections
        (connection_id, user_id, grant_id, grant_version, recipient, sender, subject, verification_method)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'direct')
      ON CONFLICT (grant_id) DO NOTHING
    `, [crypto.randomUUID(), actor.userId, actor.grantId, actor.version, mailbox.recipient,
      mailbox.sender, SUBJECT_PREFIX + crypto.randomBytes(16).toString('hex')])
    return connectionStatus(await getActorRow(database, actor), mailbox)
  })
  await syncCron('assistant-wake-connected')
  return status
}

/** Send a rate-limited proof of control, without enabling any wake signals. */
export async function requestAssistantWakeChallenge(context, { recipient, authorizeVerification } = {}) {
  if (authorizeVerification !== true || !isGoogleAddress(recipient)) {
    throw failure('assistant_wake_recipient_invalid', 'Autoriza expresamente la verificación de un correo Gmail válido.', 400)
  }
  const mailbox = await getVerifiedWakeMailbox()
  if (!mailbox) throw failure('verified_smtp_required', 'Se necesita un remitente SMTP seguro y verificado.', 409)
  const normalized = recipient.toLowerCase()
  if (normalized === mailbox.recipient) {
    throw failure('assistant_wake_direct_available', 'Ese buzón ya está verificado. Autoriza la conexión directa sin enviar un código.', 409)
  }
  const code = String(crypto.randomInt(0, 100000000)).padStart(8, '0')
  const challengeId = crypto.randomUUID()
  await db.withAdvisoryLock('assistant-wake-challenge-rate', async () => db.transaction(async database => {
    const actor = await checkActor(database, context)
    const now = Date.now()
    const hour = new Date(now - 60 * 60 * 1000).toISOString()
    const recent = new Date(now - 5 * 60 * 1000).toISOString()
    const count = await database.get('SELECT COUNT(*) AS total FROM assistant_wake_challenges WHERE created_at >= ?', [hour])
    const repeated = await database.get(`SELECT challenge_id FROM assistant_wake_challenges
      WHERE (grant_id = ? OR recipient = ?) AND created_at >= ? LIMIT 1`, [actor.grantId, normalized, recent])
    if (Number(count.total) >= 6 || repeated) {
      throw failure('assistant_wake_verification_rate_limited', 'Espera para volver a verificar un correo.', 429)
    }
    await database.run('DELETE FROM assistant_wake_challenges WHERE created_at < ?', [hour])
    await database.run('UPDATE assistant_wake_challenges SET used = 1 WHERE grant_id = ? AND used = 0', [actor.grantId])
    await database.run(`
      INSERT INTO assistant_wake_challenges (challenge_id, user_id, grant_id, grant_version,
        sender, recipient, secret_hash, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [challengeId, actor.userId, actor.grantId, actor.version, mailbox.sender,
      normalized, verificationHash(challengeId, code), new Date(now).toISOString(),
      new Date(now + 15 * 60 * 1000).toISOString()])
  }))
  // Never return/log the code (the mailbox owner receives it).
  try {
    await sendAssistantWakeChallenge({ sender: mailbox.sender, recipient: normalized, code })
  } catch {
    throw failure('assistant_wake_verification_send_failed', 'El proveedor no confirmó el envío del código. Intenta más tarde.', 502)
  }
  return { success: true, sent: true, recipient: normalized, expiresInMinutes: 15 }
}

export async function confirmAssistantWakeChallenge(context, { verificationSecret, authorizeWakeSignals } = {}) {
  if (authorizeWakeSignals !== true || !/^\d{8}$/.test(verificationSecret || '')) {
    throw failure('assistant_wake_invalid_code', 'Se necesita el código recibido y la autorización de los avisos.', 400)
  }
  const mailbox = await getVerifiedWakeMailbox()
  if (!mailbox) throw failure('verified_smtp_required', 'Se necesita un remitente SMTP seguro y verificado.', 409)
  const status = await db.withAdvisoryLock('assistant-wake-challenge-rate', async () => db.transaction(async database => {
    const actor = await checkActor(database, context)
    const challenge = await database.get(`SELECT * FROM assistant_wake_challenges
      WHERE grant_id = ? AND user_id = ? AND grant_version = ? AND sender = ?
        AND used = 0 AND expires_at > ? AND attempts < 5 ORDER BY created_at DESC LIMIT 1`,
      [actor.grantId, actor.userId, actor.version, mailbox.sender, new Date().toISOString()])
    if (!challenge) return null
    if (!verifyCode(challenge, verificationSecret)) {
      await database.run('UPDATE assistant_wake_challenges SET attempts = attempts + 1 WHERE challenge_id = ?', [challenge.challenge_id])
      return null
    }
    await database.run('UPDATE assistant_wake_challenges SET used = 1 WHERE challenge_id = ?', [challenge.challenge_id])
    const existing = await getActorRow(database, actor)
    if (activeRow(existing, mailbox) && existing.recipient === challenge.recipient) return connectionStatus(existing, mailbox)
    if (existing) await database.run('DELETE FROM assistant_wake_connections WHERE connection_id = ?', [existing.connection_id])
    await database.run(`
      INSERT INTO assistant_wake_connections
        (connection_id, user_id, grant_id, grant_version, recipient, sender, subject, verification_method)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'challenge')
      ON CONFLICT (grant_id) DO NOTHING
    `, [crypto.randomUUID(), actor.userId, actor.grantId, actor.version, challenge.recipient,
      mailbox.sender, SUBJECT_PREFIX + crypto.randomBytes(16).toString('hex')])
    return connectionStatus(await getActorRow(database, actor), mailbox)
  }))
  if (!status) throw failure('assistant_wake_invalid_code', 'El código no es válido, caducó o agotó sus intentos.', 400)
  await syncCron('assistant-wake-verified')
  return status
}

export async function disconnectAssistantWake(context) {
  const actor = await checkActor(db, context)
  await db.run('DELETE FROM assistant_wake_connections WHERE grant_id = ? AND user_id = ?', [actor.grantId, actor.userId])
  await db.run('UPDATE assistant_wake_challenges SET used = 1 WHERE grant_id = ?', [actor.grantId])
  await syncCron('assistant-wake-disconnected')
  return { success: true, connected: false }
}

export async function testAssistantWake(context) {
  const actor = await checkActor(db, context)
  const row = await getActorRow(db, actor)
  if (!row) throw failure('assistant_wake_not_connected', 'Configura la conexión de avisos antes de probarla.', 409)
  const connection = await getActiveAssistantWakeConnection(row.connection_id)
  if (!connection) throw failure('assistant_wake_reconnect_required', 'La conexión necesita autorización y verificación de nuevo.', 409)
  const { enqueueAssistantWakeTest } = await import('./assistantWakeOutboxService.js')
  return { success: true, ...await enqueueAssistantWakeTest(connection) }
}

// Revoking the OAuth grant must also permanently revoke its authorization to send.
export async function removeAssistantWakeForGrant(grantId) {
  await db.run('DELETE FROM assistant_wake_connections WHERE grant_id = ?', [grantId])
  await db.run('UPDATE assistant_wake_challenges SET used = 1 WHERE grant_id = ?', [grantId])
  await syncCron('assistant-wake-grant-revoked')
}

// Changing the SMTP identity must not reactivate an older opt-in when switching back.
export async function reconcileAssistantWakeMailbox() {
  const mailbox = await getVerifiedWakeMailbox()
  if (!mailbox) {
    await db.run('DELETE FROM assistant_wake_connections')
    await db.run('UPDATE assistant_wake_challenges SET used = 1 WHERE used = 0')
  } else {
    await db.run(`DELETE FROM assistant_wake_connections WHERE sender <> ?
      OR (verification_method = 'direct' AND recipient <> ?)`, [mailbox.sender, mailbox.recipient || ''])
    await db.run('UPDATE assistant_wake_challenges SET used = 1 WHERE sender <> ? AND used = 0', [mailbox.sender])
  }
  await syncCron('assistant-wake-mailbox-changed')
}

export const __assistantWakeConnectionTestHooks = {
  actorAllowed, activeRow, ownerActor, connectionStatus, isGoogleAddress, verificationHash, verifyCode
}
