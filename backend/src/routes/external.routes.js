import express from 'express'
import crypto from 'crypto'
import { db, getHighLevelConfig } from '../config/database.js'
import {
  getFunnelData,
  getMetrics as getDashboardMetrics,
  getTrafficSources
} from '../controllers/dashboardController.js'
import {
  getCampaignsReport,
  getContactsList,
  getContactsReport,
  getMetrics as getReportMetrics,
  getPaymentsReport,
  getSummary as getReportsSummary,
  getTransactionsList
} from '../controllers/reportsController.js'
import {
  getContactById,
  getContactConversation,
  getContactJourney,
  getContacts,
  searchContacts
} from '../controllers/contactsController.js'
import {
  getTransactionById,
  getTransactionStats,
  getTransactionSummary,
  getTransactions
} from '../controllers/transactionsController.js'
import { completeExternalConversationGoal } from '../controllers/conversationalAgentController.js'
import { requireApiToken } from '../middleware/apiTokenMiddleware.js'
import { requireFeature } from '../middleware/licenseMiddleware.js'
import { getExternalApiAppId } from '../utils/apiTokens.js'
import { getGHLClient } from '../services/ghlClient.js'
import { hasFeature, isLicenseEnforced } from '../services/licenseService.js'
import {
  finalizePreparedPhoneUpsert,
  generateContactId,
  getGhlContactIdForLocalContact,
  isRistakContactId,
  linkContactToGhl,
  prepareContactPhoneUpsert,
  resolveOrCreateContactForGhl
} from '../services/contactIdentityService.js'
import {
  hasContactCustomFieldsPayload,
  normalizeContactCustomFields,
  parseContactCustomFields,
  serializeContactCustomFieldsForDb
} from '../utils/contactCustomFields.js'
import { normalizePhoneForStorage } from '../utils/phoneUtils.js'
import { normalizeContactNameFields, splitContactName } from '../utils/contactNameFormatter.js'
import { mergeAndPersistContactCustomFields } from '../services/contactCustomFieldsPersistenceService.js'
import {
  buildHiddenContactDataCondition,
  getHiddenContactFilters
} from '../utils/hiddenContactsFilter.js'
import { logger } from '../utils/logger.js'
import { rateLimit, ipKeyGenerator } from 'express-rate-limit'

const router = express.Router()

// (AUTH-001 / SEC-004) Rate limiting de la API externa para evitar scraping/abuso.
// Se aplica DESPUÉS de requireApiToken, así que se puede acotar por usuario del token
// (cae a IP si por alguna razón no hay usuario resuelto). Tope generoso pensado para
// integraciones legítimas pero suficiente para frenar barridos masivos.
const externalApiRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 600,
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => process.env.RATE_LIMIT_DISABLED === '1',
  keyGenerator: (req) => {
    const ipKey = ipKeyGenerator(req.ip)
    const userId = req.user?.userId
    return userId ? `user:${userId}` : ipKey
  },
  handler: (req, res) => {
    res.status(429).json({
      success: false,
      code: 'rate_limited',
      error: 'Demasiadas solicitudes a la API. Espera unos minutos e intenta de nuevo.'
    })
  }
})
const SECRET_KEY_PATTERN = /(token|secret|password|authorization|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|database[_-]?url|encrypted|hash)/i
// (SEC-006) `users` y tablas con PII de cuenta NO deben exponerse como directorio
// por la API externa. Se agregan a la lista de tablas sensibles (bloqueo total de
// lectura/escritura), no solo a WRITE_BLOCKED, para no filtrar el directorio de
// empleados ni el mapa de permisos (access_config).
const SENSITIVE_TABLE_PATTERN = /^(contact_blocks|users|user_invitations|payment_methods|highlevel_config|meta_config|meta_oauth_integrations|meta_oauth_integration_sessions|meta_oauth_pending_sessions|meta_oauth_connection_backups|meta_oauth_authorized_assets|ai_agent_config|agent_runs|agent_steps|agent_pending_actions|agent_tool_idempotency|app_config|oauth_clients|oauth_authorization_codes|oauth_refresh_tokens|oauth_grants|mcp_idempotency_keys|mcp_audit_log|mcp_action_confirmations|mcp_business_events|mcp_event_acknowledgements|assistant_wake_connections|assistant_wake_outbox|assistant_wake_challenges|site_video_metric_lineage|site_video_replacements|site_video_placements|conversational_agent_goal_links|conversational_agent_goal_evidence_claims)$/i
const WRITE_BLOCKED_TABLE_PATTERN = /^(users|payment_methods|conversational_agents|conversational_agent_.*)$/i
const SAFE_IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

function featureNotAvailableResponse(res, feature) {
  return res.status(403).json({
    success: false,
    code: 'feature_not_available',
    feature,
    error: 'Esta función no está incluida en tu plan actual.'
  })
}

async function hasEveryExternalFeature(featureKeys = []) {
  if (!isLicenseEnforced()) return true
  for (const featureKey of featureKeys.filter(Boolean)) {
    if (!(await hasFeature(featureKey))) return false
  }
  return true
}

function requireExternalFeatures(...featureKeys) {
  return async (req, res, next) => {
    try {
      if (await hasEveryExternalFeature(featureKeys)) return next()
      return featureNotAvailableResponse(res, featureKeys.find(Boolean) || 'developers')
    } catch (error) {
      logger.error(`Error validando features de API externa (${featureKeys.join(', ')}):`, error.message)
      return featureNotAvailableResponse(res, featureKeys.find(Boolean) || 'developers')
    }
  }
}

function getExternalTableFeatureKeys(table) {
  const name = String(table || '').trim().toLowerCase()
  if (!name) return []
  if (/^(payment_plans|payment_plan_|installment_|installments)/.test(name)) return ['payments', 'payment_plans']
  if (/^(subscriptions|subscription_)/.test(name)) return ['payments', 'subscriptions']
  if (/^(payments|payment_|transactions|transaction_|products|product_|prices|price_|invoices|invoice_)/.test(name)) return ['payments']
  if (/^(appointments|appointment_|calendars|calendar_|blocked_slots|booking_)/.test(name)) return ['appointments']
  if (/^(meta_|campaigns|campaign_|adsets|adset_|ads|ad_)/.test(name)) return ['campaigns']
  if (/^(automations|automation_)/.test(name)) return ['automations']
  if (/^(sites|site_|pages|page_|domains|domain_|forms|form_|media|tracking_|visitors|visitor_|sessions|session_|conversions|conversion_)/.test(name)) return ['sites']
  if (/^(email_|emails|smtp_|mail_)/.test(name)) return ['email']
  if (/^(whatsapp_|message_templates|phone_numbers|phone_number_)/.test(name)) return ['whatsapp']
  if (/^(highlevel_|ghl_|integrations|integration_)/.test(name)) return ['integrations']
  if (name === 'conversational_agents' || /^conversational_agent_/.test(name)) return ['conversational_ai']
  if (/^(contacts|contact_|tags|tag_|custom_fields|custom_field_|variable_fields|variable_field_)/.test(name)) return ['contacts']
  return []
}

