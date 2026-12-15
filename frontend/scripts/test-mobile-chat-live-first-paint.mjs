import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build, transform } from 'esbuild'

const policySource = await readFile(
  new URL('../src/pages/PhoneChat/chatLiveFirstPolicy.ts', import.meta.url),
  'utf8'
)
const compiledPolicy = await transform(policySource, {
  loader: 'ts',
  format: 'esm',
  target: 'es2020'
})
const policyModuleUrl = `data:text/javascript;base64,${Buffer.from(compiledPolicy.code).toString('base64')}`
const {
  MOBILE_CHAT_CACHE_FALLBACK_GRACE_MS,
  shouldRevealMobileChatCacheFallback
} = await import(policyModuleUrl)

const historyPaginationPolicySource = await readFile(
  new URL('../src/pages/PhoneChat/conversationHistoryPaginationPolicy.ts', import.meta.url),
  'utf8'
)
const compiledHistoryPaginationPolicy = await transform(historyPaginationPolicySource, {
  loader: 'ts',
  format: 'esm',
  target: 'es2020'
})
const historyPaginationPolicyModuleUrl = `data:text/javascript;base64,${Buffer.from(compiledHistoryPaginationPolicy.code).toString('base64')}`
const { ConversationHistoryPaginationGate } = await import(historyPaginationPolicyModuleUrl)

assert.equal(MOBILE_CHAT_CACHE_FALLBACK_GRACE_MS, 350)
assert.equal(shouldRevealMobileChatCacheFallback({
  freshResolved: false,
  hasCachedData: true,
  requestIsCurrent: true
}), true)
assert.equal(shouldRevealMobileChatCacheFallback({
  freshResolved: true,
  hasCachedData: true,
  requestIsCurrent: true
}), false)

const historyPaginationGate = new ConversationHistoryPaginationGate()
assert.equal(historyPaginationGate.consumeIfAtBoundary(true), false)
historyPaginationGate.touchDidStart(0, 0)
assert.equal(historyPaginationGate.touchDidMove(12, 2), false)
assert.equal(historyPaginationGate.consumeIfAtBoundary(true), false)
historyPaginationGate.touchDidStart(0, 0)
assert.equal(historyPaginationGate.touchDidMove(0, -12), false)
assert.equal(historyPaginationGate.consumeIfAtBoundary(true), false)
historyPaginationGate.touchDidStart(0, 0)
assert.equal(historyPaginationGate.touchDidMove(2, 12), true)
assert.equal(historyPaginationGate.consumeIfAtBoundary(false), false)
assert.equal(historyPaginationGate.consumeIfAtBoundary(true), true)
assert.equal(historyPaginationGate.consumeIfAtBoundary(true), false)
assert.equal(historyPaginationGate.wheelDidMove(0), false)
assert.equal(historyPaginationGate.wheelDidMove(10), false)
assert.equal(historyPaginationGate.wheelDidMove(-10), true)
assert.equal(historyPaginationGate.consumeIfAtBoundary(true), true)
historyPaginationGate.touchDidStart(4, 20)
assert.equal(historyPaginationGate.touchDidMove(4, 100), true)
assert.equal(historyPaginationGate.touchDidMove(4, 70), false)
assert.equal(historyPaginationGate.consumeIfAtBoundary(true), false, 'invertir el gesto cancela la carga pendiente')
assert.equal(historyPaginationGate.touchDidMove(4, 90), true)
assert.equal(historyPaginationGate.consumeIfAtBoundary(true), true)
assert.equal(historyPaginationGate.touchDidMove(4, 115), false, 'un solo gesto no puede pedir dos páginas')
assert.equal(historyPaginationGate.wheelDidMove(-10), true)
assert.equal(historyPaginationGate.wheelDidMove(10), false)
assert.equal(historyPaginationGate.consumeIfAtBoundary(true), false)

