import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import express from 'express'
import apiAccessRoutes from '../src/routes/apiAccess.routes.js'
import { generateToken, generatePersistentSupportToken } from '../src/utils/auth.js'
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
  const clientId = randomUUID(), grantId = 'grant_' + randomUUID()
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


test('Developers panel signed-in HTTP routes are grant-scoped and reject delegated/unknown sessions', async () => {
  await setAppConfig('email_smtp_config',smtp)
  const app = express()
  app.use(express.json())
  app.use('/api/api-access',apiAccessRoutes)
  const server = await new Promise(resolve => {
    const listener = app.listen(0,'127.0.0.1',() => resolve(listener))
  })
  const root = 'http://127.0.0.1:' + server.address().port + '/api/api-access/mcp/connections/'
  const session = actor => generateToken({userId:actor.user.id,tokenVersion:0})
  const request = async (path, token, body) => {
    const response = await fetch(root + path, {
      method:body === undefined ? 'GET' : 'POST',
      headers:{...(token ? {Authorization:'Bearer ' + token} : {}),...(body === undefined ? {} : {'Content-Type':'application/json'})},
      ...(body === undefined ? {} : {body:JSON.stringify(body)})
    })
    return {status:response.status,body:await response.json()}
  }
  const path = owner.grant.id + '/wake'
  try {
    assert.equal((await request(path,null)).status,401)
    assert.equal((await request(path,'ristak_live_not_a_web_session')).status,401)
    assert.equal((await request(path,session(another))).status,404)
    assert.equal((await request(path+'/connect',session(another),{authorizeWakeSignals:true})).status,404)
    assert.equal((await request(path,generatePersistentSupportToken({userId:owner.user.id}))).status,403)
    assert.equal((await request(path,session(await actor('employee')))).status,403)
    assert.equal((await request(path,session(owner))).status,200)
    assert.equal((await request(path+'/connect',session(owner),{authorizeWakeSignals:true,recipient:'attacker@gmail.com'})).status,400)
    assert.equal((await request(path+'/connect',session(owner),{})).status,400)
    const connected = await request(path+'/connect',session(owner),{authorizeWakeSignals:true})
    assert.equal(connected.status,200)
    assert.equal(connected.body.recipient,mailbox)
    assert.equal(connected.body.connected,true)
    const status = await request(path,session(owner))
    assert.equal(status.status,200)
    assert.equal(status.body.connectionId,connected.body.connectionId)
    assert.ok(status.body.delivery)
    const queued = await request(path+'/test',session(owner),{})
    assert.equal(queued.status,200)
    assert.equal(queued.body.queued,true)
    assert.equal((await request(path+'/disconnect',session(owner),{})).body.connected,false)
    assert.equal((await request(path,session(owner))).body.connected,false)
    await db.run('UPDATE oauth_grants SET revoked_at=CURRENT_TIMESTAMP WHERE grant_id=?',[owner.grant.id])
    assert.equal((await request(path,session(owner))).status,404)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})