async function assertExternalTableFeatureAccess(table) {
  const featureKeys = getExternalTableFeatureKeys(table)
  if (!featureKeys.length || await hasEveryExternalFeature(featureKeys)) return
  const error = new Error('Esta tabla pertenece a una función que no está incluida en tu plan actual.')
  error.code = 'feature_not_available'
  error.feature = featureKeys[0]
  throw error
}

function requireExternalTableFeature(req, res, next) {
  assertExternalTableFeatureAccess(req.params.table)
    .then(() => next())
    .catch((error) => {
      if (error?.code === 'feature_not_available') {
        return featureNotAvailableResponse(res, error.feature)
      }
      return res.status(400).json({ success: false, error: error.message })
    })
}

function getRequestOrigin(req) {
  const proto = req.get('x-forwarded-proto') || req.protocol || 'https'
  const host = req.get('x-forwarded-host') || req.get('host')
  return host ? `${proto}://${host}` : ''
}

function sanitizeForExternal(value, key = '') {
  if (SECRET_KEY_PATTERN.test(String(key || ''))) return '[redacted]'
  if (!value || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(item => sanitizeForExternal(item))

  return Object.fromEntries(
    Object.entries(value).map(([entryKey, entryValue]) => [
      entryKey,
      sanitizeForExternal(entryValue, entryKey)
    ])
  )
}

function isSafeIdentifier(value) {
  return SAFE_IDENTIFIER_PATTERN.test(String(value || ''))
}

function quoteIdentifier(value) {
  if (!isSafeIdentifier(value)) throw new Error(`Identificador inválido: ${value}`)
  return `"${value.replace(/"/g, '""')}"`
}

function isSensitiveTable(name) {
  return SENSITIVE_TABLE_PATTERN.test(String(name || ''))
}

function isWriteBlockedTable(name) {
  return WRITE_BLOCKED_TABLE_PATTERN.test(String(name || ''))
}

function isSecretColumn(name) {
  return SECRET_KEY_PATTERN.test(String(name || ''))
}

async function getDatabaseTableNames() {
  try {
    const rows = await db.all(`
      SELECT table_name AS name
      FROM information_schema.tables
      WHERE table_schema = 'public'
        AND table_type = 'BASE TABLE'
      ORDER BY table_name
    `)

    if (Array.isArray(rows)) return rows.map(row => row.name).filter(Boolean)
  } catch (error) {
    // SQLite fallback below.
  }

  const rows = await db.all(`
    SELECT name
    FROM sqlite_master
    WHERE type = 'table'
      AND name NOT LIKE 'sqlite_%'
    ORDER BY name
  `)

  return rows.map(row => row.name).filter(Boolean)
}

async function getDatabaseColumns(table) {
  if (!isSafeIdentifier(table)) throw new Error('Tabla inválida')

  try {
    const rows = await db.all(
      `SELECT column_name AS name, data_type AS type
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = ?
       ORDER BY ordinal_position`,
      [table]
    )

    if (Array.isArray(rows)) {
      return rows.map(row => ({
        name: row.name,
        type: row.type || null,
        redacted: isSecretColumn(row.name)
      }))
    }
  } catch (error) {
    // SQLite fallback below.
  }

  const rows = await db.all(`PRAGMA table_info(${quoteIdentifier(table)})`)
  return rows.map(row => ({
    name: row.name,
    type: row.type || null,
    redacted: isSecretColumn(row.name)
  }))
}

async function getAccessibleDatabaseSchema() {
  const tableNames = await getDatabaseTableNames()
  const tables = []

  for (const tableName of tableNames) {
    if (!isSafeIdentifier(tableName) || isSensitiveTable(tableName)) continue
    if (!(await hasEveryExternalFeature(getExternalTableFeatureKeys(tableName)))) continue
    const columns = await getDatabaseColumns(tableName)
    if (!columns.length) continue

    tables.push({
      name: tableName,
      columns,
      queryableColumns: columns.map(column => column.name),
      writableColumns: columns
        .filter(column => !column.redacted && column.name !== 'created_at' && column.name !== 'updated_at')
        .map(column => column.name),
      redactedColumns: columns.filter(column => column.redacted).map(column => column.name),
      canWrite: !isWriteBlockedTable(tableName)
    })
  }

  return tables
}

async function resolveAccessibleTable(table, { write = false } = {}) {
  const tableName = String(table || '').trim()
  if (!isSafeIdentifier(tableName) || isSensitiveTable(tableName)) {
    throw new Error('Tabla no permitida')
  }
  if (write && isWriteBlockedTable(tableName)) {
    throw new Error('Tabla bloqueada para escritura')
  }

  const schema = await getAccessibleDatabaseSchema()
  const config = schema.find(item => item.name === tableName)
  if (!config) throw new Error('Tabla no encontrada o no permitida')
  if (write && !config.canWrite) throw new Error('Tabla bloqueada para escritura')
  return config
}

function clampLimit(value, max = 500, fallback = 50) {
  return Math.min(Math.max(Number(value) || fallback, 1), max)
}

function writablePayload(body = {}, writableColumns = []) {
  const row = body?.data && typeof body.data === 'object' && !Array.isArray(body.data)
    ? body.data
    : body && typeof body === 'object' && !Array.isArray(body)
      ? body
      : {}

  return Object.fromEntries(
    Object.entries(row).filter(([key, value]) => writableColumns.includes(key) && value !== undefined)
  )
}

function splitName(value = '') {
  return splitContactName(value)
}

function normalizeContactPayload(body = {}) {
  const data = body?.data && typeof body.data === 'object' && !Array.isArray(body.data) ? body.data : body
  const nameParts = normalizeContactNameFields({
    fullName: data.full_name,
    name: data.name,
    firstName: data.first_name,
    lastName: data.last_name
  })

  return {
    id: data.id,
    full_name: nameParts.fullName || '',
    first_name: nameParts.firstName,
    last_name: nameParts.lastName,
    email: data.email || '',
    phone: normalizePhoneForStorage(data.phone) || data.phone || '',
    source: data.source || 'external_api',
    attribution_ad_name: data.attribution_ad_name,
    attribution_ad_id: data.attribution_ad_id
  }
}

async function upsertLocalContact(contact = {}) {
  const externalId = contact.id || contact._id
  if (!externalId) throw new Error('No se pudo resolver el id del contacto')

  const contactNameFields = normalizeContactNameFields({
    fullName: contact.full_name,
    name: contact.name,
    firstName: contact.firstName || contact.first_name,
    lastName: contact.lastName || contact.last_name
  })
  const firstName = contactNameFields.firstName
  const lastName = contactNameFields.lastName
  const fullName = contactNameFields.fullName

  // Resolver el ID local de Ristak: si el id provisto ya existe localmente se
  // usa tal cual; si es un ID externo (típicamente HighLevel) se liga en
  // ghl_contact_id y el contacto se crea con ID propio.
  let id = externalId
  const existingLocal = await db.get('SELECT id FROM contacts WHERE id = ?', [externalId])
  if (!existingLocal?.id && !isRistakContactId(externalId)) {
    const { contactId: resolvedId } = await resolveOrCreateContactForGhl({
      ghlContactId: externalId,
      phone: contact.phone,
      email: contact.email,
      fullName,
      source: contact.source || 'external_api',
      createdAt: contact.createdAt || contact.dateAdded || contact.created_at || null
    })
    if (resolvedId) id = resolvedId
  }
  const incomingCustomFields = hasContactCustomFieldsPayload(contact)
    ? normalizeContactCustomFields(contact)
    : contact.custom_fields !== undefined
      ? parseContactCustomFields(contact.custom_fields)
      : []
  const customFieldsJson = incomingCustomFields.length
    ? serializeContactCustomFieldsForDb(incomingCustomFields)
    : null
  const customFieldsValueSql = process.env.DATABASE_URL
    ? "COALESCE(?::jsonb, '[]'::jsonb)"
    : "COALESCE(?, '[]')"
  const phoneUpsert = await prepareContactPhoneUpsert({ contactId: id, phone: contact.phone })

  await db.run(
    `INSERT INTO contacts (
       id, phone, email, full_name, first_name, last_name, source,
       attribution_ad_name, attribution_ad_id, custom_fields, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ${customFieldsValueSql}, COALESCE(?, CURRENT_TIMESTAMP), CURRENT_TIMESTAMP)
     ON CONFLICT (id) DO UPDATE SET
       phone = excluded.phone,
       email = excluded.email,
       full_name = excluded.full_name,
       first_name = excluded.first_name,
       last_name = excluded.last_name,
       source = excluded.source,
       attribution_ad_name = COALESCE(excluded.attribution_ad_name, contacts.attribution_ad_name),
       attribution_ad_id = COALESCE(excluded.attribution_ad_id, contacts.attribution_ad_id),
       updated_at = CURRENT_TIMESTAMP`,
    [
      id,
      phoneUpsert.phone || null,
      contact.email || null,
      fullName || null,
      firstName || null,
      lastName || null,
      contact.source || 'external_api',
      contact.attribution_ad_name || null,
      contact.attribution_ad_id || null,
      customFieldsJson,
      contact.createdAt || contact.dateAdded || contact.created_at || null
    ]
  )
  await mergeAndPersistContactCustomFields({
    contactId: id,
    updates: incomingCustomFields
  })
  await finalizePreparedPhoneUpsert(phoneUpsert, id)

  return db.get('SELECT * FROM contacts WHERE id = ?', [id])
}

function getOptionalHighLevelSyncStatus(status, error = null) {
  const message = error?.message || error || ''
  return {
    provider: 'local',
    status: 'local-only',
    optionalHighLevel: {
      provider: 'highlevel',
      status,
      optional: true,
      ...(message ? { error: String(message).slice(0, 500) } : {})
    }
  }
}

function getSyncedHighLevelStatus(id) {
  return {
    provider: 'highlevel',
    status: 'synced',
    optional: true,
    id
  }
}

async function getOptionalHighLevelClient() {
  const config = await getHighLevelConfig().catch(() => null)
  if (!config?.api_token || !config?.location_id) {
    return { client: null, sync: getOptionalHighLevelSyncStatus('not_configured') }
  }

  try {
    return { client: await getGHLClient(), sync: null }
  } catch (error) {
    return { client: null, sync: getOptionalHighLevelSyncStatus('error', error) }
  }
}

function normalizeGhlApiPath(path) {
  const normalizedPath = String(path || '').trim()
  if (!normalizedPath.startsWith('/') || normalizedPath.startsWith('//') || normalizedPath.includes('..') || /^https?:\/\//i.test(normalizedPath)) {
    throw new Error('Path de GoHighLevel inválido')
  }
  return normalizedPath
}

async function getOpenApiSpec(req, res) {
  try {
    const origin = getRequestOrigin(req)
    const appId = await getExternalApiAppId()

    res.json({
    openapi: '3.1.0',
    info: {
      title: 'Ristak External API',
      version: '1.0.0',
      description: 'API autenticada para consultar y modificar datos propios de Ristak desde sistemas externos autorizados. GoHighLevel es una sincronización opcional cuando el recurso tiene espejo.'
    },
    'x-ristak-app-id': appId,
    servers: origin ? [{ url: origin }] : undefined,
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'Ristak API token'
        }
      },
      schemas: {
        ApiEnvelope: {
          type: 'object',
          properties: {
            success: { type: 'boolean' },
            data: { type: ['object', 'array', 'null'] },
            error: { type: 'string' }
          }
        }
      }
    },
    security: [{ bearerAuth: [] }],
    paths: {
      '/api/external/me': {
        get: {
          operationId: 'getAuthenticatedRistakUser',
          summary: 'Obtiene el usuario ligado al API token',
          responses: {
            200: { description: 'Usuario autenticado' },
            401: { description: 'API token inválido' }
          }
        }
      },
      '/api/external/data/tables': {
        get: {
          operationId: 'listRistakDataTables',
          summary: 'Lista tablas y columnas disponibles para integración externa',
          responses: { 200: { description: 'Tablas disponibles' } }
        }
      },
      '/api/external/data/{table}': {
        get: {
          operationId: 'queryRistakDataTable',
          summary: 'Consulta filas de una tabla de Ristak con filtros y paginación',
          parameters: [
            { name: 'table', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 500 } },
            { name: 'offset', in: 'query', schema: { type: 'integer', minimum: 0 } },
            { name: 'search', in: 'query', schema: { type: 'string' } },
            { name: 'orderBy', in: 'query', schema: { type: 'string' } },
            { name: 'orderDirection', in: 'query', schema: { type: 'string', enum: ['ASC', 'DESC'] } }
          ],
          responses: { 200: { description: 'Filas de la tabla' } }
        },
        post: {
          operationId: 'createRistakDataRow',
          summary: 'Crea una fila local en Ristak. En contacts intenta sincronizar con GoHighLevel sólo si esa integración opcional está disponible',
          parameters: [
            { name: 'table', in: 'path', required: true, schema: { type: 'string' } }
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { type: 'object', additionalProperties: true }
              }
            }
          },
          responses: { 201: { description: 'Fila creada' } }
        }
      },
      '/api/external/data/{table}/{id}': {
        get: {
          operationId: 'getRistakDataRow',
          summary: 'Obtiene una fila por id o keyColumn',
          parameters: [
            { name: 'table', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'keyColumn', in: 'query', schema: { type: 'string', default: 'id' } }
          ],
          responses: { 200: { description: 'Fila encontrada' }, 404: { description: 'Fila no encontrada' } }
        },
        put: {
          operationId: 'replaceRistakDataRow',
          summary: 'Actualiza una fila local en Ristak. En contacts intenta sincronizar con GoHighLevel sólo si esa integración opcional está disponible',
          parameters: [
            { name: 'table', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'keyColumn', in: 'query', schema: { type: 'string', default: 'id' } }
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { type: 'object', additionalProperties: true }
              }
            }
          },
          responses: { 200: { description: 'Fila actualizada' } }
        },
        patch: {
          operationId: 'patchRistakDataRow',
          summary: 'Actualiza parcialmente una fila local en Ristak. En contacts intenta sincronizar con GoHighLevel sólo si esa integración opcional está disponible',
          parameters: [
            { name: 'table', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'keyColumn', in: 'query', schema: { type: 'string', default: 'id' } }
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { type: 'object', additionalProperties: true }
              }
            }
          },
          responses: { 200: { description: 'Fila actualizada' } }
        },
        delete: {
          operationId: 'deleteRistakDataRow',
          summary: 'Elimina una fila local en Ristak. En contacts intenta eliminar el espejo de GoHighLevel sólo si esa integración opcional está disponible',
          parameters: [
            { name: 'table', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'keyColumn', in: 'query', schema: { type: 'string', default: 'id' } }
          ],
          responses: { 200: { description: 'Fila eliminada' } }
        }
      },
      '/api/external/highlevel/request': {
        post: {
          operationId: 'proxyGoHighLevelApiRequest',
          summary: 'Ejecuta una petición arbitraria a la API de GoHighLevel usando Ristak como intermediario',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['path'],
                  properties: {
                    method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], default: 'GET' },
                    path: { type: 'string', description: 'Ruta bajo services.leadconnectorhq.com, por ejemplo /contacts/search' },
                    params: { type: 'object', additionalProperties: true },
                    body: { type: 'object', additionalProperties: true },
                    version: { type: 'string' }
                  }
                }
              }
            }
          },
          responses: { 200: { description: 'Respuesta de GoHighLevel' } }
        }
      },
      '/api/external/dashboard/metrics': {
        get: {
          operationId: 'getRistakDashboardMetrics',
          summary: 'Consulta métricas generales del dashboard',
          parameters: [
            { name: 'startDate', in: 'query', schema: { type: 'string', format: 'date' } },
            { name: 'endDate', in: 'query', schema: { type: 'string', format: 'date' } }
          ],
          responses: { 200: { description: 'Métricas del dashboard' } }
        }
      },
      '/api/external/dashboard/funnel': {
        get: {
          operationId: 'getRistakDashboardFunnel',
          summary: 'Consulta el embudo de conversión',
          parameters: [
            { name: 'startDate', in: 'query', schema: { type: 'string', format: 'date' } },
            { name: 'endDate', in: 'query', schema: { type: 'string', format: 'date' } }
          ],
          responses: { 200: { description: 'Datos del embudo' } }
        }
      },
      '/api/external/dashboard/traffic-sources': {
        get: {
          operationId: 'getRistakTrafficSources',
          summary: 'Consulta fuentes de tráfico',
          parameters: [
            { name: 'startDate', in: 'query', schema: { type: 'string', format: 'date' } },
            { name: 'endDate', in: 'query', schema: { type: 'string', format: 'date' } }
          ],
          responses: { 200: { description: 'Fuentes de tráfico' } }
        }
      },
      '/api/external/reports/summary': {
        get: {
          operationId: 'getRistakReportsSummary',
          summary: 'Consulta resumen consolidado de contactos, pagos y campañas',
          parameters: [
            { name: 'from', in: 'query', schema: { type: 'string', format: 'date' } },
            { name: 'to', in: 'query', schema: { type: 'string', format: 'date' } },
            { name: 'scope', in: 'query', schema: { type: 'string', enum: ['all', 'paid', 'organic'] } }
          ],
          responses: { 200: { description: 'Resumen consolidado' } }
        }
      },
      '/api/external/reports/metrics': {
        get: {
          operationId: 'getRistakReportMetrics',
          summary: 'Consulta métricas por periodo',
          parameters: [
            { name: 'from', in: 'query', schema: { type: 'string', format: 'date' } },
            { name: 'to', in: 'query', schema: { type: 'string', format: 'date' } },
            { name: 'groupBy', in: 'query', schema: { type: 'string', enum: ['day', 'week', 'month'] } }
          ],
          responses: { 200: { description: 'Métricas por periodo' } }
        }
      },
      '/api/external/reports/contacts': {
        get: {
          operationId: 'getRistakContactsReport',
          summary: 'Consulta reporte de contactos',
          parameters: [
            { name: 'from', in: 'query', schema: { type: 'string', format: 'date' } },
            { name: 'to', in: 'query', schema: { type: 'string', format: 'date' } },
            { name: 'groupBy', in: 'query', schema: { type: 'string', enum: ['day', 'week', 'month'] } }
          ],
          responses: { 200: { description: 'Reporte de contactos' } }
        }
      },
      '/api/external/reports/payments': {
        get: {
          operationId: 'getRistakPaymentsReport',
          summary: 'Consulta reporte de pagos',
          parameters: [
            { name: 'from', in: 'query', schema: { type: 'string', format: 'date' } },
            { name: 'to', in: 'query', schema: { type: 'string', format: 'date' } }
          ],
          responses: { 200: { description: 'Reporte de pagos' } }
        }
      },
      '/api/external/reports/campaigns': {
        get: {
          operationId: 'getRistakCampaignsReport',
          summary: 'Consulta reporte de campañas',
          parameters: [
            { name: 'from', in: 'query', schema: { type: 'string', format: 'date' } },
            { name: 'to', in: 'query', schema: { type: 'string', format: 'date' } }
          ],
          responses: { 200: { description: 'Reporte de campañas' } }
        }
      },
      '/api/external/reports/contacts/list': {
        get: {
          operationId: 'getRistakContactsListReport',
          summary: 'Consulta lista filtrada de contactos para reportes',
          parameters: [
            { name: 'from', in: 'query', schema: { type: 'string', format: 'date' } },
            { name: 'to', in: 'query', schema: { type: 'string', format: 'date' } },
            { name: 'type', in: 'query', schema: { type: 'string' } }
          ],
          responses: { 200: { description: 'Lista de contactos' } }
        }
      },
      '/api/external/reports/transactions': {
        get: {
          operationId: 'getRistakTransactionsListReport',
          summary: 'Consulta lista de transacciones exitosas para reportes',
          parameters: [
            { name: 'from', in: 'query', schema: { type: 'string', format: 'date' } },
            { name: 'to', in: 'query', schema: { type: 'string', format: 'date' } }
          ],
          responses: { 200: { description: 'Lista de transacciones' } }
        }
      },
      '/api/external/contacts': {
        get: {
          operationId: 'listRistakContacts',
          summary: 'Lista contactos con paginación y filtros',
          parameters: [
            { name: 'page', in: 'query', schema: { type: 'integer', minimum: 1 } },
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 500 } },
            { name: 'search', in: 'query', schema: { type: 'string' } },
            { name: 'startDate', in: 'query', schema: { type: 'string', format: 'date' } },
            { name: 'endDate', in: 'query', schema: { type: 'string', format: 'date' } }
          ],
          responses: { 200: { description: 'Contactos' } }
        },
        post: {
          operationId: 'createRistakContact',
          summary: 'Crea un contacto en GoHighLevel y guarda el espejo local en Ristak',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    full_name: { type: 'string' },
                    email: { type: 'string' },
                    phone: { type: 'string' },
                    source: { type: 'string' }
                  }
                }
              }
            }
          },
          responses: { 201: { description: 'Contacto creado y sincronizado' } }
        }
      },
      '/api/external/contacts/search': {
        get: {
          operationId: 'searchRistakContacts',
          summary: 'Busca contactos por nombre, email o teléfono',
          parameters: [
            { name: 'q', in: 'query', required: true, schema: { type: 'string' } }
          ],
          responses: { 200: { description: 'Resultados de búsqueda' } }
        }
      },
      '/api/external/contacts/{id}': {
        get: {
          operationId: 'getRistakContactById',
          summary: 'Obtiene detalle de un contacto',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } }
          ],
          responses: { 200: { description: 'Contacto' }, 404: { description: 'Contacto no encontrado' } }
        },
        put: {
          operationId: 'updateRistakContact',
          summary: 'Actualiza un contacto en GoHighLevel y en Ristak',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } }
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { type: 'object', additionalProperties: true }
              }
            }
          },
          responses: { 200: { description: 'Contacto actualizado' }, 404: { description: 'Contacto no encontrado' } }
        },
        patch: {
          operationId: 'patchRistakContact',
          summary: 'Actualiza parcialmente un contacto en GoHighLevel y en Ristak',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } }
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { type: 'object', additionalProperties: true }
              }
            }
          },
          responses: { 200: { description: 'Contacto actualizado' }, 404: { description: 'Contacto no encontrado' } }
        },
        delete: {
          operationId: 'deleteRistakContact',
          summary: 'Elimina un contacto en GoHighLevel y en Ristak',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } }
          ],
          responses: { 200: { description: 'Contacto eliminado' }, 404: { description: 'Contacto no encontrado' } }
        }
      },
      '/api/external/contacts/{id}/journey': {
        get: {
          operationId: 'getRistakContactJourney',
          summary: 'Obtiene el journey de un contacto',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } }
          ],
          responses: { 200: { description: 'Journey del contacto' } }
        }
      },
      '/api/external/contacts/{id}/conversation': {
        get: {
          operationId: 'getRistakContactConversation',
          summary: 'Obtiene la conversacion de chat de un contacto',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'messageLimit', in: 'query', schema: { type: 'integer', minimum: 1 } },
            { name: 'beforeMessageDate', in: 'query', schema: { type: 'string' } }
          ],
          responses: { 200: { description: 'Conversacion del contacto' } }
        }
      },
      '/api/external/transactions': {
        get: {
          operationId: 'listRistakTransactions',
          summary: 'Lista transacciones con paginación y filtros',
          parameters: [
            { name: 'page', in: 'query', schema: { type: 'integer', minimum: 1 } },
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 5000 } },
            { name: 'status', in: 'query', schema: { type: 'string' } },
            { name: 'startDate', in: 'query', schema: { type: 'string', format: 'date' } },
            { name: 'endDate', in: 'query', schema: { type: 'string', format: 'date' } }
          ],
          responses: { 200: { description: 'Transacciones' } }
        }
      },
      '/api/external/transactions/stats': {
        get: {
          operationId: 'getRistakTransactionStats',
          summary: 'Consulta estadísticas de transacciones',
          parameters: [
            { name: 'startDate', in: 'query', schema: { type: 'string', format: 'date' } },
            { name: 'endDate', in: 'query', schema: { type: 'string', format: 'date' } }
          ],
          responses: { 200: { description: 'Estadísticas de transacciones' } }
        }
      },
      '/api/external/transactions/summary': {
        get: {
          operationId: 'getRistakTransactionSummary',
          summary: 'Consulta resumen financiero de transacciones',
          parameters: [
            { name: 'startDate', in: 'query', schema: { type: 'string', format: 'date' } },
            { name: 'endDate', in: 'query', schema: { type: 'string', format: 'date' } }
          ],
          responses: { 200: { description: 'Resumen de transacciones' } }
        }
      },
      '/api/external/transactions/{id}': {
        get: {
          operationId: 'getRistakTransactionById',
          summary: 'Obtiene detalle de una transacción',
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: 'string' } }
          ],
          responses: { 200: { description: 'Transacción' }, 404: { description: 'Transacción no encontrada' } }
        }
      },
      '/api/external/conversational-agent/goals/{goalId}/complete': {
        post: {
          operationId: 'completeRistakConversationalGoal',
          summary: 'Confirma con evidencia real una meta pendiente del agente conversacional',
          parameters: [
            { name: 'goalId', in: 'path', required: true, schema: { type: 'string' } },
            { name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string' } }
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['externalSource', 'externalObjectId', 'status'],
                  properties: {
                    externalSource: { type: 'string', description: 'Identificador estable del proveedor o integración de origen' },
                    externalObjectId: { type: 'string' },
                    status: { type: 'string' },
                    calendarId: { type: 'string' },
                    productId: { type: 'string' },
                    priceId: { type: 'string' },
                    amount: { type: 'number' },
                    currency: { type: 'string' }
                  }
                }
              }
            }
          },
          responses: {
            200: { description: 'Meta confirmada o reintento idempotente' },
            400: { description: 'Evidencia incompleta' },
            401: { description: 'API token inválido' },
            409: { description: 'Meta ya confirmada por otra solicitud o datos distintos' }
          }
        }
      }
    }
    })
  } catch (error) {
    res.status(500).json({
      success: false,
      error: 'No se pudo generar el schema OpenAPI'
    })
  }
}

