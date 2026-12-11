import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { ChatLiveRefresh } from '../src/services/chatLiveRefresh.ts'

test('otro chat a los 48 ms no desplaza el hilo QR abierto ni reinicia la ventana', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const inbox = new ChatLiveRefresh()
  const thread = new ChatLiveRefresh()
  const active = { current: 'A' }
  const reads = []
  const event = id => {
    inbox.request(() => reads.push('inbox'))
    thread.requestOpenThread(id, active, id => reads.push(id))
  }

  event('A')
  t.mock.timers.tick(48)
  event('B')
  event('C')
  t.mock.timers.tick(32)
  assert.deepEqual(reads, ['inbox', 'A'])
  event('B')
  t.mock.timers.tick(80)
  assert.deepEqual(reads, ['inbox', 'A', 'inbox'])

  event('A')
  active.current = 'B'
  t.mock.timers.tick(80)
  assert.deepEqual(reads, ['inbox', 'A', 'inbox', 'inbox'])
})

test('la apertura absorbe avisos previos y conserva los posteriores con una sola lectura extra', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const queue = new ChatLiveRefresh()
  let finish
  let reads = 0
  const read = () => {
    reads++
    finish = queue.beginRead()
  }

  queue.request(read)
  read()
  t.mock.timers.tick(100)
  assert.equal(reads, 1)
  for (let i = 0; i < 30; i++) queue.request(read)
  t.mock.timers.tick(100)
  assert.equal(reads, 1)
  finish()
  t.mock.timers.tick(0)
  assert.equal(reads, 2)

  queue.request(read)
  finish()
  t.mock.timers.tick(499)
  queue.request(read)
  assert.equal(reads, 2)
  t.mock.timers.tick(1)
  assert.equal(reads, 3)
  finish()
  t.mock.timers.tick(2000)
  assert.equal(reads, 3)
})

test('una bandeja lenta no bloquea el hilo y una lectura anterior no libera la nueva', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const inbox = new ChatLiveRefresh()
  const thread = new ChatLiveRefresh()
  const stale = inbox.beginRead()
  const current = inbox.beginRead()
  const reads = []
  inbox.request(() => reads.push('inbox'))
  thread.requestOpenThread(undefined, { current: 'A' }, id => reads.push(id))
  stale()
  t.mock.timers.tick(100)
  assert.deepEqual(reads, ['A'])
  current()
  t.mock.timers.tick(0)
  assert.deepEqual(reads, ['A', 'inbox'])

  inbox.request(() => reads.push('late'))
  inbox.reset()
  const finish = thread.beginRead()
  thread.request(() => reads.push('late'))
  thread.reset()
  finish()
  t.mock.timers.tick(2000)
  assert.deepEqual(reads, ['A', 'inbox'])
})

test('el stream vuelve a consultar una vez tras un corte, nunca por la apertura ni por un latido', async t => {
  const { outputFiles } = await build({
    entryPoints: [fileURLToPath(new URL('../src/services/chatLiveEventsService.ts', import.meta.url))],
    bundle: true, format: 'esm', write: false, define: { 'import.meta.env': '{}' }
  })
  const { subscribeToChatLiveEvents } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const previousWindow = globalThis.window
  globalThis.window = { setTimeout, clearTimeout, setInterval, clearInterval }
  t.after(() => {
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
  })

  const streams = []
  const fetch = t.mock.method(globalThis, 'fetch', async (_path, { signal }) => {
    const body = new ReadableStream({
      start(controller) {
        streams.push(controller)
        signal.addEventListener('abort', () => controller.close(), { once: true })
      }
    })
    return new Response(body)
  })
  const events = []
  const settle = () => new Promise(resolve => setImmediate(resolve))
  const stop = subscribeToChatLiveEvents({
    onMessage: event => events.push(event.transport),
    onReconnect: () => events.push('reconnect')
  })
  t.after(stop)
  await settle()
  assert.deepEqual(events, [])
  const encoder = new TextEncoder()
  streams[0].enqueue(encoder.encode('event: chat_message\ndata: {"type":"chat_message","contactId":"A","transport":"qr"}\n\n'))
  await settle()
  assert.deepEqual(events, ['qr'])
  streams[0].close()
  await settle()
  t.mock.timers.tick(1000)
  await settle()
  assert.deepEqual(events, ['qr', 'reconnect'])
  streams[1].enqueue(encoder.encode(': heartbeat\n\n'))
  await settle()
  stop()
  await settle()
  t.mock.timers.tick(60000)
  assert.equal(fetch.mock.callCount(), 2)
  assert.deepEqual(events, ['qr', 'reconnect'])
})
