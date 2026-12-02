import { readFile } from 'node:fs/promises'
import assert from 'node:assert/strict'
import test, { before, beforeEach } from 'node:test'
import { db } from '../src/config/database.js'
import {
  drainPendingIntegrationHealthReports,
  recordIntegrationHealthTransition
} from '../src/services/integrationHealthReportsService.js'

const start = Date.parse('2026-11-01T12:00:00.000Z')
const timeAt = offset => new Date(start + offset)
const recorded = (source, id, state, offset) => recordIntegrationHealthTransition(source, id, state, timeAt(offset), { managed: () => true })

before(async () => {
  const sql = await readFile(new URL('../migrations/versioned/174_integration_health_reports.sql', import.meta.url), 'utf8')
  await db.exec(sql)
})

beforeEach(async () => {
  await db.run('DELETE FROM integration_health_reports')
})

test('quiet baseline, delayed events ignored, repeated failures keep first event and remain private', async () => {
  const rawId = '+526561234567'
  await recordIntegrationHealthTransition('whatsapp-qr', rawId, 'disconnected', timeAt(0), { managed: () => false })
  assert.equal(await db.get('SELECT source_key FROM integration_health_reports'), null)

  await recorded('whatsapp-qr', rawId, 'connected', 1000)
  await recorded('whatsapp-qr', rawId, 'connected', 3000)
  await recorded('whatsapp-qr', rawId, 'disconnected', 2000)
  await drainPendingIntegrationHealthReports({ send: () => assert.fail('Unexpected notice'), now: () => start + 3000 })

  const events = []
  const drain = offset => drainPendingIntegrationHealthReports({ send: async event => events.push(event), now: () => start + offset })
  await recorded('whatsapp-qr', rawId, 'disconnected', 4000)
  await recorded('whatsapp-qr', rawId, 'disconnected', 5000)
  await drain(5000)
  assert.deepEqual(events.map(({ provider, state, occurredAt, reason }) => ({ provider, state, occurredAt, reason })), [{
    provider: 'whatsapp',
    state: 'disconnected',
    occurredAt: timeAt(4000).toISOString(),
    reason: 'whatsapp_qr_remote_logout'
  }])
  assert.match(events[0].connectionId, /^[0-9a-f-]{36}$/)
  assert.ok(!JSON.stringify(events).includes(rawId))
  assert.ok(!JSON.stringify(await db.all('SELECT * FROM integration_health_reports')).includes(rawId))
  await drain(6000)
  assert.equal(events.length, 1)

  await recorded('whatsapp-qr', rawId, 'connected', 7000)
  await drain(7000)
  await recorded('whatsapp-qr', rawId, 'disconnected', 8000)
  await drain(8000)
  assert.deepEqual(events.map(event => event.state), ['disconnected', 'connected', 'disconnected'])
  assert.ok(events.every(event => event.connectionId === events[0].connectionId))
})

test('network failures retry exactly the same event and recovery supersedes pending outage after restart', async () => {
  const events = []
  const drain = (offset, fail = false) => drainPendingIntegrationHealthReports({
    now: () => start + offset,
    send: async event => {
      events.push(event)
      if (fail) throw new Error('installer unavailable')
    }
  })

  await recorded('whatsapp-meta', 'primary', 'disconnected', 1000)
  await drain(1000, true)
  await drain(60000)
  assert.equal(events.length, 1)
  await drain(61000, true)
  assert.deepEqual(events[1], events[0])
  await recorded('whatsapp-meta', 'primary', 'connected', 62000)
  await drain(62000)
  await drain(1000000)
  assert.equal(events.length, 3)
  assert.equal(events[2].state, 'connected')
  assert.equal(events[2].connectionId, events[0].connectionId)
})

test('an acknowledgement of an in-flight older report never clears a newer recovery', async () => {
  const events = []
  await recorded('whatsapp-meta', 'primary', 'disconnected', 1000)
  await drainPendingIntegrationHealthReports({
    now: () => start + 1000,
    send: async event => {
      events.push(event)
      await recorded('whatsapp-meta', 'primary', 'connected', 2000)
    }
  })
  await drainPendingIntegrationHealthReports({
    now: () => start + 2000,
    send: async event => events.push(event)
  })
  assert.deepEqual(events.map(event => event.state), ['disconnected', 'connected'])
})