router.get('/openapi.json', getOpenApiSpec)

router.use(requireApiToken)
// (AUTH-001 / SEC-004) limitar tasa por usuario del token tras autenticar
router.use(externalApiRateLimiter)
router.use(requireFeature('developers'))

async function listDataTables(req, res) {
  try {
    const tables = await getAccessibleDatabaseSchema()
    res.json({
      success: true,
      data: tables.map(table => ({
        name: table.name,
        columns: table.columns,
        writableColumns: table.writableColumns,
        redactedColumns: table.redactedColumns,
        canWrite: table.canWrite,
        sync: table.name === 'contacts'
          ? { provider: 'highlevel', mode: 'write-through' }
          : { provider: 'local', mode: 'local-only' }
      }))
    })
  } catch (error) {
    res.status(500).json({ success: false, error: error.message })
  }
}

async function queryDataTable(req, res) {
  try {
    const config = await resolveAccessibleTable(req.params.table)
    const limit = clampLimit(req.query.limit, 500, 50)
    const offset = Math.max(Number(req.query.offset) || 0, 0)
    const params = []
    const conditions = []
    const exposedColumns = config.queryableColumns.filter(column => !config.redactedColumns.includes(column))
    const hiddenFilters = await getHiddenContactFilters()
    const hiddenCondition = buildHiddenContactDataCondition(hiddenFilters, {
      tableAlias: 'data_row',
      tableName: config.name,
      columns: config.queryableColumns
    })
    if (hiddenCondition) conditions.push(hiddenCondition)
    const reserved = new Set(['limit', 'offset', 'search', 'orderBy', 'orderDirection', 'keyColumn'])

    for (const [key, value] of Object.entries(req.query)) {
      if (reserved.has(key) || !exposedColumns.includes(key)) continue
      conditions.push(`${quoteIdentifier(key)} = ?`)
      params.push(value)
    }

    const search = String(req.query.search || '').trim()
    if (search && exposedColumns.length) {
      conditions.push(`(${exposedColumns.map(column => `CAST(${quoteIdentifier(column)} AS TEXT) LIKE ?`).join(' OR ')})`)
      params.push(...exposedColumns.map(() => `%${search}%`))
    }

    const sortableColumns = exposedColumns.length ? exposedColumns : config.queryableColumns
    const fallbackOrder = sortableColumns.includes('created_at')
      ? 'created_at'
      : sortableColumns.includes('updated_at')
        ? 'updated_at'
        : sortableColumns[0]
    const orderBy = sortableColumns.includes(req.query.orderBy) ? req.query.orderBy : fallbackOrder
    const orderDirection = String(req.query.orderDirection || 'DESC').toUpperCase() === 'ASC' ? 'ASC' : 'DESC'
    const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''

    const [rows, countRow] = await Promise.all([
      db.all(
        `SELECT ${config.queryableColumns.map(quoteIdentifier).join(', ')}
         FROM ${quoteIdentifier(config.name)} data_row
         ${whereClause}
         ORDER BY data_row.${quoteIdentifier(orderBy)} ${orderDirection}
         LIMIT ? OFFSET ?`,
        [...params, limit, offset]
      ),
      db.get(
        `SELECT COUNT(*) AS total
         FROM ${quoteIdentifier(config.name)} data_row
         ${whereClause}`,
        params
      )
    ])

    res.json({
      success: true,
      data: sanitizeForExternal(rows),
      meta: {
        table: config.name,
        columns: config.queryableColumns,
        redactedColumns: config.redactedColumns,
        pagination: {
          limit,
          offset,
          total: Number(countRow?.total || 0)
        }
      }
    })
  } catch (error) {
    res.status(400).json({ success: false, error: error.message })
  }
}

