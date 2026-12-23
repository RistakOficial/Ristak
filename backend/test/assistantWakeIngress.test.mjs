import test, { before } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { databaseReady, db, setAppConfig } from '../src/config/database.js'
import { registerOAuthClient } from '../src/utils/oauthTokens.js'
import {
  captureQrChatMessage, getWhatsAppApiConfigKeys, processMetaDirectWebhookPayload
} from '../src/services/whatsappApiService.js'
import { upsertHighLevelConversationMessage } from '../src/services/highlevelConversationsSyncService.js'
import { processMetaSocialWebhook, upsertMetaSocialMessage } from '../src/services/metaSocialMessagingService.js'

const connectionId = randomUUID()
const grantId = randomUUID()
const subject = 'Ristak: bandeja pendiente 0123456789abcdef0123456789abcdef'
const mailbox = 'assistant-fixture@example.test'
const customer = '+15550002222'
const business = '+15550001111'
const privateText = 'PRIVATE_WAKE_INGRESS_FIXTURE_BODY'
const qrBusiness = '+15550003333'
const qrPhoneId = 'wake-ingress-qr-test'
const page = 'wake-test-business'
const participant = 'wake-test-participant'
const now = () => Math.floor(Date.now() / 1000)
const opaque = value => createHash('sha256').update(value).digest('hex')
const eventRows = () => db.all('SELECT * FROM assistant_wake_outbox WHERE connection_id = ? ORDER BY event_key', [connectionId])
const eventKeys = async () => new Set((await eventRows()).map(row => row.event_key))

before(async () => {
  await databaseReady
  if (!await db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'oauth_grants'")) {
    await db.exec(await readFile(new URL('../migrations/versioned/129_mcp_oauth_control_plane.sqlite.sql', import.meta.url), 'utf8'))
  }
  for (const file of ['175_assistant_wake_connections.sql', '176_assistant_wake_outbox.sql']) {
    await db.exec(await readFile(new URL('../migrations/versioned/' + file, import.meta.url), 'utf8'))
  }
  const user = await db.run(
    "INSERT INTO users (username, email, password_hash, role, is_active) VALUES (?, ?, 'not-used', 'admin', 1)",
    [mailbox, mailbox]
  )
  const client = await registerOAuthClient({
    clientName: 'Assistant wake test',
    redirectUris: ['http://127.0.0.1:9781/callback'],
    softwareId: 'assistant-wake-ingress-test'
  })
  await db.run(
    "INSERT INTO oauth_grants (grant_id, user_id, client_id, scope, resource) VALUES (?, ?, ?, ?, ?)",
    [grantId, user.lastID, client.client_id, 'ristak.read ristak.write ristak.execute', 'https://example.test/api/mcp']
  )
  // Isolate ingress: seed an already verified connection without SMTP credentials.
  // No dispatcher is started and all contacts/text are synthetic.
  await db.run(
    "INSERT INTO assistant_wake_connections (connection_id, user_id, grant_id, grant_version, recipient, sender, subject, verification_method) VALUES (?, ?, ?, 1, ?, ?, ?, 'direct')",
    [connectionId, user.lastID, grantId, mailbox, mailbox, subject]
  )

  const keys = getWhatsAppApiConfigKeys()
  await setAppConfig(keys.enabled, '0')
  await db.run(`
    INSERT INTO whatsapp_api_phone_numbers (
      id, provider, phone_number, display_phone_number, is_default_sender,
      api_send_enabled, qr_send_enabled, qr_status, qr_connected_phone, status
    ) VALUES (?, 'qr', ?, ?, 1, 0, 1, 'connected', ?, 'CONNECTED')
  `, [qrPhoneId, qrBusiness, qrBusiness, qrBusiness])
  await setAppConfig('meta_messenger_messaging_enabled', '1')
  await setAppConfig('meta_instagram_messaging_enabled', '1')
  await setAppConfig('meta_facebook_comments_enabled', '1')
})

function envelope(field, value) {
  return { object: 'whatsapp_business_account', entry: [{ id: 'waba-wake-test', changes: [{
    field, value: { metadata: { display_phone_number: business, phone_number_id: 'wake-test-api-phone' }, ...value }
  }] }] }
}

