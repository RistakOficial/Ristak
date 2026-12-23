import { drainAssistantWakeOutbox } from '../services/assistantWakeOutboxService.js'
import { logger } from '../utils/logger.js'

const INTERVAL_MS = 5000
let intervalId = null
let active = false

async function tick() {
  if (active || !intervalId) return
  active = true
  try {
    await drainAssistantWakeOutbox()
  } catch {
    // El contenido del error de transporte puede incorporar datos del correo.
    logger.warn('[Asistente] Falló la revisión de señales; se reintentará.')
  } finally {
    active = false
  }
}

export function startAssistantWakeCron() {
  if (intervalId) return true
  intervalId = setInterval(tick, INTERVAL_MS)
  intervalId.unref?.()
  void tick()
  return true
}

export function stopAssistantWakeCron() {
  if (intervalId) clearInterval(intervalId)
  intervalId = null
}