async function getDataRow(req, res) {
  try {
    const config = await resolveAccessibleTable(req.params.table)
    const keyColumn = String(req.query.keyColumn || 'id')
    if (!config.queryableColumns.includes(keyColumn) || config.redactedColumns.includes(keyColumn)) {
      return res.status(400).json({ success: false, error: 'keyColumn no permitido' })
    }

    const hiddenFilters = await getHiddenContactFilters()
    const hiddenCondition = buildHiddenContactDataCondition(hiddenFilters, {
      tableAlias: 'data_row',
      tableName: config.name,
      columns: config.queryableColumns
    })
    const row = await db.get(
      `SELECT ${config.queryableColumns.map(quoteIdentifier).join(', ')}
       FROM ${quoteIdentifier(config.name)} data_row
       WHERE data_row.${quoteIdentifier(keyColumn)} = ?
         ${hiddenCondition ? `AND ${hiddenCondition}` : ''}`,
      [req.params.id]
    )

    if (!row) return res.status(404).json({ success: false, error: 'Fila no encontrada' })
    res.json({ success: true, data: sanitizeForExternal(row) })
  } catch (error) {
    res.status(400).json({ success: false, error: error.message })
  }
}

async function createExternalContact(req, res) {
  try {
    const payload = normalizeContactPayload(req.body)
    if (!payload.full_name && !payload.email && !payload.phone) {
      return res.status(400).json({ success: false, error: 'full_name, email o phone requerido' })
    }

    let localContact = await upsertLocalContact({
      ...payload,
      id: payload.id || generateContactId()
    })

    const { client: ghlClient, sync: fallbackSync } = await getOptionalHighLevelClient()
    if (!ghlClient) {
      return res.status(201).json({
        success: true,
        data: sanitizeForExternal(localContact),
        sync: fallbackSync
      })
    }

    try {
      const ghlResult = await ghlClient.createContact({
        name: payload.full_name || payload.email || payload.phone,
        email: payload.email,
        phone: payload.phone
      })
      const ghlContact = ghlResult.contact || ghlResult
      const ghlContactId = ghlContact.id || ghlContact._id || null
      if (!ghlContactId) {
        throw new Error('GoHighLevel no devolvió ID del contacto sincronizado.')
      }

      await linkContactToGhl(localContact.id, ghlContactId)
      localContact = await upsertLocalContact({
        ...localContact,
        ...payload,
        ...ghlContact,
        id: localContact.id
      })

      return res.status(201).json({
        success: true,
        data: sanitizeForExternal(localContact),
        sync: getSyncedHighLevelStatus(ghlContactId)
      })
    } catch (error) {
      return res.status(201).json({
        success: true,
        data: sanitizeForExternal(localContact),
        sync: getOptionalHighLevelSyncStatus('error', error)
      })
    }
  } catch (error) {
    res.status(400).json({ success: false, error: error.message })
  }
}

