import { db } from '../config/database.js'
import { parseStoredUtcDateTime } from '../utils/dateUtils.js'
import { getConversationalAIRecoveryAt } from './conversationalAIProviderService.js'
import { getGoogleCalendarConfig } from './googleCalendarService.js'
import { getActiveMetaOAuthIntegration } from './metaOAuthIntegrationConfigService.js'
import { getWhatsAppApiRecoveryAt } from './whatsappApiService.js'

function timestamp(value) {
  return parseStoredUtcDateTime(value)?.toMillis() ?? 0
}

async function getWhatsAppQrRecoveryAt() {
  const sessions = await db.all(`
    SELECT s.status, s.connected_phone, s.last_connected_at, p.qr_send_enabled,
           CASE WHEN a.value_json IS NOT NULL AND a.value_json <> '' THEN 1 ELSE 0 END AS has_auth
    FROM whatsapp_qr_sessions s
    JOIN whatsapp_api_phone_numbers p ON p.id = s.phone_number_id
    LEFT JOIN whatsapp_qr_auth_state a ON a.phone_number_id = s.phone_number_id AND a.auth_key = 'creds'
    WHERE s.consent_accepted = 1
      AND (p.qr_send_enabled = 1 OR s.status <> 'disconnected' OR s.last_error IS NOT NULL)
  `)

  if (sessions.some(session => (
    session.status !== 'connected' || !session.connected_phone ||
    Number(session.qr_send_enabled) !== 1 || Number(session.has_auth) !== 1
  ))) return 0

  return Math.max(0, ...sessions.map(session => timestamp(session.last_connected_at)))
}

async function getFacebookRecoveryAt() {
  const social = await getActiveMetaOAuthIntegration('social', { migratePlaintext: false })
  if (Number(social?.validated) !== 1 || social.relay_status !== 'registered' ||
    social.relay_error || !social.page_id || !social.access_token || !social.page_access_token) return 0

  const expires = [social.token_expires_at, social.data_access_expires_at].filter(Boolean)
  if (expires.some(value => timestamp(value) <= Date.now())) return 0

  return timestamp(social.connected_at)
}

async function getGoogleCalendarRecoveryAt() {
  const config = await getGoogleCalendarConfig({ includeCredentials: true })
  if (!config?.refreshToken) return 0

  const tested = timestamp(config.lastTestAt)
  const synced = timestamp(config.lastSyncAt)
  const success = Math.max(
    timestamp(config.connectedAt),
    config.lastTestStatus === 'success' ? tested : 0,
    config.lastSyncStatus === 'success' ? synced : 0
  )
  const failure = Math.max(
    config.lastTestStatus === 'error' ? tested : 0,
    config.lastSyncStatus === 'error' ? synced : 0
  )
  return success > failure ? success : 0
}

export const noticeRecoveryReaders = {
  whatsapp_qr: getWhatsAppQrRecoveryAt,
  whatsapp_api: async () => timestamp(await getWhatsAppApiRecoveryAt()),
  facebook: getFacebookRecoveryAt,
  google_calendar: getGoogleCalendarRecoveryAt,
  ai: getConversationalAIRecoveryAt
}
