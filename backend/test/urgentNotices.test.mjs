import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import http from 'node:http'
import test from 'node:test'
import express from 'express'
import { db, setAppConfig } from '../src/config/database.js'
import urgentNoticesRoutes from '../src/routes/urgentNotices.routes.js'
import { createUrgentNoticesCache, getUnresolvedUrgentNotices } from '../src/services/urgentNoticesService.js'
import { noticeRecoveryReaders } from '../src/services/urgentNoticeRecovery.js'
import { runVersionedMigrations } from '../src/startup/runMigrations.js'
import { generateToken } from '../src/utils/auth.js'
import { encrypt, initializeMasterKey } from '../src/utils/encryption.js'

const publishedAt = '2030-01-01T12:00:00.000Z'

function notice(action = 'info') {
  return { id: randomUUID(), title: 'Aviso urgente', message: 'Mensaje central', action, repeat_minutes: 15, published_at: publishedAt }
}

async function listen(server, t) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    const closed = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    server.closeAllConnections()
    await closed
  })
  return `http://127.0.0.1:${server.address().port}`
}

test('refresca una sola vez por ventana, conserva la última respuesta válida y aplica el retiro', async () => {
  const active = notice()
  let now = 0
  let requests = 0
  let response = { urgent_notices: [active] }
  const read = createUrgentNoticesCache(async () => {
    requests += 1
    if (response instanceof Error) throw response
    return response
  }, { now: () => now })

  assert.deepEqual((await Promise.all([read(), read()])).map(items => items[0].id), [active.id, active.id])
  assert.equal(requests, 1)
  now += 60_000
  response = new Error('Installer fuera de línea')
  assert.equal((await read())[0].id, active.id)
  await read()
  assert.equal(requests, 2)
  now += 600_000
  assert.deepEqual(await read(), [])
  now += 30_000
  response = { urgent_notices: [active, { ...active, id: randomUUID(), action: 'https://example.com' }] }
  assert.equal((await read()).length, 1)
  now += 60_000
  response = { urgent_notices: [] }
  assert.deepEqual(await read(), [])
})

test('aviso de reparación sólo desaparece con evidencia posterior, incluso si no se pudo verificar otro proveedor', async () => {
  const current = Date.parse(publishedAt)
  const items = [
    { action: 'info', publishedAt: current },
    { action: 'google_calendar', publishedAt: current },
    { action: 'ai', publishedAt: current },
    { action: 'whatsapp_api', publishedAt: current },
    { action: 'whatsapp_api', publishedAt: current + 10_000 }
  ]
  let apiReads = 0
  const result = await getUnresolvedUrgentNotices(items, {
    google_calendar: async () => { throw new Error('No se pudo leer Google') },
    ai: async () => current - 1,
    whatsapp_api: async () => { apiReads += 1; return current + 1 }
  })
  assert.deepEqual(result, [items[0], items[1], items[2], items[4]])
  assert.equal(apiReads, 1)
})

test('QR requiere todas las conexiones configuradas y descarta los números que se desactivaron deliberadamente', async () => {
  const phones = ['urgent-qr-one', 'urgent-qr-two']
  try {
    for (const id of phones) {
      await db.run("INSERT INTO whatsapp_api_phone_numbers (id, provider, qr_send_enabled) VALUES (?, 'qr', 1)", [id])
      await db.run(`
        INSERT INTO whatsapp_qr_sessions (id, phone_number_id, expected_phone, connected_phone, status, consent_accepted, last_connected_at)
        VALUES (?, ?, '5550100', '5550100', 'connected', 1, ?)
      `, [id, id, publishedAt])
    }
    await db.run("INSERT INTO whatsapp_qr_auth_state (phone_number_id, auth_key, value_json) VALUES (?, 'creds', '{}')", [phones[0]])
    assert.equal(await noticeRecoveryReaders.whatsapp_qr(), 0)

    await db.run("UPDATE whatsapp_qr_sessions SET status = 'qr_repair_required', last_error = 'Requiere QR nuevo' WHERE id = ?", [phones[1]])
    await db.run('UPDATE whatsapp_api_phone_numbers SET qr_send_enabled = 0 WHERE id = ?', [phones[1]])
    assert.equal(await noticeRecoveryReaders.whatsapp_qr(), 0)

    await db.run("UPDATE whatsapp_qr_sessions SET status = 'disconnected', last_error = NULL WHERE id = ?", [phones[1]])
    assert.equal(await noticeRecoveryReaders.whatsapp_qr(), Date.parse(publishedAt))
  } finally {
    await db.run('DELETE FROM whatsapp_api_phone_numbers WHERE id IN (?, ?)', phones)
  }
})