async function createDataRow(req, res) {
  if (req.params.table === 'contacts') return createExternalContact(req, res)

  try {
    const config = await resolveAccessibleTable(req.params.table, { write: true })
    const payload = writablePayload(req.body, config.writableColumns)

    if (config.writableColumns.includes('id') && !payload.id) {
      payload.id = crypto.randomUUID()
    }

    const columns = Object.keys(payload)
    if (!columns.length) {
      return res.status(400).json({ success: false, error: 'No hay campos permitidos para crear' })
    }

    await db.run(
      `INSERT INTO ${quoteIdentifier(config.name)} (${columns.map(quoteIdentifier).join(', ')})
       VALUES (${columns.map(() => '?').join(', ')})`,
      columns.map(column => payload[column])
    )

    const keyColumn = config.queryableColumns.includes('id') ? 'id' : columns[0]
    const row = await db.get(
      `SELECT ${config.queryableColumns.map(quoteIdentifier).join(', ')}
       FROM ${quoteIdentifier(config.name)}
       WHERE ${quoteIdentifier(keyColumn)} = ?`,
      [payload[keyColumn]]
    )

    res.status(201).json({
      success: true,
      data: sanitizeForExternal(row || payload),
      sync: { provider: 'local', status: 'local-only' }
    })
  } catch (error) {
    res.status(400).json({ success: false, error: error.message })
  }
}

