import { drainPendingIntegrationHealthReports } from '../services/integrationHealthReportsService.js'
import { withCronLock } from '../utils/cronLock.js'
import { isDeployShutdownStarted, trackDeployDrainWork } from '../utils/deployDrainTracker.js'
import { logger } from '../utils/logger.js'

const INTERVAL_MS = 30_000
let timer = null
let running = false

async function tick() {
  if (running || isDeployShutdownStarted()) return
  running = true
  try {
    await trackDeployDrainWork('cron:integration-health-reports', () => (
      withCronLock('integration-health-reports', INTERVAL_MS, ({ isLeaseValid }) => (
        drainPendingIntegrationHealthReports({ leaseValid: isLeaseValid })
      ), { failOpen: false })
    ))
  } catch {
    logger.warn('[Integraciones] Los avisos de conexión pendientes se revisarán en el siguiente ciclo.')
  } finally {
    running = false
  }
}

export function startIntegrationHealthReportsCron() {
  if (timer) return
  timer = setInterval(() => void tick(), INTERVAL_MS)
  timer.unref?.()
  void tick()
}

export function stopIntegrationHealthReportsCron() {
  clearInterval(timer)
  timer = null
}