// Simula el DOM antes y después de cada actualización de React. La fila que se
// está leyendo al llegar la respuesta puede ser otra que al iniciar la carga.
const readingPositionBundle = await build({
  entryPoints: [fileURLToPath(new URL('../src/pages/PhoneChat/ConversationReadingPosition.ts', import.meta.url))],
  bundle: true, platform: 'node', format: 'esm', write: false
})
const { ConversationReadingPosition } = await import(
  `data:text/javascript;base64,${Buffer.from(readingPositionBundle.outputFiles[0].contents).toString('base64')}`
)
let banner = 0
const pane = {
  scrollTop: 20,
  getBoundingClientRect: () => ({ top: 60, bottom: 460 }),
  querySelectorAll: () => rows,
  contains: row => rows.includes(row)
}
const makeRow = () => ({
  getBoundingClientRect() {
    const top = 60 + banner + rows.indexOf(this) * 50 - pane.scrollTop
    return { top, bottom: top + 50 }
  }
})
const rows = Array.from({ length: 100 }, makeRow)
let previous = {
  paneRef: { current: pane }, followingLatestRef: { current: false }, contactId: 'A',
  loadingHistory: false, cacheStatus: null, groups: rows.slice()
}
const commit = (changes, updateDOM) => {
  const next = { ...previous, ...changes }
  const view = new ConversationReadingPosition(next)
  const snapshot = view.getSnapshotBeforeUpdate(previous)
  updateDOM()
  view.componentDidUpdate(previous, {}, snapshot)
  previous = next
}
commit({ loadingHistory: true }, () => { banner = 40 })
assert.equal(pane.scrollTop, 60, 'el indicador debe conservar el mensaje visible')
pane.scrollTop = 1080
const reading = rows[20]
const beforePage = reading.getBoundingClientRect().top
commit({ loadingHistory: false, groups: [] }, () => {
  banner = 0
  rows.unshift(...Array.from({ length: 50 }, makeRow))
  rows.push(makeRow(), makeRow())
})
assert.equal(reading.getBoundingClientRect().top, beforePage, 'el historial respeta el avance durante la espera y los mensajes nuevos al final')
const nextReading = rows[71]
const beforeRemoval = nextReading.getBoundingClientRect().top
commit({ groups: [] }, () => { rows.splice(rows.indexOf(reading), 1) })
assert.equal(nextReading.getBoundingClientRect().top, beforeRemoval, 'la siguiente fila visible sirve si desaparece la primera')
const beforeCache = nextReading.getBoundingClientRect().top
commit({ cacheStatus: 'refreshing' }, () => { banner = 60 })
commit({ cacheStatus: 'saved' }, () => { banner = 40 })
assert.equal(nextReading.getBoundingClientRect().top, beforeCache, 'el aviso de caché puede cambiar de alto')
commit({ cacheStatus: null, groups: [] }, () => { banner = 0; rows.push(makeRow()) })
assert.equal(nextReading.getBoundingClientRect().top, beforeCache, 'la descarga inicial no interrumpe la lectura del respaldo')
const beforeSwitch = pane.scrollTop
commit({ contactId: 'B' }, () => { rows.unshift(makeRow()) })
assert.equal(pane.scrollTop, beforeSwitch, 'la posición no se transfiere entre contactos')
commit({ followingLatestRef: { current: true }, groups: [] }, () => { rows.unshift(makeRow()) })
assert.equal(pane.scrollTop, beforeSwitch, 'el ancla de lectura se desactiva al volver al final')

const phoneChatSource = await readFile(
  new URL('../src/pages/PhoneChat/PhoneChat.tsx', import.meta.url),
  'utf8'
)

assert.match(
  phoneChatSource,
  /if \(!append && !silentRefresh && hasCachedChats\) \{[\s\S]{0,260}revealCachedChats\(\)/,
  'la bandeja web móvil debe pintar el snapshot en el primer frame'
)
assert.doesNotMatch(
  phoneChatSource,
  /window\.setTimeout\(revealCachedChats, MOBILE_CHAT_CACHE_FALLBACK_GRACE_MS\)/,
  'la bandeja no debe esperar una gracia que pueda dejarla en blanco'
)
assert.match(
  phoneChatSource,
  /window\.setTimeout\(revealCachedConversation, MOBILE_CHAT_CACHE_FALLBACK_GRACE_MS\)/,
  'la conversación sólo debe revelar su caché después de la gracia live-first'
)
assert.match(
  phoneChatSource,
  /freshPage\.length === 0 && cacheWasRevealed && chatsRef\.current\.length > 0/,
  'un vacío inicial contradictorio debe confirmarse antes de borrar la bandeja visible'
)
assert.match(
  phoneChatSource,
  /Mostrando información guardada/,
  'el fallback local debe identificarse claramente para el usuario'
)
assert.match(
  phoneChatSource,
  /conversationHistoryPaginationGateRef\.current\.consumeIfAtBoundary\(/,
  'el historial web móvil sólo debe paginar después de un gesto real'
)
assert.match(
  phoneChatSource,
  /onTouchMove=\{handleMessagesPaneTouchMove\}/,
  'el chat web móvil debe distinguir el arrastre del usuario de un relayout'
)

assert.match(phoneChatSource, /<ConversationReadingPosition[\s\S]+?\{renderMessages\(\)\}/)
assert.doesNotMatch(phoneChatSource, /previousScrollHeight|previousScrollTop/, 'la página no debe restaurar coordenadas previas a la petición')
assert.match(
  phoneChatSource,
  /conversationOpen && \(openedConversation \|\| messagesPaneNearBottomRef\.current \|\| sendingMessage\)/,
  'terminar de cargar no debe activar el auto-scroll después de un gesto'
)
assert.match(
  phoneChatSource,
  /if \(conversationOpenRef\.current && messagesPaneNearBottomRef\.current\) scrollMessagesPaneToBottom\(\)/,
  'el trabajo pendiente debe verificar de nuevo si el lector continúa al final'
)

console.log('Mobile web Chat inbox-first/thread-live-first paint contract OK')