async function updateExternalContact(req, res) {
  try {
    const { id } = req.params
    const existing = await db.get('SELECT * FROM contacts WHERE id = ?', [id])
    if (!existing) return res.status(404).json({ success: false, error: 'Contacto no encontrado' })

    const source = req.body?.data && typeof req.body.data === 'object' ? req.body.data : req.body
    const payload = normalizeContactPayload({ ...existing, ...source, id })
    const ghlUpdateData = {}

    if (source.full_name !== undefined || source.name !== undefined || source.first_name !== undefined || source.last_name !== undefined) {
      ghlUpdateData.name = payload.full_name
    }
    if (source.email !== undefined) ghlUpdateData.email = payload.email
    if (source.phone !== undefined) ghlUpdateData.phone = payload.phone
    if (source.source !== undefined) ghlUpdateData.source = payload.source
    if (source.tags !== undefined) ghlUpdateData.tags = source.tags
    if (source.customFields !== undefined) ghlUpdateData.customFields = source.customFields
    if (source.dnd !== undefined) {
      ghlUpdateData.dnd = source.dnd
      if (source.dndSettings !== undefined) ghlUpdateData.dndSettings = source.dndSettings
    }

    if (!Object.keys(ghlUpdateData).length) {
      return res.status(400).json({ success: false, error: 'No hay campos permitidos para actualizar' })
    }

    let localContact = await upsertLocalContact({
      ...existing,
      ...payload,
      ...(source.customFields !== undefined ? { customFields: source.customFields } : {}),
      id
    })

    const { client: ghlClient, sync: fallbackSync } = await getOptionalHighLevelClient()
    if (!ghlClient) {
      return res.json({
        success: true,
        data: sanitizeForExternal(localContact),
        sync: fallbackSync
      })
    }

    try {
      const ghlContactId = await getGhlContactIdForLocalContact(id)
      const syncPayload = {
        name: payload.full_name || localContact.full_name || localContact.email || localContact.phone,
        email: payload.email || localContact.email,
        phone: payload.phone || localContact.phone,
        ...ghlUpdateData
      }
      const ghlResult = ghlContactId
        ? await ghlClient.updateContact(ghlContactId, ghlUpdateData)
        : await ghlClient.createContact(syncPayload)
      const ghlContact = ghlResult.contact || ghlResult
      const syncedGhlContactId = ghlContact.id || ghlContact._id || ghlContactId || null
      if (!syncedGhlContactId) {
        throw new Error('GoHighLevel no devolvió ID del contacto sincronizado.')
      }

      await linkContactToGhl(localContact.id, syncedGhlContactId)
      localContact = await upsertLocalContact({
        ...localContact,
        ...payload,
        ...ghlContact,
        ...(source.customFields !== undefined ? { customFields: source.customFields } : {}),
        id: localContact.id
      })

      return res.json({
        success: true,
        data: sanitizeForExternal(localContact),
        sync: getSyncedHighLevelStatus(syncedGhlContactId)
      })
    } catch (error) {
      return res.json({
        success: true,
        data: sanitizeForExternal(localContact),
        sync: getOptionalHighLevelSyncStatus('error', error)
      })
    }
  } catch (error) {
    res.status(400).json({ success: false, error: error.message })
  }
}