function inboundWhatsApp(wamid = `wamid.${randomUUID()}`) {
  return { id: wamid, from: customer, timestamp: String(now()), type: 'text', text: { body: privateText } }
}

test('official WhatsApp live inbound enqueues exactly once; retries, status and outgoing echo do not', async () => {
  const fresh = inboundWhatsApp()
  const baseline = await eventKeys()
  const payload = envelope('messages', { messages: [fresh] })
  const [result] = await processMetaDirectWebhookPayload({ payload })
  assert.ok(result?.messageId, JSON.stringify(result))
  const key = opaque('whatsapp:' + result.messageId)
  assert.deepEqual(await eventKeys(), new Set([...baseline, key]))
  assert.equal((await db.get('SELECT message_text FROM whatsapp_api_messages WHERE id = ?', [result.messageId])).message_text, privateText)

  await processMetaDirectWebhookPayload({ payload })
  await processMetaDirectWebhookPayload({ payload: envelope('messages', {
    statuses: [{ id: fresh.id, recipient_id: customer, status: 'read', timestamp: String(now()) }]
  }) })
  const echoId = 'wamid.echo.' + randomUUID()
  const history = inboundWhatsApp()
  await processMetaDirectWebhookPayload({ payload: envelope('smb_message_echoes', {
    smb_message_echoes: [{ id: echoId, to: customer, timestamp: String(now()), type: 'text', text: { body: privateText } }]
  }) })
  await processMetaDirectWebhookPayload({ payload: envelope('history', {
    history: [{ threads: [{ id: customer, messages: [history] }] }]
  }) })
  for (const wamid of [echoId, history.id]) {
    assert.ok(await db.get('SELECT id FROM whatsapp_api_messages WHERE wamid = ?', [wamid]), 'excluded webhook was persisted')
  }
  assert.deepEqual(await eventKeys(), new Set([...baseline, key]))
})

test('WhatsApp QR live inbound enqueues exactly once; history and outgoing do not', async () => {
  const baseline = await eventKeys()
  const input = {
    phoneNumberId: qrPhoneId, businessPhone: qrBusiness, direction: 'inbound',
    contactPhone: customer, wamid: `wake-qr-${randomUUID()}`, text: privateText,
    timestamp: new Date().toISOString()
  }
  const result = await captureQrChatMessage(input)
  assert.ok(result.messageId, JSON.stringify(result))
  const key = opaque('whatsapp:' + result.messageId)
  assert.deepEqual(await eventKeys(), new Set([...baseline, key]))
  await captureQrChatMessage(input)
  const historical = await captureQrChatMessage({ ...input, wamid: input.wamid + '-historical', historyImport: true })
  const outbound = await captureQrChatMessage({ ...input, wamid: input.wamid + '-outbound', direction: 'outbound' })
  assert.ok(historical.messageId)
  assert.ok(outbound.messageId)
  assert.deepEqual(await eventKeys(), new Set([...baseline, key]))
})

function socialEnvelope(platform, messaging) {
  return { object: platform === 'instagram' ? 'instagram' : 'page', entry: [{ id: page, messaging }] }
}

for (const platform of ['messenger', 'instagram']) {
  test(`${platform} webhook live inbound enqueues exactly once; duplicate, echo and imported history do not`, async () => {
    const baseline = await eventKeys()
    const mid = `wake-mid-${randomUUID()}`
    const message = {
      sender: { id: participant }, recipient: { id: page }, timestamp: Date.now(),
      message: { mid, text: privateText }
    }
    const payload = socialEnvelope(platform, [message])
    await processMetaSocialWebhook({ payload, signaturePreverified: true })
    const stored = await db.get('SELECT id, contact_id, meta_social_contact_id, message_text FROM meta_social_messages WHERE meta_message_id = ? AND platform = ?', [mid, platform])
    assert.equal(stored?.message_text, privateText)
    const key = opaque(platform + ':' + stored.id)
    assert.deepEqual(await eventKeys(), new Set([...baseline, key]))
    await processMetaSocialWebhook({ payload, signaturePreverified: true })
    await processMetaSocialWebhook({ signaturePreverified: true, payload: socialEnvelope(platform, [{
      sender: { id: page }, recipient: { id: participant }, timestamp: Date.now(),
      message: { mid: mid + '-echo', text: privateText, is_echo: true }
    }]) })
    await upsertMetaSocialMessage({
      socialContactId: stored.meta_social_contact_id, contactId: stored.contact_id, historyImport: true,
      socialMessage: {
        platform, metaMessageId: mid + '-history', senderId: participant, recipientId: page,
        direction: 'inbound', status: 'received', messageType: 'text', messageText: privateText,
        messageTimestamp: new Date().toISOString()
      }
    })
    for (const excludedMid of [mid + '-echo', mid + '-history']) {
      assert.ok(await db.get('SELECT id FROM meta_social_messages WHERE meta_message_id = ? AND platform = ?', [excludedMid, platform]), 'excluded social item was persisted')
    }
    assert.deepEqual(await eventKeys(), new Set([...baseline, key]))
  })
}

