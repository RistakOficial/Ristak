import {
  isAssistantWakeConnected,
  isConektaConnected,
  isEmailInboundConnected,
  isGoogleCalendarConnected,
  isGigstackConnected,
  isHighLevelConnected,
  isMetaAdsConnected,
  isMercadoPagoConnected,
  isMetaConnected,
  isOpenAIConnected,
  isMetaSocialConnected,
  isRebillConnected,
  isStripeConnected,
  isMetaDirectWhatsAppConnected,
  isWhatsAppApiHistoryBackfillPending,
  isWhatsAppQrConnected
} from '../services/integrationConnectionStateService.js'
import { canReportIntegrationHealth } from '../services/integrationHealthReportsService.js'
import { startIntegrationHealthReportsCron, stopIntegrationHealthReportsCron } from './integrationHealthReports.cron.js'
import { startGigstackInvoiceJobsCron, stopGigstackInvoiceJobsCron } from './gigstackInvoiceJobs.cron.js'
import { startConektaPaymentPlansCron, stopConektaPaymentPlansCron } from './conektaPaymentPlans.cron.js'
import { startAssistantWakeCron, stopAssistantWakeCron } from './assistantWake.cron.js'
import { startEmailInboundSyncCron, stopEmailInboundSyncCron } from './emailInboundSync.cron.js'
import { startGoogleCalendarSyncCron, stopGoogleCalendarSyncCron } from './googleCalendarSync.cron.js'
import {
  startHighLevelPaymentPlanMirrorCron,
  stopHighLevelPaymentPlanMirrorCron
} from './highlevelPaymentPlansMirror.cron.js'
import { startHighLevelSyncCron, stopHighLevelSyncCron } from './highlevelSync.cron.js'
import { startMercadoPagoPaymentPlansCron, stopMercadoPagoPaymentPlansCron } from './mercadoPagoPaymentPlans.cron.js'
import {
  startMetaAdsSyncCron,
  startMetaSocialRefreshCron,
  stopMetaAdsSyncCron,
  stopMetaSocialRefreshCron
} from './metaSync.cron.js'
import { startMetaVersionCron, stopMetaVersionCron } from './metaVersionCron.js'
import { startOpenAIModelCatalogCron, stopOpenAIModelCatalogCron } from './openAIModelCatalog.cron.js'
import { startRebillPaymentPlansCron, stopRebillPaymentPlansCron } from './rebillPaymentPlans.cron.js'
import { startStripePaymentPlansCron, stopStripePaymentPlansCron } from './stripePaymentPlans.cron.js'
import { startWhatsAppApiHistoryBackfillCron, stopWhatsAppApiHistoryBackfillCron } from './whatsappApiHistoryBackfill.cron.js'
import { startMetaDirectChatDeliveryCron, stopMetaDirectChatDeliveryCron } from './metaDirectChatDelivery.cron.js'
import { startWhatsAppQrWatchdogCron, stopWhatsAppQrWatchdogCron } from './whatsappQrWatchdog.cron.js'
import {
  registerIntegrationCron,
  syncIntegrationCrons,
  syncIntegrationCronsForProvider
} from './integrationCronRuntime.js'

let registered = false