async function updateDataRow(req, res) {
  if (req.params.table === 'contacts') return updateExternalContact(req, res)

  try {
    const config = await resolveAccessibleTable(req.params.table, { write: true })
    const keyColumn = String(req.query.keyColumn || 'id')
    if (!config.queryableColumns.includes(keyColumn) || config.redactedColumns.includes(keyColumn)) {
      return res.status(400).json({ success: false, error: 'keyColumn no permitido' })
    }

    const payload = writablePayload(req.body, config.writableColumns)
    delete payload[keyColumn]
    const columns = Object.keys(payload)

    if (!columns.length) {
      return res.status(400).json({ success: false, error: 'No hay campos permitidos para actualizar' })
    }

    const updates = columns.map(column => `${quoteIdentifier(column)} = ?`)
    if (config.queryableColumns.includes('updated_at')) updates.push('updated_at = CURRENT_TIMESTAMP')

    const result = await db.run(
      `UPDATE ${quoteIdentifier(config.name)}
       SET ${updates.join(', ')}
       WHERE ${quoteIdentifier(keyColumn)} = ?`,
      [...columns.map(column => payload[column]), req.params.id]
    )

    if (!result.changes) return res.status(404).json({ success: false, error: 'Fila no encontrada' })

    const row = await db.get(
      `SELECT ${config.queryableColumns.map(quoteIdentifier).join(', ')}
       FROM ${quoteIdentifier(config.name)}
       WHERE ${quoteIdentifier(keyColumn)} = ?`,
      [req.params.id]
    )

    res.json({
      success: true,
      data: sanitizeForExternal(row),
      sync: { provider: 'local', status: 'local-only' }
    })
  } catch (error) {
    res.status(400).json({ success: false, error: error.message })
  }
}

async function deleteExternalContact(req, res) {
  try {
    const { id } = req.params
    const existing = await db.get('SELECT id, full_name FROM contacts WHERE id = ?', [id])
    if (!existing) return res.status(404).json({ success: false, error: 'Contacto no encontrado' })

    const ghlContactId = await getGhlContactIdForLocalContact(id)
    await db.run('DELETE FROM contacts WHERE id = ?', [id])

    const { client: ghlClient, sync: fallbackSync } = await getOptionalHighLevelClient()
    if (!ghlClient) {
      return res.json({
        success: true,
        data: sanitizeForExternal(existing),
        sync: fallbackSync
      })
    }

    if (!ghlContactId) {
      return res.json({
        success: true,
        data: sanitizeForExternal(existing),
        sync: getOptionalHighLevelSyncStatus('not_linked')
      })
    }

    try {
      await ghlClient.deleteContact(ghlContactId)
      return res.json({
        success: true,
        data: sanitizeForExternal(existing),
        sync: getSyncedHighLevelStatus(ghlContactId)
      })
    } catch (error) {
      return res.json({
        success: true,
        data: sanitizeForExternal(existing),
        sync: getOptionalHighLevelSyncStatus('error', error)
      })
    }
  } catch (error) {
    res.status(400).json({ success: false, error: error.message })
  }
}

