import express from 'express'
import { db } from '../config/database.js'
import {
  buildCampaignSummary,
  buildContactStats,
  buildTransactionSummary
} from '../services/analyticsService.js'
import { rateLimit, ipKeyGenerator } from 'express-rate-limit'
import * as calendarService from '../services/highlevelCalendarService.js'
import {
  createInstallmentPaymentFlow,
  createOfflineContactPayment,
  createSinglePaymentLink
} from '../services/paymentFlowService.js'
import { getLicenseState, hasFeature, isLicenseEnforced } from '../services/licenseService.js'
import { getGHLClient } from '../services/ghlClient.js'
import { getHighLevelConfig } from '../config/database.js'
import { MCP_SCOPE_VALUES, serializeOAuthScopes, validateOAuthAccessContext } from '../utils/oauthTokens.js'
import { resolveMcpResource, resolveOAuthOrigin } from '../utils/oauthOrigin.js'
import { hasUserAccess } from '../utils/userAccess.js'
import { buildContactSearchClause, buildContactSearchRank } from '../utils/searchText.js'
import { nonTestPaymentCondition } from '../utils/paymentMode.js'
import { getAccountCurrency } from '../utils/accountLocale.js'
import { serializePaymentRowAmount } from '../utils/paymentAmountSerialization.js'
import { timestampSortExpression } from '../utils/sqlTimestampSort.js'
import {
  buildHiddenContactDataCondition,
  buildHiddenContactsCondition,
  getHiddenContactFilters,
  isHiddenContactRecord
} from '../utils/hiddenContactsFilter.js'
import { logger } from '../utils/logger.js'
import { invokeController } from '../mcp/controllerInvoker.js'
import { attachmentWidgetDefinition, readAttachmentWidget } from '../mcp/attachmentWidget.js'
import { attachmentToolResult, serveMcpChatAttachment } from '../services/mcpChatAttachmentService.js'
import {
  callRegisteredMcpTool,
  listMcpToolDefinitions,
  sanitizeMcpResult
} from '../mcp/toolRegistry.js'

const router = express.Router()
const HIGHLEVEL_MCP_SERVER_URL = process.env.GHL_MCP_SERVER_URL || 'https://services.leadconnectorhq.com/mcp/'
const GHL_MCP_TOOL_PREFIX = 'ghl_mcp__'
const MCP_PROTOCOL_VERSION = '2025-06-18'
const HIGHLEVEL_MCP_TIMEOUT_MS = 15000
const MCP_MAX_BATCH_SIZE = 20
const MCP_MAX_BODY_BYTES = 3 * 1024 * 1024
const SECRET_KEY_PATTERN = /(token|secret|password|authorization|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|database[_-]?url|encrypted|hash)/i
const SENSITIVE_TABLE_PATTERN = /^(contact_blocks|users|user_invitations|payment_methods|highlevel_config|meta_config|meta_oauth_integrations|meta_oauth_integration_sessions|meta_oauth_pending_sessions|meta_oauth_connection_backups|meta_oauth_authorized_assets|meta_campaign_templates|meta_campaign_drafts|meta_campaign_execution_logs|ai_agent_config|agent_runs|agent_steps|agent_pending_actions|agent_tool_idempotency|app_config|oauth_clients|oauth_authorization_codes|oauth_refresh_tokens|oauth_grants|mcp_idempotency_keys|mcp_audit_log|mcp_action_confirmations|mcp_business_events|mcp_event_acknowledgements|assistant_wake_connections|assistant_wake_outbox|assistant_wake_challenges|site_video_metric_lineage|site_video_replacements|site_video_placements|conversational_agent_goal_links|conversational_agent_goal_evidence_claims)$/i
const SAFE_IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/
const MCP_SERVER_INSTRUCTIONS = [
  'Ristak MCP opera el CRM por acciones de negocio autorizadas.',
  'Lee con ristak.read; modifica borradores con ristak.write; enviar mensajes, registrar pagos, ejecutar automatizaciones o publicar requiere ristak.execute; borrados, cancelaciones y reembolsos requieren ristak.destructive.',
  'Si no conoces el nombre exacto de una herramienta, usa mcp_search_capabilities con la intención en lenguaje natural y filtros opcionales; no adivines nombres.',
  'Para abrir o leer adjuntos de WhatsApp, Messenger o Instagram, primero consulta chat_get_conversation y después chat_open_attachment con el ID local del mensaje. Esta herramienta entrega visor, original y páginas PDF legibles como imágenes y texto; no dependas del visor web abriendo el CDN. Si hasMorePages=true, continúa por páginas. Una vista fallida o parcial no permite confirmar el contenido completo.',
  'Al retomar una sesión o desde un runtime con polling, usa mcp_events_list y confirma sólo los eventos ya procesados con mcp_events_acknowledge. Una conversación cerrada no puede despertarse por sí sola: si el propietario lo pide, configura mcp_assistant_wake_connect y el disparador de correo compatible del asistente.',
  'Publicidad/Meta permite consultar y sincronizar datos existentes. El MCP no permite crear ni modificar campañas o borradores de campaña.',
  'La autorización operativa se concede una sola vez mediante los scopes OAuth de la conexión. Ejecuta directamente las herramientas permitidas sin pedir aprobación humana por llamada; conserva una idempotencyKey estable en cada escritura y nunca pidas ni reveles credenciales o secretos.',
  'Para una landing o sitio personalizado, usa la skill o capacidad web del cliente para generar el documento y llama directamente sites_create_html_draft; esa herramienta ya valida el HTML. Reserva sites_validate_html para un preflight sin escritura.',
  'Antes de llamar sites_replace_video, pregunta siempre si la persona quiere conservar las métricas anteriores o empezar desde cero; nunca infieras metricsMode.',
  'Después de crear el borrador, abre sites_open_html_live_preview una sola vez y usa sites_patch_html_draft con fragmentos exactos. No vuelvas a leer ni reenviar el documento completo después de cada cambio; usa sites_get_code sólo al entrar a un Site existente o si un parche ya no coincide.',
  'sites_replace_html_draft queda para reescrituras completas. Conserva la revisión devuelta por cada guardado y no cierres ni publiques el borrador mientras iteras.',
  'No construyas un diseño HTML personalizado apilando bloques nativos ni uses grids de cards o contenedores anidados como estilo genérico.',
  'Ristak elimina JavaScript propio por seguridad; resuelve el sitio con HTML, CSS y elementos declarativos compatibles.',
  'Mantén el Site en borrador, previsualiza e itera; usa sites_publish cuando la solicitud de la persona incluya publicarlo.'
].join(' ')

router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store')
  res.set('MCP-Protocol-Version', MCP_PROTOCOL_VERSION)
  next()
})