test('los cambios locales y de QR no cuentan como verificación de WhatsApp API', async () => {
  await initializeMasterKey()
  const id = 'urgent-ycloud-phone'
  const config = {
    whatsapp_api_enabled: '1',
    whatsapp_api_provider: 'ycloud',
    whatsapp_api_ycloud_api_key_encrypted: encrypt(randomUUID()),
    whatsapp_api_webhook_endpoint_id: 'urgent-ycloud-webhook',
    whatsapp_api_webhook_status: 'active',
    whatsapp_api_last_synced_at: publishedAt,
    whatsapp_api_ycloud_last_verified_at: ''
  }
  try {
    for (const [key, value] of Object.entries(config)) await setAppConfig(key, value)
    await db.run("INSERT INTO whatsapp_api_phone_numbers (id, provider, api_send_enabled, status) VALUES (?, 'ycloud', 1, 'CONNECTED')", [id])
    assert.equal(await noticeRecoveryReaders.whatsapp_api(), 0)

    await setAppConfig('whatsapp_api_ycloud_last_verified_at', publishedAt)
    assert.equal(await noticeRecoveryReaders.whatsapp_api(), Date.parse(publishedAt))

    await setAppConfig('whatsapp_api_webhook_status', 'pending')
    assert.equal(await noticeRecoveryReaders.whatsapp_api(), 0)
  } finally {
    const keys = Object.keys(config)
    await db.run(`DELETE FROM app_config WHERE config_key IN (${keys.map(() => '?').join(', ')})`, keys)
    await db.run('DELETE FROM whatsapp_api_phone_numbers WHERE id = ?', [id])
  }
})

test('la API autenticada comparte la pausa entre sesiones del mismo usuario y la mantiene independiente del resto', async t => {
  await runVersionedMigrations()
  const info = notice()
  const repair = notice('whatsapp_qr')
  const settings = {
    CLIENT_ID: randomUUID(),
    LICENSE_KEY: randomUUID(),
    INSTALLATION_ID: randomUUID(),
    APP_URL: 'https://app.example.com'
  }
  let noticeRequests = 0

  settings.LICENSE_SERVER_URL = await listen(http.createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    res.setHeader('Content-Type', 'application/json')
    if (req.url === '/api/license/verify') {
      res.end(JSON.stringify({
        allowed: true,
        plan: 'pro',
        features: { whatsapp: true },
        expires_at: '2099-01-01T00:00:00Z'
      }))
      return
    }
    if (req.url === '/api/license/urgent-notices' && req.method === 'POST') {
      noticeRequests += 1
      assert.deepEqual(JSON.parse(body), {
        app_url: settings.APP_URL,
        client_id: settings.CLIENT_ID,
        license_key: settings.LICENSE_KEY,
        installation_id: settings.INSTALLATION_ID
      })
      res.end(JSON.stringify({ urgent_notices: [info, repair] }))
      return
    }
    res.writeHead(404).end()
  }), t)

  for (const [key, value] of Object.entries(settings)) {
    const previous = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }

  const admin = (await db.get("INSERT INTO users (username, email, password_hash, role) VALUES ('urgent-admin', 'urgent-admin@example.com', '', 'admin') RETURNING id")).id
  const employee = (await db.get("INSERT INTO users (username, email, password_hash, role) VALUES ('urgent-worker', 'urgent-worker@example.com', '', 'employee') RETURNING id")).id
  t.after(() => db.run('DELETE FROM users WHERE id IN (?, ?)', [admin, employee]))

  const app = express()
  app.use('/api/urgent-notices', urgentNoticesRoutes)
  const url = `${await listen(http.createServer(app), t)}/api/urgent-notices`
  const headers = userId => ({ Authorization: `Bearer ${generateToken({ userId })}` })
  const get = userId => fetch(url, { headers: headers(userId) })
  const snooze = (userId, id) => fetch(`${url}/${id}/snooze`, { method: 'POST', headers: headers(userId) })

  assert.equal((await fetch(url)).status, 401)
  const adminResponse = await get(admin)
  assert.equal(adminResponse.headers.get('cache-control'), 'no-store')
  const adminNotices = (await adminResponse.json()).notices
  const employeeNotices = (await (await get(employee)).json()).notices
  assert.deepEqual(adminNotices.map(item => [item.id, item.can_resolve]), [[info.id, false], [repair.id, true]])
  assert.deepEqual(employeeNotices.map(item => [item.id, item.can_resolve]), [[info.id, false], [repair.id, false]])
  assert.equal(noticeRequests, 1)

  assert.equal((await snooze(admin, 'bad-id')).status, 400)
  assert.equal((await snooze(admin, randomUUID())).status, 200)
  assert.equal((await snooze(admin, info.id)).status, 200)
  const beforeRetry = await db.get('SELECT resume_at FROM urgent_notice_snoozes WHERE user_id = ? AND notice_id = ?', [admin, info.id])
  assert.ok(beforeRetry?.resume_at)
  assert.equal((await snooze(admin, info.id)).status, 200)
  assert.deepEqual(await db.get('SELECT resume_at FROM urgent_notice_snoozes WHERE user_id = ? AND notice_id = ?', [admin, info.id]), beforeRetry)
  assert.deepEqual((await (await get(admin)).json()).notices.map(item => item.id), [repair.id])
  assert.equal((await (await get(employee)).json()).notices.length, 2)

  await db.run("UPDATE urgent_notice_snoozes SET resume_at = '2000-01-01T00:00:00.000Z' WHERE user_id = ? AND notice_id = ?", [admin, info.id])
  assert.deepEqual((await (await get(admin)).json()).notices.map(item => item.id), [info.id, repair.id])
})