async function deleteDataRow(req, res) {
  if (req.params.table === 'contacts') return deleteExternalContact(req, res)

  try {
    const config = await resolveAccessibleTable(req.params.table, { write: true })
    const keyColumn = String(req.query.keyColumn || 'id')
    if (!config.queryableColumns.includes(keyColumn) || config.redactedColumns.includes(keyColumn)) {
      return res.status(400).json({ success: false, error: 'keyColumn no permitido' })
    }

    const existing = await db.get(
      `SELECT ${config.queryableColumns.map(quoteIdentifier).join(', ')}
       FROM ${quoteIdentifier(config.name)}
       WHERE ${quoteIdentifier(keyColumn)} = ?`,
      [req.params.id]
    )
    if (!existing) return res.status(404).json({ success: false, error: 'Fila no encontrada' })

    await db.run(
      `DELETE FROM ${quoteIdentifier(config.name)}
       WHERE ${quoteIdentifier(keyColumn)} = ?`,
      [req.params.id]
    )

    res.json({
      success: true,
      data: sanitizeForExternal(existing),
      sync: { provider: 'local', status: 'local-only' }
    })
  } catch (error) {
    res.status(400).json({ success: false, error: error.message })
  }
}

// (SEC-001) Recursos de GoHighLevel de SOLO LECTURA permitidos por el proxy.
// El proxy dejó de aceptar métodos de escritura y rutas arbitrarias: solo GET sobre
// estos prefijos, solo para administradores, y cada llamada queda auditada en logs.
const GHL_PROXY_READONLY_PREFIXES = [
  '/contacts', '/conversations', '/calendars', '/opportunities', '/pipelines',
  '/forms', '/campaigns', '/users', '/locations', '/businesses', '/custom-fields',
  '/custom-values', '/tags', '/funnels', '/products', '/invoices', '/payments'
]

function isAllowedGhlReadPath(path) {
  const base = String(path || '').split(/[?#]/)[0]
  return GHL_PROXY_READONLY_PREFIXES.some(prefix => base === prefix || base.startsWith(`${prefix}/`))
}

async function proxyHighLevelRequest(req, res) {
  try {
    // (SEC-001) Solo administradores pueden usar el proxy directo a GoHighLevel.
    const actor = req.user?.email || req.user?.userId || 'desconocido'
    if (req.user?.role !== 'admin') {
      logger.warn(`[GHL proxy] Acceso denegado (no admin) user=${actor} path=${req.body?.path || ''}`)
      return res.status(403).json({ success: false, code: 'admin_required', error: 'Solo un administrador puede usar el proxy de GoHighLevel.' })
    }

    // (SEC-001) Solo lectura: se fuerza GET y se rechaza cualquier método de escritura.
    const method = String(req.body.method || 'GET').toUpperCase()
    if (method !== 'GET') {
      logger.warn(`[GHL proxy] Método de escritura rechazado user=${actor} method=${method} path=${req.body?.path || ''}`)
      return res.status(403).json({ success: false, code: 'read_only', error: 'El proxy de GoHighLevel es de solo lectura: solo se permite GET.' })
    }

    const path = normalizeGhlApiPath(req.body.path)
    if (!isAllowedGhlReadPath(path)) {
      logger.warn(`[GHL proxy] Path fuera de allowlist user=${actor} path=${path}`)
      return res.status(403).json({ success: false, code: 'path_not_allowed', error: 'Ese recurso de GoHighLevel no está permitido por el proxy de solo lectura.' })
    }

    // (SEC-001) Auditoría: quién, qué método y qué ruta.
    logger.info(`[GHL proxy] AUDIT user=${actor} ${method} ${path}`)

    const ghlClient = await getGHLClient()
    const data = await ghlClient.request(path, {
      method,
      params: req.body.params || undefined,
      version: req.body.version || undefined
    })

    res.json({
      success: true,
      data: sanitizeForExternal(data),
      sync: {
        provider: 'highlevel',
        status: 'proxied',
        note: 'Solo lectura. La petición se ejecutó directo contra GoHighLevel (GET).'
      }
    })
  } catch (error) {
    res.status(502).json({ success: false, error: `No se pudo ejecutar en GoHighLevel: ${error.message}` })
  }
}

router.get('/me', async (req, res) => {
  try {
    res.json({
      success: true,
      appId: await getExternalApiAppId(),
      user: req.apiUser
    })
  } catch (error) {
    res.status(500).json({
      success: false,
      error: 'No se pudo obtener el usuario autenticado'
    })
  }
})

router.get('/data/tables', listDataTables)
router.get('/data/:table', requireExternalTableFeature, queryDataTable)
router.post('/data/:table', requireExternalTableFeature, createDataRow)
router.get('/data/:table/:id', requireExternalTableFeature, getDataRow)
router.put('/data/:table/:id', requireExternalTableFeature, updateDataRow)
router.patch('/data/:table/:id', requireExternalTableFeature, updateDataRow)
router.delete('/data/:table/:id', requireExternalTableFeature, deleteDataRow)

router.post('/highlevel/request', requireExternalFeatures('integrations'), proxyHighLevelRequest)

router.get('/dashboard/metrics', requireExternalFeatures('dashboard'), getDashboardMetrics)
router.get('/dashboard/funnel', requireExternalFeatures('dashboard', 'web_analytics'), getFunnelData)
router.get('/dashboard/traffic-sources', requireExternalFeatures('dashboard', 'web_analytics'), getTrafficSources)

router.get('/reports/summary', requireExternalFeatures('reports'), getReportsSummary)
router.get('/reports/metrics', requireExternalFeatures('reports'), getReportMetrics)
router.get('/reports/contacts', requireExternalFeatures('reports', 'contacts'), getContactsReport)
router.get('/reports/payments', requireExternalFeatures('reports', 'payments'), getPaymentsReport)
router.get('/reports/campaigns', requireExternalFeatures('reports', 'campaigns'), getCampaignsReport)
router.get('/reports/contacts/list', requireExternalFeatures('reports', 'contacts'), getContactsList)
router.get('/reports/transactions', requireExternalFeatures('reports', 'payments'), getTransactionsList)

router.get('/contacts/search', requireExternalFeatures('contacts'), searchContacts)
router.post('/contacts', requireExternalFeatures('contacts'), createExternalContact)
router.put('/contacts/:id', requireExternalFeatures('contacts'), updateExternalContact)
router.patch('/contacts/:id', requireExternalFeatures('contacts'), updateExternalContact)
router.delete('/contacts/:id', requireExternalFeatures('contacts'), deleteExternalContact)
router.get('/contacts/:id/conversation', requireExternalFeatures('contacts', 'chat'), getContactConversation)
router.get('/contacts/:id/journey', requireExternalFeatures('contacts'), getContactJourney)
router.get('/contacts/:id', requireExternalFeatures('contacts'), getContactById)
router.get('/contacts', requireExternalFeatures('contacts'), getContacts)

router.post(
  '/conversational-agent/goals/:goalId/complete',
  requireExternalFeatures('conversational_ai'),
  completeExternalConversationGoal
)

router.get('/transactions/stats', requireExternalFeatures('payments'), getTransactionStats)
router.get('/transactions/summary', requireExternalFeatures('payments'), getTransactionSummary)
router.get('/transactions/:id', requireExternalFeatures('payments'), getTransactionById)
router.get('/transactions', requireExternalFeatures('payments'), getTransactions)

export default router