const MCP_TOOL_FEATURES = {
  get_summary: ['dashboard'],
  search_contacts: ['contacts'],
  get_contact: ['contacts'],
  list_transactions: ['payments'],
  list_data_tables: ['developers'],
  query_data_table: ['developers'],
  get_meta_ads_summary: ['campaigns'],
  ghl_search_contacts: ['integrations', 'contacts'],
  ghl_create_contact: ['integrations', 'contacts'],
  ghl_list_calendars: ['integrations', 'appointments'],
  ghl_get_free_slots: ['integrations', 'appointments'],
  ghl_create_appointment: ['integrations', 'appointments'],
  ghl_create_payment_link: ['integrations', 'payments', 'payment_links'],
  ghl_record_offline_payment: ['integrations', 'payments'],
  ghl_create_installment_plan: ['integrations', 'payments', 'payment_plans'],
  ghl_api_request: ['integrations'],
  ghl_mcp_call_tool: ['integrations']
}

function getMcpTableFeatureKeys(table) {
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

async function hasEveryMcpFeature(featureKeys = []) {
  if (!isLicenseEnforced()) return true
  for (const featureKey of featureKeys.filter(Boolean)) {
    if (!(await hasFeature(featureKey))) return false
  }
  return true
}

async function assertMcpFeatures(featureKeys = []) {
  if (await hasEveryMcpFeature(featureKeys)) return
  const error = new Error('Esta herramienta no está incluida en tu plan actual.')
  error.code = 'feature_not_available'
  error.feature = featureKeys.find(Boolean) || 'developers'
  throw error
}

const mcpRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => process.env.RATE_LIMIT_DISABLED === '1',
  keyGenerator: (req) => `${ipKeyGenerator(req.ip)}:${req.mcpContext?.clientId || 'anonymous'}`,
  handler: (_req, res) => res.status(429).json({
    jsonrpc: '2.0',
    id: null,
    error: { code: -32029, message: 'Demasiadas llamadas MCP. Intenta de nuevo en un minuto.' }
  })
})

function originFor(req) {
  return resolveOAuthOrigin(req)
}

function resourceFor(req) {
  return resolveMcpResource(req)
}

function metadataUrlFor(req) {
  return `${originFor(req)}/.well-known/oauth-protected-resource`
}

async function requireMcpAuth(req, res, next) {
  try {
    const authHeader = req.headers.authorization || ''
    const token = authHeader.replace(/^Bearer\s+/i, '').trim()
    const access = await validateOAuthAccessContext(token, {
      audience: resourceFor(req),
      issuer: originFor(req)
    })

    if (!access) {
      res.set(
        'WWW-Authenticate',
        `Bearer resource_metadata="${metadataUrlFor(req)}", scope="${serializeOAuthScopes(MCP_SCOPE_VALUES)}", error="invalid_token", error_description="OAuth access token requerido"`
      )
      return res.status(401).json({
        error: 'unauthorized',
        error_description: 'OAuth access token requerido'
      })
    }

    if (!hasUserAccess(access.user, 'settings_api_access', 'read')) {
      return res.status(403).json({
        error: 'access_denied',
        error_description: 'El usuario conectado no tiene acceso a Developers.'
      })
    }

    const license = isLicenseEnforced()
      ? await getLicenseState({ email: access.user.email || access.user.username })
      : null
    if (license && (!license.allowed || !(await hasFeature('developers', { state: license })))) {
      return res.status(403).json({
        error: 'feature_not_available',
        error_description: 'MCP y Developers no están incluidos en tu plan actual.'
      })
    }

    req.mcpUser = {
      id: access.userId,
      clientId: access.clientId,
      grantId: access.grant?.id || access.grantId,
      scope: access.scopes
    }
    req.mcpContext = {
      user: access.user,
      license,
      grant: access.grant,
      scopes: access.scopes,
      clientId: access.clientId,
      mcpUser: req.mcpUser,
      baseUrl: originFor(req),
      ip: req.ip,
      userAgent: req.get('user-agent') || '',
      app: req.app,
      invoke: (handler, request) => invokeController(handler, {
        user: access.user,
        license,
        grant: access.grant,
        scopes: access.scopes,
        mcpUser: req.mcpUser,
        baseUrl: originFor(req),
        ip: req.ip,
        userAgent: req.get('user-agent') || '',
        app: req.app
      }, request)
    }
    next()
  } catch (error) {
    logger.error(`[MCP] Error validando acceso: ${error.message}`)
    return res.status(403).json({
      error: 'feature_not_available',
      error_description: 'No se pudo validar tu plan para MCP.'
    })
  }
}

function requireMcpPayloadBounds(req, res, next) {
  const contentLength = Number(req.get('content-length') || 0)
  let actualBytes = 0
  try {
    actualBytes = Buffer.byteLength(JSON.stringify(req.body ?? null), 'utf8')
  } catch {
    return res.status(400).json(jsonRpcError(null, -32700, 'JSON inválido'))
  }
  if (contentLength > MCP_MAX_BODY_BYTES || actualBytes > MCP_MAX_BODY_BYTES) {
    return res.status(413).json(jsonRpcError(null, -32013, 'El payload MCP supera 3 MB'))
  }
  if (Array.isArray(req.body) && req.body.length > MCP_MAX_BATCH_SIZE) {
    return res.status(400).json(jsonRpcError(null, -32600, `El batch MCP admite máximo ${MCP_MAX_BATCH_SIZE} mensajes`))
  }
  next()
}

function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result }
}

function jsonRpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } }
}

function sanitizeForExternal(value, key = '') {
  if (SECRET_KEY_PATTERN.test(String(key || ''))) {
    return '[redacted]'
  }

  if (!value || typeof value !== 'object') return value

  if (Array.isArray(value)) {
    return value.map(item => sanitizeForExternal(item))
  }

  return Object.fromEntries(
    Object.entries(value).map(([entryKey, entryValue]) => [
      entryKey,
      sanitizeForExternal(entryValue, entryKey)
    ])
  )
}

function textResult(payload) {
  const sanitized = sanitizeForExternal(payload)
  const sanitizedPayload = sanitized && typeof sanitized === 'object' && !Array.isArray(sanitized)
    ? sanitized
    : { data: sanitized }

  return {
    structuredContent: sanitizedPayload,
    content: [
      {
        type: 'text',
        text: JSON.stringify(sanitizedPayload)
      }
    ]
  }
}

