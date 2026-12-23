import express from 'express'
import {
  getApiToken,
  revokeApiToken,
  rotateApiToken
} from '../controllers/authController.js'
import {
  getMcpAccessStatus,
  listMcpAudit,
  listMcpConnections,
  revokeMcpConnection,
  getMcpConnectionWake,
  connectMcpConnectionWake,
  disconnectMcpConnectionWake,
  testMcpConnectionWake,
  requestMcpConnectionWakeVerification,
  confirmMcpConnectionWakeVerification
} from '../controllers/oauthConnectionsController.js'
import { requireAuth } from '../middleware/authMiddleware.js'
import { requireFeature } from '../middleware/licenseMiddleware.js'
import { requireModuleAccess } from '../middleware/userAccessMiddleware.js'

const router = express.Router()

router.use(requireAuth)
router.use(requireFeature('developers'))
router.use(requireModuleAccess('settings_api_access'))

router.get('/', getApiToken)
router.post('/token/rotate', rotateApiToken)
router.delete('/token', revokeApiToken)
router.get('/mcp/status', getMcpAccessStatus)
router.get('/mcp/connections', listMcpConnections)
router.get('/mcp/audit', listMcpAudit)
router.get('/mcp/connections/:id/wake', getMcpConnectionWake)
router.post('/mcp/connections/:id/wake/connect', connectMcpConnectionWake)
router.post('/mcp/connections/:id/wake/test', testMcpConnectionWake)
router.post('/mcp/connections/:id/wake/disconnect', disconnectMcpConnectionWake)
router.post('/mcp/connections/:id/wake/verify-request', requestMcpConnectionWakeVerification)
router.post('/mcp/connections/:id/wake/verify-confirm', confirmMcpConnectionWakeVerification)
router.delete('/mcp/connections/:id', revokeMcpConnection)

export default router
