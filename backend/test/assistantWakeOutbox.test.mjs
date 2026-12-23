import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { databaseReady, db, setAppConfig } from '../src/config/database.js'
import { encrypt, initializeMasterKey } from '../src/utils/encryption.js'
import { enqueueAssistantWake, enqueueAssistantWakeTest, drainAssistantWakeOutbox, getAssistantWakeDeliveryStatus } from '../src/services/assistantWakeOutboxService.js'
import { getVerifiedWakeMailbox, sendAssistantWakeChallenge, sendAssistantWakeEmail, setEmailTransportFactoryForTest } from '../src/services/emailService.js'
import { getActiveAssistantWakeConnection } from '../src/services/assistantWakeConnectionService.js'
import { isAssistantWakeConnected } from '../src/services/integrationConnectionStateService.js'

let userId
const grantId = randomUUID()
const clientId = randomUUID()
const connectionId = randomUUID()
const sender = 'test@gmail.com'
const subject = 'Ristak: bandeja pendiente ' + 'a'.repeat(32)
const sendLog = []
const optionsLog = []
let failSmtp = false
const smtpConfig = {
  connected: true, host: 'smtp.gmail.com', port: 587, security: 'starttls',
  username: sender, fromEmail: sender, fromName: 'A private brand', replyTo: 'private@example.test',
  lastVerifiedAt: new Date().toISOString()
}

async function makeDue() {
  await db.run('UPDATE assistant_wake_outbox SET next_attempt_at = ? WHERE finished_at IS NULL', ['2000-01-01T00:00:00.000Z'])
}

before(async () => {
  await databaseReady
  await initializeMasterKey()
  await db.exec(await readFile(new URL('../migrations/versioned/129_mcp_oauth_control_plane.sqlite.sql', import.meta.url), 'utf8'))
  await db.exec(await readFile(new URL('../migrations/versioned/175_assistant_wake_connections.sql', import.meta.url), 'utf8'))
  await db.exec(await readFile(new URL('../migrations/versioned/176_assistant_wake_outbox.sql', import.meta.url), 'utf8'))
  const user = await db.run(
    "INSERT INTO users (username,email,password_hash,role,is_active) VALUES (?,?,'unused','admin',1)",
    [sender, sender]
  )
  userId = user.lastID
  await db.run('INSERT INTO oauth_clients(client_id,client_name,redirect_uris) VALUES (?,?,?)', [clientId, 'test', '[]'])
  await db.run("INSERT INTO oauth_grants(grant_id,user_id,client_id,scope,resource) VALUES (?,?,?,'ristak.read ristak.write','test')",
    [grantId,userId,clientId])
  setEmailTransportFactoryForTest(options => {
    optionsLog.push(options)
    return {
      sendMail: async message => {
        sendLog.push(message)
        if (failSmtp) throw new Error('simulated SMTP temporary failure')
        return { accepted: [message.to] }
      }
    }
  })
})

after(async () => {
  setEmailTransportFactoryForTest(null)
})

test('no connection: no queue and no SMTP side effects; connected Gmail identity only', async () => {
  assert.equal(await isAssistantWakeConnected(), false)
  assert.equal((await enqueueAssistantWake({ eventId: 'disconnected-new-inbound' })).queued, false)
  await setAppConfig('email_smtp_config', smtpConfig)
  await setAppConfig('email_smtp_password', encrypt('test-only-fake-secret'))
  assert.deepEqual(await getVerifiedWakeMailbox(), { sender, recipient: sender })
  await db.run(
    `INSERT INTO assistant_wake_connections
     (connection_id,user_id,grant_id,grant_version,recipient,sender,subject,verification_method)
     VALUES (?,?,?,?,?,?,?,'direct')`,
    [connectionId,userId,grantId,1,sender,sender,subject])
  assert.equal(await isAssistantWakeConnected(), true)
  await assert.rejects(
    sendAssistantWakeChallenge({ sender, recipient: 'arbitrary@invalid.test', code: '12345678' }),
    /buzón no es válido/
  )
  await assert.rejects(
    sendAssistantWakeEmail({ sender: 'forged@gmail.com', recipient: sender, subject, batchId: randomUUID() }),
    /cambió o está desconectado/
  )
  assert.equal(sendLog.length, 0)
})