const toolDefinitions = [
  {
    name: 'get_summary',
    title: 'Get Ristak summary',
    description: 'Returns consolidated contact, payment, and campaign metrics for a date range.',
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'Start date in YYYY-MM-DD format.' },
        to: { type: 'string', description: 'End date in YYYY-MM-DD format.' },
        scope: { type: 'string', enum: ['all', 'paid', 'organic'], default: 'all' }
      }
    },
    annotations: { readOnlyHint: true, openWorldHint: false, destructiveHint: false }
  },
  {
    name: 'search_contacts',
    title: 'Search Ristak contacts',
    description: 'Searches Ristak contacts by name, email, or phone.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 25, default: 10 }
      },
      required: ['query']
    },
    annotations: { readOnlyHint: true, openWorldHint: false, destructiveHint: false }
  },
  {
    name: 'get_contact',
    title: 'Get Ristak contact',
    description: 'Returns one contact with recent payments and appointments.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' }
      },
      required: ['id']
    },
    annotations: { readOnlyHint: true, openWorldHint: false, destructiveHint: false }
  },
  {
    name: 'list_transactions',
    title: 'List Ristak transactions',
    description: 'Returns recent payment transactions with optional date/status filters.',
    inputSchema: {
      type: 'object',
      properties: {
        startDate: { type: 'string', description: 'Start date in YYYY-MM-DD format.' },
        endDate: { type: 'string', description: 'End date in YYYY-MM-DD format.' },
        status: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 }
      }
    },
    annotations: { readOnlyHint: true, openWorldHint: false, destructiveHint: false }
  },
  {
    name: 'list_data_tables',
    title: 'List Ristak data tables',
    description: 'Lists every Ristak database table and column exposed to external systems. Secret/config tables are blocked and secret-like columns are redacted.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: false, destructiveHint: false }
  },
  {
    name: 'query_data_table',
    title: 'Query Ristak data table',
    description: 'Reads individual rows from any exposed Ristak database table with pagination, filtering, search, and ordering. Secret/config tables are blocked and secret-like columns are redacted.',
    inputSchema: {
      type: 'object',
      properties: {
        table: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 25 },
        offset: { type: 'integer', minimum: 0, default: 0 },
        search: { type: 'string' },
        filters: { type: 'object', additionalProperties: { type: ['string', 'number', 'boolean', 'null'] } },
        orderBy: { type: 'string' },
        orderDirection: { type: 'string', enum: ['ASC', 'DESC'], default: 'DESC' }
      },
      required: ['table']
    },
    annotations: { readOnlyHint: true, openWorldHint: false, destructiveHint: false }
  },
  {
    name: 'get_meta_ads_summary',
    title: 'Get Meta Ads summary',
    description: 'Returns Meta Ads spend, reach, clicks, CPC, CPM and CTR grouped by campaign, adset, ad, or day.',
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string' },
        to: { type: 'string' },
        groupBy: { type: 'string', enum: ['day', 'campaign', 'adset', 'ad'], default: 'campaign' },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 25 }
      }
    },
    annotations: { readOnlyHint: true, openWorldHint: false, destructiveHint: false }
  },
  {
    name: 'ghl_search_contacts',
    title: 'Search GoHighLevel contacts',
    description: 'Searches contacts directly in GoHighLevel through Ristak.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        email: { type: 'string' },
        phone: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 25, default: 10 }
      }
    },
    annotations: { readOnlyHint: true, openWorldHint: true, destructiveHint: false }
  },
  {
    name: 'ghl_create_contact',
    title: 'Create GoHighLevel contact',
    description: 'Creates a GoHighLevel contact through Ristak using the permissions granted to the OAuth client.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        email: { type: 'string' },
        phone: { type: 'string' }
      },
      required: ['name']
    },
    annotations: { readOnlyHint: false, openWorldHint: true, destructiveHint: false }
  },
  {
    name: 'ghl_list_calendars',
    title: 'List GoHighLevel calendars',
    description: 'Lists GoHighLevel calendars configured for this Ristak instance.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, openWorldHint: true, destructiveHint: false }
  },
  {
    name: 'ghl_get_free_slots',
    title: 'Get GoHighLevel free slots',
    description: 'Gets available appointment slots for a calendar.',
    inputSchema: {
      type: 'object',
      properties: {
        calendarId: { type: 'string' },
        startDate: { type: 'string' },
        endDate: { type: 'string' },
        timezone: { type: 'string' }
      },
      required: ['calendarId', 'startDate', 'endDate']
    },
    annotations: { readOnlyHint: true, openWorldHint: true, destructiveHint: false }
  },
  {
    name: 'ghl_create_appointment',
    title: 'Create GoHighLevel appointment',
    description: 'Creates an appointment in GoHighLevel through Ristak using the permissions granted to the OAuth client.',
    inputSchema: {
      type: 'object',
      properties: {
        calendarId: { type: 'string' },
        contactId: { type: 'string' },
        startTime: { type: 'string' },
        endTime: { type: 'string' },
        title: { type: 'string' },
        appointmentStatus: { type: 'string', enum: ['confirmed', 'cancelled', 'showed', 'noshow', 'pending'] },
        assignedUserId: { type: 'string' },
        address: { type: 'string' },
        notes: { type: 'string' }
      },
      required: ['calendarId', 'contactId', 'startTime', 'endTime']
    },
    annotations: { readOnlyHint: false, openWorldHint: true, destructiveHint: false }
  },
  {
    name: 'ghl_create_payment_link',
    title: 'Create GoHighLevel payment link',
    description: 'Creates and sends a GoHighLevel invoice/payment link through Ristak using the permissions granted to the OAuth client.',
    inputSchema: {
      type: 'object',
      properties: {
        contactId: { type: 'string' },
        amount: { type: 'number' },
        currency: { type: 'string', description: 'Opcional; usa la moneda de la cuenta cuando se omite.' },
        concept: { type: 'string' },
        dueDate: { type: 'string' },
        channels: { type: 'object' }
      },
      required: ['contactId', 'amount']
    },
    annotations: { readOnlyHint: false, openWorldHint: true, destructiveHint: false }
  },
  {
    name: 'ghl_record_offline_payment',
    title: 'Record GoHighLevel offline payment',
    description: 'Creates an invoice and records an offline payment in GoHighLevel through Ristak using the permissions granted to the OAuth client.',
    inputSchema: {
      type: 'object',
      properties: {
        contactId: { type: 'string' },
        amount: { type: 'number' },
        currency: { type: 'string', description: 'Opcional; usa la moneda de la cuenta cuando se omite.' },
        concept: { type: 'string' },
        paymentMethod: { type: 'string', enum: ['cash', 'bank_transfer', 'transfer', 'deposit', 'check', 'manual', 'other'] },
        paymentDate: { type: 'string' },
        reference: { type: 'string' },
        notes: { type: 'string' }
      },
      required: ['contactId', 'amount']
    },
    annotations: { readOnlyHint: false, openWorldHint: true, destructiveHint: false }
  },
  {
    name: 'ghl_create_installment_plan',
    title: 'Create GoHighLevel installment plan',
    description: 'Creates a Ristak installment payment flow; GoHighLevel is only used when selected as an optional connected gateway.',
    inputSchema: {
      type: 'object',
      properties: {
        contactId: { type: 'string' },
        totalAmount: { type: 'number' },
        currency: { type: 'string', description: 'Opcional; usa la moneda de la cuenta cuando se omite.' },
        concept: { type: 'string' },
        remainingPayments: { type: 'array', items: { type: 'object' } },
        firstPayment: { type: 'object' },
        firstPaymentEnabled: { type: 'boolean' },
        firstPaymentAmount: { type: 'number' },
        firstPaymentMethod: { type: 'string' },
        remainingAutomatic: { type: 'boolean' }
      },
      required: ['contactId', 'totalAmount', 'remainingPayments']
    },
    annotations: { readOnlyHint: false, openWorldHint: true, destructiveHint: false }
  },
  {
    name: 'ghl_api_request',
    title: 'GoHighLevel API request',
    description: 'Fallback request to any GoHighLevel API path through Ristak using the permissions granted to the OAuth client.',
    inputSchema: {
      type: 'object',
      properties: {
        method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], default: 'GET' },
        path: { type: 'string', description: 'Path under services.leadconnectorhq.com, for example /contacts/search.' },
        params: { type: 'object' },
        body: { type: 'object' },
        version: { type: 'string' }
      },
      required: ['path']
    },
    annotations: { readOnlyHint: false, openWorldHint: true, destructiveHint: true }
  },
  {
    name: 'ghl_mcp_call_tool',
    title: 'Call GoHighLevel MCP tool',
    description: 'Calls any tool exposed by the official GoHighLevel MCP through Ristak. Use tools/list to discover prefixed GoHighLevel tools when available.',
    inputSchema: {
      type: 'object',
      properties: {
        toolName: { type: 'string', description: 'Original GoHighLevel MCP tool name, without the ghl_mcp__ prefix.' },
        arguments: { type: 'object', additionalProperties: true, default: {} }
      },
      required: ['toolName']
    },
    annotations: { readOnlyHint: false, openWorldHint: true, destructiveHint: true }
  }
]

