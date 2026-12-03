import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import test from 'node:test'
import express from 'express'
import { db } from '../src/config/database.js'
import customerSupportRoutes from '../src/routes/customerSupport.routes.js'
import { runVersionedMigrations } from '../src/startup/runMigrations.js'
import { generatePersistentSupportToken, generateToken } from '../src/utils/auth.js'

async function listen(app, t) {
  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  return `http://127.0.0.1:${server.address().port}`
}

test('el puente de soporte usa la sesión real y conserva la llave de un reintento', async t => {
  await runVersionedMigrations()
  const settings = {
    CLIENT_ID: randomUUID(),
    LICENSE_KEY: randomUUID(),
    INSTALLATION_ID: randomUUID(),
    APP_URL: 'https://crm.example.com'
  }
  const read = []
  const sent = []
  let configStatus = 200
  const cursor = Buffer.from(JSON.stringify(['2030-01-01T12:00:00.000Z', randomUUID()])).toString('base64url')
  const reply = { id: 'support-reply', direction: 'support', text: 'Te ayudamos', createdAt: '2030-01-01T12:00:00.000Z' }
  const earlier = { id: 'support-first', direction: 'customer', text: 'Necesito ayuda', createdAt: '2030-01-01T11:00:00.000Z' }
  const installer = express()
  installer.use(express.json())
  installer.post('/api/license/verify', (_req, res) => {
    res.json({ allowed: true, plan: 'pro', features: {}, expires_at: '2099-01-01T00:00:00Z' })
  })
  installer.post('/api/license/support/config', (req, res) => {
    read.push(req.body)
    res.status(configStatus).json({ enabled: true, whatsappNumber: '+12025550172' })
  })
  installer.post('/api/license/support/thread', (req, res) => {
    read.push(req.body)
    if (req.body.before && req.body.before !== cursor) return res.status(400).json({ message: 'Cursor inválido' })
    res.json(req.body.before ? { messages: [earlier], nextCursor: null } : { messages: [reply], nextCursor: cursor })
  })
  installer.post('/api/license/support/messages', (req, res) => {
    sent.push(req.body)
    res.json({
      message: {
        id: req.body.messageId,
        direction: 'customer',
        text: req.body.text,
        createdAt: '2030-01-01T12:00:00.000Z',
        internalDetails: 'no se muestran al cliente'
      }
    })
  })
  settings.LICENSE_SERVER_URL = await listen(installer, t)
  for (const [key, value] of Object.entries(settings)) {
    const previous = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }

  const user = await db.get(
    "INSERT INTO users (username, email, password_hash, role) VALUES ('cliente', 'cliente@example.com', '', 'employee') RETURNING id"
  )
  const app = express()
  app.use(express.json())
  app.use('/api/support', customerSupportRoutes)
  const url = `${await listen(app, t)}/api/support`
  const messageId = randomUUID()
  const send = (token, body) => fetch(`${url}/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    body: JSON.stringify(body)
  })

  assert.equal((await send(null, { messageId, text: 'Sin sesión' })).status, 401)
  const token = generateToken({ userId: user.id })
  const supportToken = generatePersistentSupportToken({ userId: user.id })
  const get = (path, session = token) => fetch(`${url}/${path}`, { headers: { Authorization: `Bearer ${session}` } })
  assert.equal((await fetch(`${url}/config`)).status, 401)
  assert.equal((await send(supportToken, { messageId, text: 'Admin' })).status, 403)
  assert.equal((await get('thread', supportToken)).status, 403)
  assert.deepEqual(await (await get('config', supportToken)).json(), {
    enabled: false, whatsappNumber: '+12025550172', reason: 'support_session'
  })
  configStatus = 503
  assert.deepEqual(await (await get('config', supportToken)).json(), {
    enabled: false, whatsappNumber: null, reason: 'support_session'
  })
  configStatus = 200
  assert.deepEqual(await (await get('config')).json(), { enabled: true, whatsappNumber: '+12025550172' })
  assert.deepEqual(await (await get('thread?actorId=tercero')).json(), {
    messages: [reply], nextCursor: cursor
  })
  assert.deepEqual(await (await get(`thread?before=${encodeURIComponent(cursor)}`)).json(), {
    messages: [earlier], nextCursor: null
  })
  assert.equal((await get('thread?before=eA')).status, 400)
  assert.equal((await get('thread?before=foo&before=bar')).status, 400)
  assert.equal((await get(`thread?before=${'Z'.repeat(161)}`)).status, 400)
  assert.equal((await send(token, { messageId, text: '   ' })).status, 400)

  const draft = { messageId, text: ' Necesito ayuda ', actorId: 'otro usuario', license_key: 'otra instalación' }
  const first = await send(token, draft)
  assert.equal(first.status, 200)
  assert.equal(first.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await first.json(), {
    message: { id: messageId, direction: 'customer', text: 'Necesito ayuda', createdAt: '2030-01-01T12:00:00.000Z' }
  })
  assert.equal((await send(token, draft)).status, 200)
  const install = {
    client_id: settings.CLIENT_ID,
    license_key: settings.LICENSE_KEY,
    installation_id: settings.INSTALLATION_ID,
    app_url: settings.APP_URL
  }
  const actor = {
    actorId: String(user.id),
    actorName: 'cliente',
    actorEmail: 'cliente@example.com'
  }
  assert.deepEqual(read, [
    install,
    install,
    install,
    { ...install, ...actor },
    { ...install, ...actor, before: cursor },
    { ...install, ...actor, before: 'eA' }
  ])
  const forwarded = {
    ...install,
    ...actor,
    messageId,
    text: 'Necesito ayuda'
  }
  assert.deepEqual(sent, [forwarded, forwarded])
})