export function registerIntegrationCrons() {
  if (registered) return
  registered = true

  registerIntegrationCron({
    name: 'integration-health-reports',
    label: 'Avisos de conexión al Installer',
    provider: 'installer-license',
    isEnabled: canReportIntegrationHealth,
    start: startIntegrationHealthReportsCron,
    stop: stopIntegrationHealthReportsCron
  })

  registerIntegrationCron({
    name: 'openai-model-catalog',
    label: 'OpenAI modelos',
    provider: 'openai',
    isEnabled: isOpenAIConnected,
    start: startOpenAIModelCatalogCron,
    stop: stopOpenAIModelCatalogCron
  })

  registerIntegrationCron({
    name: 'google-calendar-sync',
    label: 'Google Calendar',
    provider: 'google-calendar',
    isEnabled: isGoogleCalendarConnected,
    start: startGoogleCalendarSyncCron,
    stop: stopGoogleCalendarSyncCron
  })

  registerIntegrationCron({
    name: 'highlevel-sync',
    label: 'HighLevel',
    provider: 'highlevel',
    isEnabled: isHighLevelConnected,
    start: startHighLevelSyncCron,
    stop: stopHighLevelSyncCron
  })

  registerIntegrationCron({
    name: 'highlevel-payment-plan-mirror',
    label: 'HighLevel planes de pago',
    provider: 'highlevel',
    isEnabled: isHighLevelConnected,
    start: startHighLevelPaymentPlanMirrorCron,
    stop: stopHighLevelPaymentPlanMirrorCron
  })

  registerIntegrationCron({
    name: 'meta-ads-sync',
    label: 'Meta Ads',
    provider: 'meta-ads',
    isEnabled: isMetaAdsConnected,
    start: startMetaAdsSyncCron,
    stop: stopMetaAdsSyncCron
  })

  registerIntegrationCron({
    name: 'meta-social-profile-refresh',
    label: 'Facebook e Instagram',
    provider: 'meta-social',
    isEnabled: isMetaSocialConnected,
    start: startMetaSocialRefreshCron,
    stop: stopMetaSocialRefreshCron
  })

  registerIntegrationCron({
    name: 'meta-version',
    label: 'Meta API version',
    provider: 'meta',
    isEnabled: isMetaConnected,
    start: startMetaVersionCron,
    stop: stopMetaVersionCron
  })

  registerIntegrationCron({
    name: 'stripe-payment-plans',
    label: 'Stripe planes de pago',
    provider: 'stripe',
    isEnabled: isStripeConnected,
    start: startStripePaymentPlansCron,
    stop: stopStripePaymentPlansCron
  })

  registerIntegrationCron({
    name: 'conekta-payment-plans',
    label: 'Conekta planes de pago',
    provider: 'conekta',
    isEnabled: isConektaConnected,
    start: startConektaPaymentPlansCron,
    stop: stopConektaPaymentPlansCron
  })

  registerIntegrationCron({
    name: 'mercadopago-payment-plans',
    label: 'Mercado Pago planes de pago',
    provider: 'mercadopago',
    isEnabled: isMercadoPagoConnected,
    start: startMercadoPagoPaymentPlansCron,
    stop: stopMercadoPagoPaymentPlansCron
  })

  registerIntegrationCron({
    name: 'rebill-payment-plans',
    label: 'Rebill planes de pago',
    provider: 'rebill',
    isEnabled: isRebillConnected,
    start: startRebillPaymentPlansCron,
    stop: stopRebillPaymentPlansCron
  })

  registerIntegrationCron({
    name: 'gigstack-invoice-jobs',
    label: 'Gigstack facturación fiscal',
    provider: 'gigstack',
    isEnabled: isGigstackConnected,
    start: startGigstackInvoiceJobsCron,
    stop: stopGigstackInvoiceJobsCron
  })

  registerIntegrationCron({
    name: 'whatsapp-api-history-backfill',
    label: 'WhatsApp API historial YCloud',
    provider: 'whatsapp-api',
    isEnabled: isWhatsAppApiHistoryBackfillPending,
    start: startWhatsAppApiHistoryBackfillCron,
    stop: stopWhatsAppApiHistoryBackfillCron
  })

  registerIntegrationCron({
    name: 'meta-direct-chat-delivery',
    label: 'WhatsApp Meta directo: enriquecimiento de media',
    provider: 'whatsapp-api',
    isEnabled: isMetaDirectWhatsAppConnected,
    start: startMetaDirectChatDeliveryCron,
    stop: stopMetaDirectChatDeliveryCron
  })

  registerIntegrationCron({
    name: 'whatsapp-qr-watchdog',
    label: 'WhatsApp QR watchdog',
    provider: 'whatsapp',
    isEnabled: isWhatsAppQrConnected,
    start: startWhatsAppQrWatchdogCron,
    stop: stopWhatsAppQrWatchdogCron
  })

  registerIntegrationCron({
    name: 'assistant-wake',
    label: 'Señales para asistentes conectados',
    provider: 'assistant-wake',
    isEnabled: isAssistantWakeConnected,
    start: startAssistantWakeCron,
    stop: stopAssistantWakeCron
  })

  registerIntegrationCron({
    name: 'email-inbound-sync',
    label: 'Correo entrante IMAP',
    provider: 'email',
    isEnabled: isEmailInboundConnected,
    start: startEmailInboundSyncCron,
    stop: stopEmailInboundSyncCron
  })
}

export async function syncRegisteredIntegrationCrons(options = {}) {
  registerIntegrationCrons()
  return syncIntegrationCrons(null, options)
}

export async function syncRegisteredIntegrationCronsForProvider(provider, options = {}) {
  registerIntegrationCrons()
  return syncIntegrationCronsForProvider(provider, options)
}
