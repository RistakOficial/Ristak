import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { databaseReady, db, setAppConfig } from '../src/config/database.js'
import { initializeMasterKey, encrypt } from '../src/utils/encryption.js'
import { callRegisteredMcpTool, listMcpToolDefinitions } from '../src/mcp/toolRegistry.js'
import { setEmailTransportFactoryForTest } from '../src/services/emailService.js'
import {
  connectAssistantWake, disconnectAssistantWake, getAssistantWakeStatus,
  getActiveAssistantWakeConnection, requestAssistantWakeChallenge,
  confirmAssistantWakeChallenge, reconcileAssistantWakeMailbox
} from '../src/services/assistantWakeConnectionService.js'

let owner, another
const mailbox = 'owner@gmail.com'
const alternate = 'another@gmail.com'
const messages = []
const smtp = {
  connected: true, host: 'smtp.gmail.com', port: 587, security: 'starttls',
  username: mailbox, fromEmail: mailbox, lastVerifiedAt: new Date().toISOString()
}
async function actor(role = 'admin') {
  const email = randomUUID() + '@example.test'
  const userId = (await db.run(
    "INSERT INTO users(username,email,password_hash,role,is_active) VALUES (?,?,'unused',?,1)",
    [email,email,role])).lastID
  const clientId = randomUUID(), grantId = randomUUID()
  await db.run('INSERT INTO oauth_clients(client_id,client_name,redirect_uris) VALUES (?,?,?)',
    [clientId, 'test', '[]'])
  await db.run("INSERT INTO oauth_grants(grant_id,user_id,client_id,scope,resource) VALUES (?,?,?,'ristak.read ristak.write','test')",
    [grantId,userId,clientId])
  return { user: { id: userId, role }, grant: { id: grantId }, mcpUser: { clientId, grantId }, scopes: ['ristak.read','ristak.write'] }
}
before(async () => {
  await databaseReady
  await initializeMasterKey()
  await db.exec(await readFile(new URL('../migrations/versioned/129_mcp_oauth_control_plane.sqlite.sql', import.meta.url), 'utf8'))
  await db.exec(await readFile(new URL('../migrations/versioned/175_assistant_wake_connections.sql', import.meta.url), 'utf8'))
  await db.exec(await readFile(new URL('../migrations/versioned/176_assistant_wake_outbox.sql', import.meta.url), 'utf8'))
  owner = await actor()
  another = await actor()
  await setAppConfig('email_smtp_config', smtp)
  await setAppConfig('email_smtp_password', encrypt('synthetic-test-secret'))
  setEmailTransportFactoryForTest(() => ({
    sendMail: async message => {
      messages.push(message)
      return { accepted: [message.to] }
    }
  }))
})
after(async () => {
  await db.run('DELETE FROM assistant_wake_connections')
  await reconcileAssistantWakeMailbox()
  setEmailTransportFactoryForTest(null)
})

test('explicit consent, actual grant and administrator; no recipient inherited from profile', async () => {
  const employee = await actor('employee')
  await assert.rejects(connectAssistantWake(employee, {authorizeWakeSignals:true}), /administrador/)
  await assert.rejects(connectAssistantWake({...owner, supportDelegation:true}, {authorizeWakeSignals:true}), /administrador/)
  await assert.rejects(connectAssistantWake(owner), /Autoriza primero/)
  const status = await connectAssistantWake(owner,{authorizeWakeSignals:true})
  assert.equal(status.connected,true)
  assert.equal(status.sender,mailbox)
  assert.equal(status.recipient,mailbox)
  assert.match(status.subject,/^Ristak: bandeja pendiente [a-f0-9]{32}$/)
  assert.equal((await connectAssistantWake(owner,{authorizeWakeSignals:true})).connectionId,status.connectionId)
  assert.equal((await getAssistantWakeStatus(another)).connected,false)
  assert.equal((await getActiveAssistantWakeConnection(status.connectionId)).recipient,mailbox)
  await db.run('UPDATE oauth_grants SET version=version+1 WHERE grant_id=?',[owner.grant.id])
  assert.equal(await getActiveAssistantWakeConnection(status.connectionId),null)
  await disconnectAssistantWake(owner)
})

test('alternate recipient requires proof; codes are hashed, failed attempts persist, no wake before confirmation', async () => {
  await setAppConfig('email_smtp_config', {...smtp, host:'mail.example.test'})
  await assert.rejects(connectAssistantWake(owner,{authorizeWakeSignals:true}), /conexión directa/)
  await assert.rejects(requestAssistantWakeChallenge(owner, {recipient:'not-google@example.test',authorizeVerification:true}), /Gmail válido/)
  await assert.rejects(requestAssistantWakeChallenge(owner, {recipient:alternate}), /Autoriza expresamente/)
  const confirmationRequest = await requestAssistantWakeChallenge(owner, {recipient:alternate,authorizeVerification:true})
  assert.equal(confirmationRequest.sent,true)
  assert.equal(confirmationRequest.verificationSecret,undefined)
  assert.equal((await getAssistantWakeStatus(owner)).connected,false)
  const code = messages.at(-1).text.match(/\b\d{8}\b/)[0]
  const challenge = await db.get('SELECT * FROM assistant_wake_challenges WHERE grant_id=?',[owner.grant.id])
  assert.notEqual(challenge.secret_hash,code)
  await assert.rejects(requestAssistantWakeChallenge(owner, {recipient:alternate,authorizeVerification:true}), /Espera/)
  await assert.rejects(confirmAssistantWakeChallenge(another,{verificationSecret:code,authorizeWakeSignals:true}), /no es válido/)
  const bad = code === '12345678' ? '87654321' : '12345678'
  await assert.rejects(confirmAssistantWakeChallenge(owner,{verificationSecret:bad,authorizeWakeSignals:true}), /no es válido/)
  assert.equal((await db.get('SELECT attempts FROM assistant_wake_challenges WHERE challenge_id=?',[challenge.challenge_id])).attempts,1)
  const status = await callRegisteredMcpTool(owner,'mcp_assistant_wake_verify_confirm',{verificationSecret:code,authorizeWakeSignals:true})
  assert.equal(status.connected,true)
  assert.equal(status.recipient,alternate)
  const audit = await db.get("SELECT input_redacted_json FROM mcp_audit_log WHERE tool_name = 'mcp_assistant_wake_verify_confirm' ORDER BY id DESC LIMIT 1")
  assert.ok(audit)
  assert.equal(audit.input_redacted_json.includes(code),false)
  assert.equal((await getActiveAssistantWakeConnection(status.connectionId)).recipient,alternate)
  await assert.rejects(confirmAssistantWakeChallenge(owner,{verificationSecret:code,authorizeWakeSignals:true}), /no es válido/)
  await setAppConfig('email_smtp_config',{...smtp,username:'different@gmail.com',fromEmail:'different@gmail.com'})
  await reconcileAssistantWakeMailbox()
  assert.equal(await getActiveAssistantWakeConnection(status.connectionId),null)
})