test('transaction rollback prevents notifications; canonical duplicate is ignored; two messages coalesce', async () => {
  await assert.rejects(db.transaction(async database => {
    await enqueueAssistantWake({ eventId: 'rolled-back-message-id', database })
    throw new Error('abort')
  }))
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM assistant_wake_outbox')).n, 0)
  const eventId = 'synthetic-api-message-001'
  assert.equal((await enqueueAssistantWake({ eventId })).queued, true)
  assert.equal((await enqueueAssistantWake({ eventId })).queued, false)
  assert.equal((await enqueueAssistantWake({ eventId: 'synthetic-messenger-message-002' })).queued, true)
  await makeDue()
  assert.equal((await drainAssistantWakeOutbox()).accepted, 1)
  assert.equal(sendLog.length, 1)
  const message = sendLog.at(-1)
  assert.equal(message.to, sender)
  assert.equal(message.from, sender)
  assert.equal(message.subject, subject)
  assert.ok(message.messageId.includes('ristak-wake-'))
  assert.equal(message.replyTo, undefined)
  assert.equal(message.html, undefined)
  assert.equal(message.attachments, undefined)
  assert.doesNotMatch(JSON.stringify(message), /synthetic|private\.example|A private brand/)
  assert.equal(optionsLog.at(-1).requireTLS, true)
  assert.equal(optionsLog.at(-1).tls.rejectUnauthorized, true)
  assert.equal((await drainAssistantWakeOutbox()).accepted, 0)
  assert.equal((await db.get("SELECT COUNT(*) AS n FROM assistant_wake_outbox WHERE outcome = 'accepted'")).n, 2)
  const delivery = await getAssistantWakeDeliveryStatus(connectionId)
  assert.equal(delivery.accepted, 2)
  assert.equal(delivery.pending, 0)
  assert.ok(delivery.lastAcceptedAt)
})

test('retry is durable, retains Message-ID; test event uses identical harmless payload', async () => {
  const connection = await getActiveAssistantWakeConnection(connectionId)
  assert.equal((await enqueueAssistantWakeTest(connection)).queued, true)
  await makeDue()
  failSmtp = true
  assert.equal((await drainAssistantWakeOutbox()).accepted, 0)
  const priorId = sendLog.at(-1).messageId
  const retry = await db.get('SELECT attempts, batch_id FROM assistant_wake_outbox WHERE finished_at IS NULL')
  assert.equal(retry.attempts, 1)
  assert.ok(retry.batch_id)
  failSmtp = false
  await makeDue()
  assert.equal((await drainAssistantWakeOutbox()).accepted, 1)
  assert.equal(sendLog.at(-1).messageId, priorId)
})

test('changed SMTP, revoked OAuth, or alias cannot dispatch pending events', async () => {
  assert.equal((await enqueueAssistantWake({ eventId: 'never-send-pending' })).queued, true)
  await makeDue()
  const count = sendLog.length
  await setAppConfig('email_smtp_config', { ...smtpConfig, fromEmail: 'other@gmail.com' })
  assert.equal(await getVerifiedWakeMailbox(), null)
  assert.equal(await isAssistantWakeConnected(), false)
  assert.equal((await drainAssistantWakeOutbox()).accepted, 0)
  await setAppConfig('email_smtp_config', smtpConfig)
  await db.run("UPDATE oauth_grants SET revoked_at = CURRENT_TIMESTAMP WHERE grant_id = ?", [grantId])
  assert.equal(await isAssistantWakeConnected(), false)
  assert.equal((await drainAssistantWakeOutbox()).accepted, 0)
  assert.equal(sendLog.length, count)
})

test('custom verified TLS sender can issue a fixed-scope Gmail challenge without leaking signature', async () => {
  await setAppConfig('email_smtp_config', { ...smtpConfig, host: 'smtp.example.test' })
  assert.deepEqual(await getVerifiedWakeMailbox(), { sender, recipient: null })
  assert.equal((await sendAssistantWakeChallenge({ sender, recipient: 'owner@gmail.com', code: '12345678' })).accepted, true)
  const message = sendLog.at(-1)
  assert.equal(message.subject, 'Ristak: verifica tu conexión de asistente')
  assert.match(message.text, /12345678/)
  assert.equal(message.replyTo, undefined)
  assert.equal(message.to, 'owner@gmail.com')
  assert.equal(message.from, sender)
  await assert.rejects(sendAssistantWakeChallenge({ sender, recipient: 'x@example.test', code: '12345678' }), /buzón no es válido/)
  await setAppConfig('email_smtp_config', { ...smtpConfig, host: 'smtp.example.test', security: 'none' })
  assert.equal(await getVerifiedWakeMailbox(), null)
})