test('Facebook comment is stored but does not wake the assistant', async () => {
  const baseline = await eventKeys()
  const commentId = `wake-comment-${randomUUID()}`
  await processMetaSocialWebhook({
    signaturePreverified: true,
    payload: { object: 'page', entry: [{ id: page, time: now(), changes: [{
      field: 'feed', value: {
        item: 'comment', verb: 'add', comment_id: commentId, post_id: 'wake-fixture-post',
        from: { id: participant, name: 'Synthetic participant' },
        message: privateText, created_time: now()
      }
    }] }] }
  })
  const stored = await db.get('SELECT id FROM meta_social_messages WHERE comment_id = ?', [commentId])
  assert.ok(stored, 'fixture actually processed a comment')
  assert.deepEqual(await eventKeys(), baseline)
})

test('HighLevel espejo: sólo la primera importación viva con dirección explícita avisa', async () => {
  const beforeKeys = await eventKeys()
  const contactId = 'ghl-' + randomUUID()
  await db.run('INSERT INTO contacts(id,full_name,phone) VALUES(?,?,?)', [contactId, 'Synthetic', '+15550007777'])
  const base = { contactId, messageType: 'TYPE_WHATSAPP', direction: 'inbound',
    body: 'synthetic message', dateAdded: new Date().toISOString() }
  const live = { ...base, id: 'live-' + randomUUID() }
  const put = (message, notifyNewInbound) => upsertHighLevelConversationMessage({ message, notifyNewInbound,
    contactCache: new Map([[contactId, { id: contactId, full_name: 'Synthetic', phone: '+15550007777' }]]) })
  assert.equal((await put(live, true)).isNew, true)
  const liveKeys = await eventKeys()
  assert.equal(liveKeys.size, beforeKeys.size + 1)
  await put(live, true)
  for (const [tag, direction, notify] of [
    ['outgoing','outbound',true], ['history','inbound',false], ['unknown','',true]
  ]) {
    const result = await put({ ...base, id: tag + randomUUID(), body: tag, direction }, notify)
    assert.ok(result.saved > 0)
  }
  assert.deepEqual(await eventKeys(), liveKeys)
})

test('outbox stores opaque keys only, no conversation or contact content', async () => {
  const rows = await eventRows()
  assert.equal(rows.length, 5)
  const serialized = JSON.stringify(rows)
  const forbidden = [privateText, customer, participant, page, business, qrBusiness]
  for (const value of forbidden) assert.equal(serialized.includes(value), false)
  const ids = await db.all('SELECT id FROM contacts')
  for (const contact of ids) {
    assert.equal(serialized.includes(contact.id), false)
  }
  for (const row of rows) {
    assert.match(row.event_key, /^[0-9a-f]{64}$/)
    assert.equal(row.connection_id, connectionId)
    assert.equal(row.finished_at, null)
  }
  // Revocation must not leave durable jobs targeting this connection.
  await db.run('DELETE FROM assistant_wake_connections WHERE connection_id = ?', [connectionId])
  assert.equal((await eventRows()).length, 0)
  const [newInbound] = await processMetaDirectWebhookPayload({ payload: envelope('messages', { messages: [inboundWhatsApp()] }) })
  assert.ok(newInbound?.messageId, 'new messages still enter the inbox after disconnect')
  assert.equal((await db.all('SELECT * FROM assistant_wake_outbox')).length, 0)
})