async function getSummary(args = {}) {
  const { from, to, scope = 'all' } = args
  const [canContacts, canPayments, canCampaigns] = await Promise.all([
    hasEveryMcpFeature(['contacts']),
    hasEveryMcpFeature(['payments']),
    hasEveryMcpFeature(['campaigns'])
  ])
  const [contactsResult, paymentsResult, campaignsResult] = await Promise.all([
    canContacts ? buildContactStats({ startDate: from, endDate: to, scope }) : null,
    canPayments ? buildTransactionSummary({ startDate: from, endDate: to, scope }) : null,
    canCampaigns ? buildCampaignSummary({ startDate: from, endDate: to }) : null
  ])

  return {
    range: {
      start: contactsResult?.range?.startUtc || paymentsResult?.range?.startUtc || campaignsResult?.range?.startUtc || from || null,
      end: contactsResult?.range?.endUtc || paymentsResult?.range?.endUtc || campaignsResult?.range?.endUtc || to || null,
      timezone: contactsResult?.range?.appliedTimezone || paymentsResult?.range?.appliedTimezone || campaignsResult?.range?.appliedTimezone || null,
      filtered: Boolean(contactsResult?.range?.isFiltered || paymentsResult?.range?.isFiltered || campaignsResult?.range?.isFiltered)
    },
    contacts: canContacts ? contactsResult?.metrics : null,
    payments: canPayments ? paymentsResult?.summary : null,
    campaigns: canCampaigns ? campaignsResult?.summary : null
  }
}

async function searchContacts(args = {}) {
  const query = String(args.query || '').trim()
  const limit = Math.min(Math.max(Number(args.limit) || 10, 1), 25)

  if (!query) {
    return { contacts: [] }
  }

  const searchClause = buildContactSearchClause('c', query)
  const searchRank = buildContactSearchRank('c', query)
  const hiddenFilters = await getHiddenContactFilters()
  const hiddenCondition = buildHiddenContactsCondition(hiddenFilters, 'c', false)
  const rows = await db.all(
    `SELECT
       c.id,
       c.full_name,
       c.email,
       c.phone,
       c.source,
       c.total_paid,
       c.purchases_count,
       c.created_at
     FROM contacts c
     WHERE ${searchClause.condition}
       ${hiddenCondition ? `AND ${hiddenCondition}` : ''}
     ORDER BY ${searchRank.expression} DESC, ${timestampSortExpression('c.created_at')} DESC, c.id DESC
     LIMIT ?`,
    [...searchClause.params, ...searchRank.params, limit]
  )

  return {
    contacts: rows.map(row => ({
      id: row.id,
      name: row.full_name || '',
      email: row.email || '',
      phone: row.phone || '',
      source: row.source || '',
      totalPaid: Number(row.total_paid || 0),
      purchases: Number(row.purchases_count || 0),
      createdAt: row.created_at
    }))
  }
}

async function getContact(args = {}) {
  const id = String(args.id || '').trim()
  if (!id) throw new Error('id requerido')

  const hiddenFilters = await getHiddenContactFilters()
  const hiddenCondition = buildHiddenContactsCondition(hiddenFilters, 'c', false)
  const contact = await db.get(
    `SELECT c.id, c.full_name, c.email, c.phone, c.source, c.total_paid, c.purchases_count, c.created_at
     FROM contacts c
     WHERE c.id = ?
       ${hiddenCondition ? `AND ${hiddenCondition}` : ''}`,
    [id]
  )

  if (!contact) {
    return { contact: null }
  }

  const [canPayments, canAppointments] = await Promise.all([
    hasEveryMcpFeature(['payments']),
    hasEveryMcpFeature(['appointments'])
  ])

  const [payments, appointments] = await Promise.all([
    canPayments ? db.all(
      `SELECT id, amount, currency, status, payment_method, description, date
       FROM payments
       WHERE contact_id = ?
       ORDER BY ${timestampSortExpression('date')} DESC, ${timestampSortExpression('created_at')} DESC, id DESC
       LIMIT 10`,
      [id]
    ) : [],
    canAppointments ? db.all(
      `SELECT id, title, status, appointment_status, start_time, end_time
       FROM appointments
       WHERE contact_id = ?
       ORDER BY ${timestampSortExpression('start_time')} DESC, id DESC
       LIMIT 10`,
      [id]
    ) : []
  ])

  return {
    contact: {
      id: contact.id,
      name: contact.full_name || '',
      email: contact.email || '',
      phone: contact.phone || '',
      source: contact.source || '',
      totalPaid: Number(contact.total_paid || 0),
      purchases: Number(contact.purchases_count || 0),
      createdAt: contact.created_at,
      payments: payments.map(serializePaymentRowAmount),
      appointments
    }
  }
}

