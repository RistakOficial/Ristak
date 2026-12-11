import { resumeWhatsAppQrSessions } from '../services/whatsappQrService.js'
import { createQrDeploymentListener, QR_WATCHDOG_LOCK, resumeQrSessionsAtBoot } from '../services/whatsappQrDeployment.js'
import { logger } from '../utils/logger.js'
import { isDeployShutdownStarted, trackDeployDrainWork } from '../utils/deployDrainTracker.js'
import { withCronLock } from '../utils/cronLock.js'
import { canRunBackgroundJob } from '../services/licenseService.js'

// Cada cuanto revisa el watchdog que las sesiones de WhatsApp Web con
// credenciales guardadas tengan un socket vivo.
const WATCHDOG_INTERVAL_MS = 4 * 60 * 1000
// Pequeña espera al arrancar para que la base y el resto del boot terminen.
const BOOT_DELAY_MS = 8000

let started = false
let bootTimeoutId = null
let watchdogIntervalId = null
let bootController = null
const deploymentListener = createQrDeploymentListener()

/**
 * Mantiene vivas las sesiones de WhatsApp Web (Baileys):
 * - Al arrancar el servidor reabre las sesiones que quedaron conectadas antes
 *   del reinicio/deploy (sin esto, cada deploy dejaba los sockets muertos).
 * - Cada pocos minutos revive sesiones que agotaron sus reintentos de
 *   reconexion por una caida larga de red o de WhatsApp.
 * Se desactiva con WHATSAPP_QR_AUTO_RESUME=0 (util para entornos de prueba
 * que comparten base de datos con produccion).
 */
export function startWhatsAppQrWatchdogCron() {
  if (started) return
  if (process.env.WHATSAPP_QR_AUTO_RESUME === '0') {
    logger.info('[WhatsApp QR] Auto-reconexion desactivada por WHATSAPP_QR_AUTO_RESUME=0')
    return false
  }
  started = true
  bootController = new AbortController()
  const { signal } = bootController
  const isActive = () => !signal.aborted && !isDeployShutdownStarted()
  const canResume = () => canRunBackgroundJob('whatsapp')

  let bootAttempts = 0
  const runBoot = async () => {
    if (!isActive()) return
    bootAttempts++
    try {
      if (!(await canResume()) || !isActive()) return
    } catch (error) {
      logger.warn(`[WhatsApp QR] No se pudo validar el plan antes del boot watchdog: ${error.message}`)
      return
    }
    void deploymentListener.start()
    trackDeployDrainWork(
      'cron:whatsapp-qr-watchdog',
      () => withCronLock(QR_WATCHDOG_LOCK, 60_000, ({ isLeaseValid }) => resumeQrSessionsAtBoot({
        isActive: () => isActive() && isLeaseValid(), canResume, signal
      }), { failOpen: false }),
      'boot'
    )
      .then(({ ran, result }) => {
        // Si coincidió con la revisión periódica anterior, no perder el arranque.
        if (!ran && isActive() && bootAttempts < 4) bootTimeoutId = setTimeout(runBoot, 1000)
        if (result?.resumed) logger.info(`[WhatsApp QR] ${result.resumed} sesion(es) de WhatsApp Web reabiertas al arrancar`)
      })
      .catch(error => {
        logger.warn(`[WhatsApp QR] Fallo la reanudacion inicial de sesiones: ${error.message}`)
      })
  }
  bootTimeoutId = setTimeout(runBoot, BOOT_DELAY_MS)

  watchdogIntervalId = setInterval(async () => {
    if (!isActive()) return
    try {
      if (!(await canResume()) || !isActive()) return
    } catch (error) {
      logger.warn(`[WhatsApp QR] No se pudo validar el plan antes del watchdog: ${error.message}`)
      return
    }
    void deploymentListener.start()
    // (WA-003) Sólo una instancia puede reabrir sesiones por ronda.
    trackDeployDrainWork(
      'cron:whatsapp-qr-watchdog',
      () => withCronLock(QR_WATCHDOG_LOCK, WATCHDOG_INTERVAL_MS,
        () => isActive() && resumeWhatsAppQrSessions({ source: 'watchdog' }), { failOpen: false }),
      'watchdog'
    ).catch(error => {
      logger.warn(`[WhatsApp QR] Watchdog de sesiones fallo: ${error.message}`)
    })
  }, WATCHDOG_INTERVAL_MS)

  return true
}

export function stopWhatsAppQrWatchdogCron() {
  bootController?.abort()
  bootController = null
  deploymentListener.stop()
  if (bootTimeoutId) clearTimeout(bootTimeoutId)
  if (watchdogIntervalId) clearInterval(watchdogIntervalId)
  bootTimeoutId = null
  watchdogIntervalId = null
  started = false
}
