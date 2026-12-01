import assert from 'node:assert/strict'
import test from 'node:test'
import { createUrgentNoticeFeed } from '../../shared/urgentNotices.ts'

const first = { id: 'first', title: 'Primero', action: 'info' }
const second = { id: 'second', title: 'Segundo', action: 'info' }

test('refresh only runs in the foreground and keeps the current notice while it remains active', async () => {
  let foreground = false
  let response = [first, second]
  let reads = 0
  let shown
  const feed = createUrgentNoticeFeed({
    isForeground: () => foreground,
    onNotice: (notice) => { shown = notice },
    load: async () => { reads += 1; return response },
    snooze: async () => {}
  })

  await feed.refresh()
  assert.equal(reads, 0)
  foreground = true
  await feed.refresh()
  assert.equal(shown, first)
  response = [second, first]
  await feed.refresh()
  assert.equal(shown, first)
  response = [second]
  await feed.refresh()
  assert.equal(shown, second)
  response = []
  await feed.refresh()
  assert.equal(shown, null)
  feed.dispose()
})

test('snoozing wins over a concurrent read that still reports the previous notice', async () => {
  let pendingRead
  let pendingWrite
  let readSignal
  let reads = 0
  const shown = []
  const feed = createUrgentNoticeFeed({
    isForeground: () => true,
    onNotice: (notice) => shown.push(notice?.id ?? null),
    load: async (signal) => {
      reads += 1
      if (reads === 1) return [first]
      if (reads === 3) return [second]
      readSignal = signal
      return new Promise((resolve) => { pendingRead = resolve })
    },
    snooze: (id) => {
      assert.equal(id, first.id)
      return new Promise((resolve) => { pendingWrite = resolve })
    }
  })

  await feed.refresh()
  const staleRefresh = feed.refresh()
  const snooze = feed.snooze(first.id)
  assert.equal(readSignal.aborted, true)
  assert.deepEqual(shown, [first.id, null])
  pendingRead([first])
  await staleRefresh
  await feed.refresh()
  assert.equal(reads, 2)
  pendingWrite()
  await snooze
  await feed.refresh()
  assert.deepEqual(shown, [first.id, null, second.id])
  feed.dispose()
})