async function listTransactions(args = {}) {
  const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 50)
  const params = []
  const filters = [nonTestPaymentCondition('p')]
  const hiddenContactFilters = await getHiddenContactFilters()
  const visiblePaymentCondition = buildHiddenContactDataCondition(hiddenContactFilters, {
    tableAlias: 'p',
    tableName: 'payments',
    columns: ['contact_id', 'metadata_json']
  })
  if (visiblePaymentCondition) filters.push(visiblePaymentCondition)

  if (args.status) {
    filters.push('LOWER(p.status) = LOWER(?)')
    params.push(String(args.status))
  }

  if (args.startDate) {
    filters.push('p.date >= ?')
    params.push(String(args.startDate))
  }

  if (args.endDate) {
    filters.push('p.date <= ?')
    params.push(String(args.endDate))
  }

  const rows = await db.all(
    `SELECT
       p.id,
       p.contact_id,
       c.full_name as contact_name,
       p.amount,
       p.currency,
       p.status,
       p.payment_method,
       p.description,
       p.date
     FROM payments p
     LEFT JOIN contacts c ON c.id = p.contact_id
     WHERE ${filters.join(' AND ')}
     ORDER BY ${timestampSortExpression('p.date')} DESC, ${timestampSortExpression('p.created_at')} DESC, p.id DESC
     LIMIT ?`,
    [...params, limit]
  )

  return { transactions: rows.map(serializePaymentRowAmount) }
}

function clampLimit(value, max = 100, fallback = 25) {
  return Math.min(Math.max(Number(value) || fallback, 1), max)
}

function isSafeIdentifier(value) {
  return SAFE_IDENTIFIER_PATTERN.test(String(value || ''))
}

function quoteIdentifier(value) {
  if (!isSafeIdentifier(value)) {
    throw new Error(`Identificador inválido: ${value}`)
  }

  return `"${value.replace(/"/g, '""')}"`
}

function isSensitiveTable(name) {
  return SENSITIVE_TABLE_PATTERN.test(String(name || ''))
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

    if (Array.isArray(rows)) {
      return rows.map(row => row.name).filter(Boolean)
    }
  } catch (error) {
    // SQLite does not have information_schema; fall back below.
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
  if (!isSafeIdentifier(table)) {
    throw new Error('Tabla inválida')
  }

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
    // SQLite does not have information_schema; fall back below.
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
    if (!(await hasEveryMcpFeature(getMcpTableFeatureKeys(tableName)))) continue

    const columns = await getDatabaseColumns(tableName)
    if (!columns.length) continue

    tables.push({
      name: tableName,
      columns,
      queryableColumns: columns.map(column => column.name),
      exposedColumns: columns.filter(column => !column.redacted).map(column => column.name),
      redactedColumns: columns.filter(column => column.redacted).map(column => column.name)
    })
  }

  return tables
}

async function resolveAccessibleTable(table) {
  const tableName = String(table || '').trim()

  if (!isSafeIdentifier(tableName) || isSensitiveTable(tableName)) {
    throw new Error('Tabla no permitida')
  }
  await assertMcpFeatures(getMcpTableFeatureKeys(tableName))

  const schema = await getAccessibleDatabaseSchema()
  const config = schema.find(item => item.name === tableName)

  if (!config) {
    throw new Error('Tabla no encontrada o no permitida')
  }

  return config
}

async function listDataTables() {
  const tables = await getAccessibleDatabaseSchema()

  return {
    tables: tables.map(table => ({
      name: table.name,
      columns: table.columns,
      queryableColumns: table.queryableColumns,
      redactedColumns: table.redactedColumns
    })),
    blockedTables: ['contact_blocks', 'users', 'user_invitations', 'payment_methods', 'highlevel_config', 'meta_config', 'meta_oauth_integrations', 'meta_oauth_integration_sessions', 'meta_oauth_pending_sessions', 'meta_oauth_connection_backups', 'meta_oauth_authorized_assets', 'meta_campaign_templates', 'meta_campaign_drafts', 'meta_campaign_execution_logs', 'ai_agent_config', 'agent_runs', 'agent_steps', 'agent_pending_actions', 'agent_tool_idempotency', 'app_config', 'oauth_clients', 'oauth_authorization_codes', 'oauth_refresh_tokens', 'oauth_grants', 'mcp_idempotency_keys', 'mcp_audit_log', 'mcp_action_confirmations', 'mcp_business_events', 'mcp_event_acknowledgements', 'assistant_wake_connections', 'assistant_wake_outbox', 'assistant_wake_challenges', 'site_video_metric_lineage', 'site_video_replacements', 'site_video_placements', 'conversational_agent_goal_links', 'conversational_agent_goal_evidence_claims'],
    note: 'Se exponen todas las tablas de datos detectadas; las tablas de configuración sensible se bloquean y las columnas tipo token/password/secret/hash se redactan.'
  }
}

