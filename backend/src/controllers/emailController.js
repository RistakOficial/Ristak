import {
  connectEmail,
  detectEmailProvider,
  disconnectEmail,
  getEmailSignature,
  getEmailStatus,
  saveEmailSignature,
  saveInboundEmailSettings,
  sendEmailToContact,
  sendTestEmail,
  syncInboundEmailOnce,
  testInboundEmailConnection
} from '../services/emailService.js'
import { reconcileAssistantWakeMailbox } from '../services/assistantWakeConnectionService.js'
import { syncRegisteredIntegrationCronsForProvider } from '../jobs/integrationCronRegistry.js'
import { logger } from '../utils/logger.js'

function sendError(res, error, fallback) {
  const status = error.status || error.statusCode || 500
  res.status(status).json({
    success: false,
    error: status < 500 ? error.message : fallback,
    ...(error.code ? { code: error.code } : {}),
    ...(error.needsReconnect ? { needsReconnect: true } : {})
  })
}

function getRequestUserId(req) {
  return req.user?.userId || req.user?.id || null
}

function getRequestPublicBaseUrl(req) {
  const forwardedHost = String(req.headers?.['x-forwarded-host'] || '').split(',')[0].trim()
  const host = forwardedHost || req.headers?.host || req.get?.('host') || ''
  const forwardedProto = String(req.headers?.['x-forwarded-proto'] || '').split(',')[0].trim()
  const protocol = forwardedProto || req.protocol || 'https'
  return String(process.env.RENDER_EXTERNAL_URL || process.env.PUBLIC_URL || (host ? `${protocol}://${host}` : ''))
    .trim()
    .replace(/\/+$/, '')
}

export async function getEmailStatusView(req, res) {
  try {
    const data = await getEmailStatus()
    res.json({ success: true, data })
  } catch (error) {
    logger.error(`Error obteniendo estado del correo: ${error.message}`)
    sendError(res, error, 'Error obteniendo el estado del correo')
  }
}

export async function connectEmailView(req, res) {
  try {
    const data = await connectEmail(req.body || {})
    await reconcileAssistantWakeMailbox().catch(error => logger.warn(`No se pudo sincronizar el aviso al asistente: ${error.message}`))
    await syncRegisteredIntegrationCronsForProvider('email', { reason: 'email-connected' }).catch(error => {
      logger.warn(`No se pudo sincronizar cron de correo: ${error.message}`)
    })
    res.json({ success: true, data })
  } catch (error) {
    logger.error(`Error conectando correo: ${error.message}`)
    sendError(res, error, 'Error conectando el correo')
  }
}

export async function detectEmailProviderView(req, res) {
  try {
    const data = await detectEmailProvider(req.body || {})
    res.json({ success: true, data })
  } catch (error) {
    logger.error(`Error detectando proveedor de correo: ${error.message}`)
    sendError(res, error, 'Error detectando el proveedor de correo')
  }
}

export async function sendTestEmailView(req, res) {
  try {
    const data = await sendTestEmail(req.body?.to)
    res.json({ success: true, data })
  } catch (error) {
    logger.error(`Error enviando correo de prueba: ${error.message}`)
    sendError(res, error, 'Error enviando el correo de prueba')
  }
}

export async function testInboundEmailView(req, res) {
  try {
    const data = await testInboundEmailConnection()
    res.json({ success: true, data })
  } catch (error) {
    logger.error(`Error probando recepción de correo: ${error.message}`)
    sendError(res, error, 'Error probando la recepción de correo')
  }
}

export async function syncInboundEmailView(req, res) {
  try {
    const data = await syncInboundEmailOnce({ reason: 'manual' })
    res.json({ success: true, data })
  } catch (error) {
    logger.error(`Error sincronizando correos recibidos: ${error.message}`)
    sendError(res, error, 'Error sincronizando correos recibidos')
  }
}

export async function saveInboundEmailSettingsView(req, res) {
  try {
    const data = await saveInboundEmailSettings(req.body || {})
    res.json({ success: true, data })
  } catch (error) {
    logger.error(`Error guardando ajustes de recepción de correo: ${error.message}`)
    sendError(res, error, 'Error guardando los ajustes de recepción de correo')
  }
}

export async function sendEmailView(req, res) {
  try {
    const body = req.body || {}
    // Nunca aceptar desde el navegador controles internos como
    // variablesResolved, extraVariables o userId: permitiría saltarse el
    // resolvedor o suplantar el contexto del remitente.
    const data = await sendEmailToContact({
      contactId: body.contactId,
      to: body.to,
      subject: body.subject,
      text: body.text,
      html: body.html,
      replyTo: body.replyTo,
      externalId: body.externalId,
      includeSignature: body.includeSignature,
      userId: getRequestUserId(req),
      publicBaseUrl: getRequestPublicBaseUrl(req)
    })
    res.json({ success: true, data })
  } catch (error) {
    logger.error(`Error enviando correo: ${error.message}`)
    sendError(res, error, 'Error enviando el correo')
  }
}

export async function getEmailSignatureView(req, res) {
  try {
    const data = await getEmailSignature()
    res.json({ success: true, data })
  } catch (error) {
    logger.error(`Error obteniendo firma de correo: ${error.message}`)
    sendError(res, error, 'Error obteniendo la firma de correo')
  }
}

export async function saveEmailSignatureView(req, res) {
  try {
    const data = await saveEmailSignature(req.body || {})
    res.json({ success: true, data })
  } catch (error) {
    logger.error(`Error guardando firma de correo: ${error.message}`)
    sendError(res, error, 'Error guardando la firma de correo')
  }
}

export async function disconnectEmailView(req, res) {
  try {
    const data = await disconnectEmail()
    await reconcileAssistantWakeMailbox().catch(error => logger.warn(`No se pudo sincronizar el aviso al asistente: ${error.message}`))
    await syncRegisteredIntegrationCronsForProvider('email', { reason: 'email-disconnected' }).catch(error => {
      logger.warn(`No se pudo apagar cron de correo: ${error.message}`)
    })
    res.json({ success: true, data })
  } catch (error) {
    logger.error(`Error desconectando correo: ${error.message}`)
    sendError(res, error, 'Error desconectando el correo')
  }
}