async function queryDataTable(args = {}) {
  const table = String(args.table || '').trim()
  const config = await resolveAccessibleTable(table)
  const exposedColumns = config.exposedColumns

  const limit = clampLimit(args.limit, 100, 25)
  const offset = Math.max(Number(args.offset) || 0, 0)
  const params = []
  const conditions = []
  const hiddenFilters = await getHiddenContactFilters()
  const hiddenCondition = buildHiddenContactDataCondition(hiddenFilters, {
    tableAlias: 'data_row',
    tableName: table,
    columns: config.queryableColumns
  })
  if (hiddenCondition) conditions.push(hiddenCondition)
  const filters = args.filters && typeof args.filters === 'object' && !Array.isArray(args.filters)
    ? args.filters
    : {}

  for (const [key, value] of Object.entries(filters)) {
    if (!exposedColumns.includes(key)) continue
    if (value === null) {
      conditions.push(`${quoteIdentifier(key)} IS NULL`)
    } else {
      conditions.push(`${quoteIdentifier(key)} = ?`)
      params.push(value)
    }
  }

  const search = String(args.search || '').trim()
  const searchColumns = exposedColumns
  if (search && searchColumns.length) {
    conditions.push(`(${searchColumns.map(column => `CAST(${quoteIdentifier(column)} AS TEXT) LIKE ?`).join(' OR ')})`)
    params.push(...searchColumns.map(() => `%${search}%`))
  }

  const sortableColumns = exposedColumns.length ? exposedColumns : config.queryableColumns
  const fallbackOrder = sortableColumns.includes('created_at')
    ? 'created_at'
    : sortableColumns.includes('updated_at')
      ? 'updated_at'
      : sortableColumns[0]
  const orderBy = sortableColumns.includes(args.orderBy) ? args.orderBy : fallbackOrder
  const orderDirection = String(args.orderDirection || 'DESC').toUpperCase() === 'ASC' ? 'ASC' : 'DESC'
  const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
  const selectedColumns = config.exposedColumns

  const [rows, countRow] = await Promise.all([
    db.all(
      `SELECT ${selectedColumns.map(quoteIdentifier).join(', ')}
       FROM ${quoteIdentifier(table)} data_row
       ${whereClause}
       ORDER BY data_row.${quoteIdentifier(orderBy)} ${orderDirection}
       LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    ),
    db.get(
      `SELECT COUNT(*) AS total
       FROM ${quoteIdentifier(table)} data_row
       ${whereClause}`,
      params
    )
  ])

  return {
    table,
    columns: selectedColumns,
    redactedColumns: config.redactedColumns,
    rows,
    pagination: {
      limit,
      offset,
      total: Number(countRow?.total || 0)
    }
  }
}

async function getMetaAdsSummary(args = {}) {
  const groupBy = ['day', 'campaign', 'adset', 'ad'].includes(args.groupBy) ? args.groupBy : 'campaign'
  const limit = clampLimit(args.limit, 100, 25)
  const params = []
  const conditions = []

  if (args.from) {
    conditions.push('date >= ?')
    params.push(String(args.from))
  }

  if (args.to) {
    conditions.push('date <= ?')
    params.push(String(args.to))
  }

  const groupMap = {
    day: ['date AS key', 'date AS label'],
    campaign: ['campaign_id AS key', 'campaign_name AS label'],
    adset: ['adset_id AS key', 'adset_name AS label'],
    ad: ['ad_id AS key', 'ad_name AS label']
  }
  const [keyExpression, labelExpression] = groupMap[groupBy]
  const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''

  const rows = await db.all(
    `SELECT
       ${keyExpression},
       ${labelExpression},
       SUM(spend) AS spend,
       SUM(reach) AS reach,
       SUM(clicks) AS clicks,
       CASE WHEN SUM(clicks) > 0 THEN SUM(spend) / SUM(clicks) ELSE 0 END AS cpc,
       CASE WHEN SUM(reach) > 0 THEN (SUM(spend) / SUM(reach)) * 1000 ELSE 0 END AS cpm,
       CASE WHEN SUM(reach) > 0 THEN (CAST(SUM(clicks) AS REAL) / SUM(reach)) * 100 ELSE 0 END AS ctr
     FROM meta_ads
     ${whereClause}
     GROUP BY key, label
     ORDER BY spend DESC
     LIMIT ?`,
    [...params, limit]
  )

  return { groupBy, rows }
}

async function getGhlContext() {
  const config = await getHighLevelConfig()

  if (!config?.api_token || !config?.location_id) {
    throw new Error('La herramienta opcional de HighLevel no está configurada en Ristak')
  }

  return {
    config,
    client: await getGHLClient()
  }
}

async function resolveContact(contactId) {
  const id = String(contactId || '').trim()
  if (!id) throw new Error('contactId requerido')

  const hiddenFilters = await getHiddenContactFilters()
  const hiddenCondition = buildHiddenContactsCondition(hiddenFilters, 'c', false)
  const contact = await db.get(
    `SELECT c.id, c.full_name, c.first_name, c.last_name, c.email, c.phone
     FROM contacts c
     WHERE c.id = ?
       ${hiddenCondition ? `AND ${hiddenCondition}` : ''}`,
    [id]
  )

  if (contact) {
    return {
      id: contact.id,
      name: contact.full_name || `${contact.first_name || ''} ${contact.last_name || ''}`.trim() || contact.email || contact.phone || contact.id,
      email: contact.email || '',
      phone: contact.phone || ''
    }
  }

  const { client } = await getGhlContext()
  const response = await client.getContact(id)
  const ghlContact = response.contact || response
  if (isHiddenContactRecord(hiddenFilters, ghlContact)) {
    throw new Error('Contacto no encontrado')
  }

  return {
    id,
    name: ghlContact.name || `${ghlContact.firstName || ''} ${ghlContact.lastName || ''}`.trim() || ghlContact.email || ghlContact.phone || id,
    email: ghlContact.email || '',
    phone: ghlContact.phone || ''
  }
}

async function ghlSearchContacts(args = {}) {
  const { client } = await getGhlContext()
  const hiddenFilters = await getHiddenContactFilters()
  const result = await client.searchContacts({
    query: args.query,
    email: args.email,
    phone: args.phone,
    limit: clampLimit(args.limit, 25, 10)
  })

  return {
    contacts: (result.contacts || [])
      .filter(contact => !isHiddenContactRecord(hiddenFilters, contact))
      .map(contact => ({
      id: contact.id,
      name: contact.name || `${contact.firstName || ''} ${contact.lastName || ''}`.trim(),
      email: contact.email || '',
      phone: contact.phone || '',
      source: contact.source || '',
      dateAdded: contact.dateAdded || contact.createdAt || null
      }))
  }
}

async function ghlCreateContact(args = {}) {
  const { client } = await getGhlContext()

  if (!args.name && !args.email && !args.phone) {
    throw new Error('name, email o phone requerido')
  }

  return client.createContact({
    name: args.name || args.email || args.phone,
    email: args.email || '',
    phone: args.phone || ''
  })
}

async function ghlListCalendars() {
  const { config } = await getGhlContext()
  const calendars = await calendarService.getCalendars(config.location_id, config.api_token)
  return { calendars }
}

async function ghlGetFreeSlots(args = {}) {
  const { config } = await getGhlContext()
  const slots = await calendarService.getFreeSlots(
    args.calendarId,
    args.startDate,
    args.endDate,
    config.api_token,
    args.timezone
  )
  return { slots }
}

async function saveLocalAppointment(appointment = {}, fallback = {}) {
  const data = appointment.appointment || appointment
  const id = data.id || data._id || data.eventId
  if (!id) return null

  await db.run(
    `INSERT INTO appointments (
       id, calendar_id, contact_id, location_id, title, status,
       appointment_status, assigned_user_id, notes, address,
       start_time, end_time, date_added, date_updated
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       calendar_id = excluded.calendar_id,
       contact_id = excluded.contact_id,
       location_id = excluded.location_id,
       title = excluded.title,
       status = excluded.status,
       appointment_status = excluded.appointment_status,
       assigned_user_id = excluded.assigned_user_id,
       notes = excluded.notes,
       address = excluded.address,
       start_time = excluded.start_time,
       end_time = excluded.end_time,
       date_updated = excluded.date_updated`,
    [
      id,
      data.calendarId || fallback.calendarId || null,
      data.contactId || fallback.contactId || null,
      data.locationId || fallback.locationId || null,
      data.title || fallback.title || 'Cita',
      data.status || fallback.status || null,
      data.appointmentStatus || fallback.appointmentStatus || null,
      data.assignedUserId || fallback.assignedUserId || null,
      data.notes || data.description || fallback.notes || null,
      data.address || fallback.address || null,
      data.startTime || fallback.startTime || null,
      data.endTime || fallback.endTime || data.startTime || fallback.startTime || null,
      data.dateAdded || new Date().toISOString(),
      data.dateUpdated || new Date().toISOString()
    ]
  )

  return id
}

async function ghlCreateAppointment(args = {}) {
  const { config } = await getGhlContext()
  const appointment = await calendarService.createAppointment(
    {
      calendarId: args.calendarId,
      contactId: args.contactId,
      startTime: args.startTime,
      endTime: args.endTime,
      title: args.title || 'Cita',
      appointmentStatus: args.appointmentStatus || 'confirmed',
      assignedUserId: args.assignedUserId,
      address: args.address,
      notes: args.notes
    },
    config.location_id,
    config.api_token
  )

  await saveLocalAppointment(appointment, {
    calendarId: args.calendarId,
    contactId: args.contactId,
    locationId: config.location_id,
    title: args.title || 'Cita',
    appointmentStatus: args.appointmentStatus || 'confirmed',
    assignedUserId: args.assignedUserId,
    address: args.address,
    notes: args.notes,
    startTime: args.startTime,
    endTime: args.endTime
  })

  return { appointment }
}

async function ghlCreatePaymentLink(args = {}) {
  const contact = await resolveContact(args.contactId)
  const accountCurrency = await getAccountCurrency()

  return createSinglePaymentLink({
    contact,
    amount: args.amount,
    currency: args.currency || accountCurrency,
    concept: args.concept,
    description: args.concept,
    dueDate: args.dueDate,
    channels: args.channels || {},
    source: 'mcp'
  })
}

async function ghlRecordOfflinePayment(args = {}) {
  const contact = await resolveContact(args.contactId)
  const accountCurrency = await getAccountCurrency()

  return createOfflineContactPayment({
    contact,
    amount: args.amount,
    currency: args.currency || accountCurrency,
    concept: args.concept,
    description: args.concept,
    paymentMethod: args.paymentMethod || 'cash',
    paymentDate: args.paymentDate,
    reference: args.reference,
    notes: args.notes,
    source: 'mcp'
  })
}

async function ghlCreateInstallmentPlan(args = {}) {
  const contact = await resolveContact(args.contactId)
  const accountCurrency = await getAccountCurrency()

  return createInstallmentPaymentFlow({
    ...args,
    contact,
    currency: args.currency || accountCurrency,
    source: 'mcp'
  })
}

function normalizeGhlApiPath(path) {
  const normalizedPath = String(path || '').trim()

  if (!normalizedPath.startsWith('/') || normalizedPath.startsWith('//') || normalizedPath.includes('..') || /^https?:\/\//i.test(normalizedPath)) {
    throw new Error('Path de GoHighLevel inválido')
  }

  return normalizedPath
}

async function ghlApiRequest(args = {}) {
  const method = String(args.method || 'GET').toUpperCase()
  const path = normalizeGhlApiPath(args.path)

  const { client } = await getGhlContext()
  return client.request(path, {
    method,
    params: args.params || undefined,
    body: args.body || undefined,
    version: args.version || undefined
  })
}

function parseMcpResponseText(text, targetId) {
  const trimmed = String(text || '').trim()
  if (!trimmed) return null

  try {
    return JSON.parse(trimmed)
  } catch (error) {
    // Streamable HTTP MCP servers may answer with text/event-stream.
  }

  const messages = []
  let eventLines = []

  for (const line of trimmed.split(/\r?\n/)) {
    if (line.startsWith('data:')) {
      eventLines.push(line.slice(5).trimStart())
      continue
    }

    if (line.trim() === '' && eventLines.length) {
      const data = eventLines.join('\n').trim()
      eventLines = []

      if (data && data !== '[DONE]') {
        try {
          messages.push(JSON.parse(data))
        } catch (error) {
          messages.push({ raw: data })
        }
      }
    }
  }

  if (eventLines.length) {
    const data = eventLines.join('\n').trim()
    if (data && data !== '[DONE]') {
      try {
        messages.push(JSON.parse(data))
      } catch (error) {
        messages.push({ raw: data })
      }
    }
  }

  return messages.find(message => message?.id === targetId) || messages.at(-1) || null
}

function mcpErrorMessage(response) {
  if (!response?.error) return ''
  const error = response.error
  return error.message || JSON.stringify(error)
}

async function postHighLevelMcpMessage(config, message, sessionId = null) {
  if (!config?.api_token) {
    throw new Error('La herramienta opcional de HighLevel no está configurada en Ristak')
  }

  const response = await fetch(HIGHLEVEL_MCP_SERVER_URL, {
    method: 'POST',
    signal: AbortSignal.timeout(HIGHLEVEL_MCP_TIMEOUT_MS),
    headers: {
      Authorization: `Bearer ${config.api_token}`,
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      'MCP-Protocol-Version': MCP_PROTOCOL_VERSION,
      ...(sessionId ? { 'MCP-Session-Id': sessionId } : {})
    },
    body: JSON.stringify(message)
  })

  const text = await response.text()
  const parsed = parseMcpResponseText(text, message?.id)
  const nextSessionId = response.headers.get('mcp-session-id') || response.headers.get('Mcp-Session-Id') || sessionId

  if (!response.ok) {
    const details = parsed?.error ? mcpErrorMessage(parsed) : text.slice(0, 500)
    throw new Error(`HighLevel MCP Error (${response.status}): ${details || response.statusText}`)
  }

  return {
    message: parsed,
    sessionId: nextSessionId
  }
}

async function initializeHighLevelMcp(config) {
  const id = `hl-init-${Date.now()}-${Math.random().toString(36).slice(2)}`
  const initialized = await postHighLevelMcpMessage(config, {
    jsonrpc: '2.0',
    id,
    method: 'initialize',
    params: {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: {
        name: 'ristak-mcp-proxy',
        version: '1.0.0'
      }
    }
  })

  if (initialized.message?.error) {
    throw new Error(`HighLevel MCP initialize falló: ${mcpErrorMessage(initialized.message)}`)
  }

  if (initialized.sessionId) {
    try {
      await postHighLevelMcpMessage(config, {
        jsonrpc: '2.0',
        method: 'notifications/initialized',
        params: {}
      }, initialized.sessionId)
    } catch (error) {
      logger.warn('HighLevel MCP initialized notification falló:', error.message)
    }
  }

  return initialized.sessionId || null
}

async function requestHighLevelMcp(method, params = {}) {
  const config = await getHighLevelConfig()
  if (!config?.api_token) {
    throw new Error('La herramienta opcional de HighLevel no está configurada en Ristak')
  }

  let sessionId = null

  try {
    sessionId = await initializeHighLevelMcp(config)
  } catch (error) {
    logger.warn('No se pudo inicializar HighLevel MCP; se intentará request directo:', error.message)
  }

  const id = `hl-${Date.now()}-${Math.random().toString(36).slice(2)}`
  const response = await postHighLevelMcpMessage(config, {
    jsonrpc: '2.0',
    id,
    method,
    params
  }, sessionId)

  if (response.message?.error) {
    throw new Error(`HighLevel MCP ${method} falló: ${mcpErrorMessage(response.message)}`)
  }

  return response.message?.result || {}
}

function toProxiedHighLevelTool(tool) {
  const originalName = String(tool?.name || '').trim()
  if (!originalName) return null

  return {
    ...sanitizeForExternal(tool),
    name: `${GHL_MCP_TOOL_PREFIX}${originalName}`,
    title: tool.title ? `GoHighLevel: ${tool.title}` : `GoHighLevel: ${originalName}`,
    description: [
      `Proxied official GoHighLevel MCP tool. Original tool: ${originalName}.`,
      tool.description || ''
    ].filter(Boolean).join(' '),
    annotations: {
      ...(tool.annotations || {}),
      openWorldHint: true
    }
  }
}

async function listHighLevelMcpTools() {
  try {
    const config = await getHighLevelConfig()
    if (!config?.api_token) return []

    const result = await requestHighLevelMcp('tools/list', {})
    return (Array.isArray(result.tools) ? result.tools : [])
      .map(toProxiedHighLevelTool)
      .filter(Boolean)
  } catch (error) {
    logger.warn('No se pudieron listar tools del MCP oficial de HighLevel:', error.message)
    return []
  }
}

function normalizeToolResult(result) {
  const sanitized = sanitizeForExternal(result)

  if (sanitized && typeof sanitized === 'object' && (Array.isArray(sanitized.content) || sanitized.structuredContent)) {
    return sanitized
  }

  return textResult(sanitized || {})
}

async function callHighLevelMcpTool(toolName, args = {}) {
  const originalName = String(toolName || '').replace(new RegExp(`^${GHL_MCP_TOOL_PREFIX}`), '').trim()
  if (!originalName) throw new Error('toolName requerido')

  const result = await requestHighLevelMcp('tools/call', {
    name: originalName,
    arguments: args && typeof args === 'object' ? args : {}
  })

  return normalizeToolResult(result)
}

function getMcpToolFeatureKeys(name, args = {}) {
  const toolName = String(name || '').trim()
  if (toolName.startsWith(GHL_MCP_TOOL_PREFIX)) return ['integrations']

  const baseFeatures = MCP_TOOL_FEATURES[toolName] || []
  const tableFeatures = toolName === 'query_data_table'
    ? getMcpTableFeatureKeys(args?.table)
    : []

  return [...baseFeatures, ...tableFeatures]
    .filter(Boolean)
    .filter((featureKey, index, all) => all.indexOf(featureKey) === index)
}

// Contrato legacy conservado sólo para que los gates históricos sigan teniendo
// una referencia verificable. Ninguna de estas rutas genéricas/proxy forma
// parte del catálogo nuevo ni se puede invocar desde handleMessage.
async function assertRetiredLegacyToolPolicy(name, args) {
  await assertMcpFeatures(getMcpToolFeatureKeys(name, args))
  return getMcpTableFeatureKeys(args?.table)
}
void assertRetiredLegacyToolPolicy

async function getCombinedToolDefinitions(context) {
  return listMcpToolDefinitions(context)
}

async function callTool(context, name, args) {
  const result = await callRegisteredMcpTool(context, name, args)
  return name === 'chat_open_attachment' ? attachmentToolResult(result) : textResult(result)
}

function toolErrorResult(error) {
  const payload = sanitizeMcpResult({
    error: error?.message || 'No se pudo ejecutar la herramienta',
    code: error?.code || 'mcp_tool_failed',
    ...(error?.details ? { details: error.details } : {})
  })
  return {
    isError: true,
    structuredContent: payload,
    content: [{ type: 'text', text: JSON.stringify(payload) }]
  }
}

async function handleMessage(context, message) {
  const { id, method, params = {} } = message || {}

  if (!method) {
    return jsonRpcError(id, -32600, 'Solicitud inválida')
  }

  if (method === 'notifications/initialized') {
    return null
  }

  if (method === 'notifications/cancelled') return null
  if (method === 'ping') return jsonRpcResult(id, {})

  if (method === 'initialize') {
    return jsonRpcResult(id, {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {
        tools: { listChanged: false },
        resources: { listChanged: false, subscribe: false }
      },
      serverInfo: {
        name: 'ristak',
        title: 'Ristak',
        version: '2.0.0'
      },
      instructions: MCP_SERVER_INSTRUCTIONS
    })
  }

  if (method === 'tools/list') {
    return jsonRpcResult(id, {
      tools: await getCombinedToolDefinitions(context)
    })
  }

  if (method === 'resources/list' || method === 'resources/read') {
    const visible = (await getCombinedToolDefinitions(context)).some(tool => tool.name === 'chat_open_attachment')
    if (method === 'resources/list') return jsonRpcResult(id, { resources: visible ? [attachmentWidgetDefinition] : [] })
    if (!visible || params.uri !== attachmentWidgetDefinition.uri) return jsonRpcError(id, -32002, 'Recurso no disponible')
    return jsonRpcResult(id, await readAttachmentWidget(context.baseUrl))
  }
  if (method === 'resources/templates/list') return jsonRpcResult(id, { resourceTemplates: [] })

  if (method === 'tools/call') {
    try {
      return jsonRpcResult(id, await callTool(context, params.name, params.arguments || {}))
    } catch (error) {
      return jsonRpcResult(id, toolErrorResult(error))
    }
  }

  return jsonRpcError(id, -32601, `Método no soportado: ${method}`)
}

// El pase temporal sustituye al Bearer sólo para este archivo; se revalidan
// usuario, grant, scopes, módulos, licencia y pertenencia al chat en cada GET.
router.get('/attachments/:ticket', mcpRateLimiter, serveMcpChatAttachment)

router.get('/', requireMcpAuth, (_req, res) => {
  res.set('Allow', 'POST')
  res.status(405).json({
    error: 'method_not_allowed',
    error_description: 'Este servidor MCP usa Streamable HTTP stateless por POST.'
  })
})

router.post('/', requireMcpAuth, mcpRateLimiter, requireMcpPayloadBounds, async (req, res) => {
  try {
    const payload = req.body

    if (Array.isArray(payload)) {
      const responses = (await Promise.all(payload.map(message => handleMessage(req.mcpContext, message)))).filter(Boolean)
      if (!responses.length) return res.status(202).end()
      return res.json(responses)
    }

    const response = await handleMessage(req.mcpContext, payload)
    if (!response) return res.status(202).end()
    res.json(response)
  } catch (error) {
    logger.error('Error en MCP:', error)
    res.status(500).json(jsonRpcError(null, -32603, 'Error interno MCP'))
  }
})

export default router
