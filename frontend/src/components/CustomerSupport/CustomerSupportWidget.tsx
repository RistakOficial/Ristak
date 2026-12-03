import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react'
import { MessageCircle, Send } from 'lucide-react'
import { useLocation } from 'react-router-dom'
import { Button, Loading, Modal } from '@/components/common'
import { useAuth } from '@/contexts/AuthContext'
import { useTimezone } from '@/contexts/TimezoneContext'
import apiClient from '@/services/apiClient'
import { formatInTimezone } from '@/utils/timezone'
import {
  DESKTOP_LOGIN_PATH,
  PHONE_APP_LOGIN_PATH,
  PHONE_APP_TENANT_PATH,
  SETUP_PATH,
  isPhoneAppPath,
  isPublicCustomerExperiencePath,
  toCanonicalPhoneAppPath
} from '@/utils/phoneAccess'
import { CustomerSupportLink } from './CustomerSupportLink'
import styles from './CustomerSupportWidget.module.css'

const REFRESH_MS = 15_000
const MAX_MESSAGE_LENGTH = 4_000
const excludedPaths = new Set([
  DESKTOP_LOGIN_PATH, PHONE_APP_LOGIN_PATH, PHONE_APP_TENANT_PATH, SETUP_PATH,
  '/sso', '/reset-password', '/accept-invitation', '/license-blocked',
  '/oauth/authorize', '/mcp/actions/confirm'
])

type SupportConfig = { enabled: boolean; whatsappNumber: string | null; reason?: 'support_session' }
type SupportMessage = {
  id: string
  direction: 'customer' | 'support'
  text: string
  createdAt: string
}
type SupportThreadPage = { messages: SupportMessage[]; nextCursor: string | null }

function mergeMessages(previous: SupportMessage[], incoming: SupportMessage[]) {
  const byId = new Map(previous.map(message => [message.id, message]))
  for (const message of incoming) byId.set(message.id, message)
  return [...byId.values()].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id))
}

export function CustomerSupportWidget({ suspended }: { suspended: boolean }) {
  const { user, isLoading, needsSetup } = useAuth()
  const { pathname } = useLocation()
  const canonicalPath = toCanonicalPhoneAppPath(pathname.replace(/\/+$/, '') || '/')
  if (!user?.licenseEnforced || isLoading || needsSetup || excludedPaths.has(canonicalPath) ||
      isPublicCustomerExperiencePath(canonicalPath)) return null

  const raiseLauncher = isPhoneAppPath(canonicalPath) || canonicalPath === '/chat' || canonicalPath.startsWith('/chat/')
  return <SupportChat key={`${user.tenant}:${user.id}`} suspended={suspended} raiseLauncher={raiseLauncher} />
}

function SupportChat({ suspended, raiseLauncher }: { suspended: boolean; raiseLauncher: boolean }) {
  const { timezone } = useTimezone()
  const [open, setOpen] = useState(false)
  const [config, setConfig] = useState<SupportConfig | null>(null)
  const [configError, setConfigError] = useState(false)
  const [configAttempt, setConfigAttempt] = useState(0)
  const [messages, setMessages] = useState<SupportMessage[]>([])
  // undefined indica que falta la primera página, null que ya está todo el historial.
  const [nextCursor, setNextCursor] = useState<string | null>()
  const [olderState, setOlderState] = useState<'idle' | 'loading' | 'failed'>('idle')
  const [threadError, setThreadError] = useState(false)
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [sendError, setSendError] = useState(false)
  const sendAttempt = useRef<{ messageId: string; text: string } | null>(null)
  const sendRunning = useRef(false)
  const threadElement = useRef<HTMLDivElement>(null)
  const followLatest = useRef(true)
  const olderRequest = useRef<AbortController | null>(null)
  const readingPosition = useRef<{ top: number; height: number } | null>(null)
  const visible = open && !suspended

  useEffect(() => {
    if (!visible) return
    const controller = new AbortController()
    setConfigError(false)
    apiClient.get<SupportConfig>('/support/config', { signal: controller.signal })
      .then(result => {
        if (!controller.signal.aborted) setConfig(result)
      })
      .catch(() => {
        if (!controller.signal.aborted) setConfigError(true)
      })
    return () => controller.abort()
  }, [visible, configAttempt])

  const canChat = visible && config?.enabled === true && !configError
  useEffect(() => {
    if (!canChat) return
    const controller = new AbortController()
    let busy = false
    setOlderState('idle')

    async function refresh() {
      if (busy || document.visibilityState === 'hidden') return
      busy = true
      try {
        const page = await apiClient.get<SupportThreadPage>('/support/thread', {
          signal: controller.signal
        })
        if (controller.signal.aborted) return
        setMessages(current => mergeMessages(current, page.messages))
        setNextCursor(cursor => cursor === undefined ? page.nextCursor : cursor)
        setThreadError(false)
      } catch {
        if (!controller.signal.aborted) setThreadError(true)
      } finally {
        busy = false
      }
    }

    void refresh()
    const timer = window.setInterval(() => void refresh(), REFRESH_MS)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      controller.abort()
      olderRequest.current?.abort()
      olderRequest.current = null
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [canChat])

  useLayoutEffect(() => {
    const element = threadElement.current
    if (!element) return
    const position = readingPosition.current
    if (position) {
      element.scrollTop = position.top + element.scrollHeight - position.height
      readingPosition.current = null
    } else if (followLatest.current) {
      element.scrollTop = element.scrollHeight
    }
  }, [canChat, messages])

  async function loadOlder() {
    if (!canChat || !nextCursor || olderRequest.current) return
    const controller = new AbortController()
    olderRequest.current = controller
    setOlderState('loading')
    try {
      const page = await apiClient.get<SupportThreadPage>('/support/thread', {
        params: { before: nextCursor },
        signal: controller.signal
      })
      if (controller.signal.aborted) return
      const element = threadElement.current
      if (element) readingPosition.current = { top: element.scrollTop, height: element.scrollHeight }
      setMessages(current => mergeMessages(current, page.messages))
      setNextCursor(page.nextCursor)
      setOlderState('idle')
    } catch {
      if (!controller.signal.aborted) setOlderState('failed')
    } finally {
      if (olderRequest.current === controller) olderRequest.current = null
    }
  }

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const text = draft.trim()
    if (!canChat || !text || sendRunning.current) return
    if (sendAttempt.current?.text !== text) {
      sendAttempt.current = { text, messageId: crypto.randomUUID() }
    }
    sendRunning.current = true
    setSending(true)
    setSendError(false)
    try {
      const { message } = await apiClient.post<{ message: SupportMessage }>('/support/messages', sendAttempt.current)
      followLatest.current = true
      setMessages(current => mergeMessages(current, [message]))
      setDraft('')
      sendAttempt.current = null
    } catch {
      setSendError(true)
    } finally {
      sendRunning.current = false
      setSending(false)
    }
  }

  if (suspended) return null
  return (
    <>
      <Button
        type="button"
        className={raiseLauncher ? `${styles.launcher} ${styles.raised}` : styles.launcher}
        aria-haspopup="dialog"
        leftIcon={<MessageCircle size={19} aria-hidden="true" />}
        onClick={() => {
          followLatest.current = true
          readingPosition.current = null
          setMessages([])
          setNextCursor(undefined)
          setThreadError(false)
          setOpen(true)
        }}
      >
        Soporte
      </Button>
      <Modal
        isOpen={visible}
        onClose={() => setOpen(false)}
        closeOnBackdropClick={false}
        closeOnEscape={!sending}
        showCloseButton={!sending}
        title="Soporte de Ristak"
        size="sm"
        footer={<CustomerSupportLink whatsappNumber={config?.whatsappNumber} />}
      >
        {configError ? (
          <div className={styles.status}>
            <p role="status">No pudimos abrir el chat.</p>
            <Button type="button" size="sm" variant="secondary" onClick={() => setConfigAttempt(attempt => attempt + 1)}>
              Reintentar
            </Button>
          </div>
        ) : !config ? <Loading compact message="Abriendo soporte…" /> : !config.enabled ? (
          <p>{config.reason === 'support_session'
            ? 'Estás en una sesión de administrador de soporte. Para usar el chat de esta cuenta, entra como cliente.'
            : 'Usa la página de soporte para ponerte en contacto con nosotros.'}</p>
        ) : (
          <>
            {nextCursor && (
              <div className={styles.history}>
                <Button type="button" size="sm" variant="ghost" loading={olderState === 'loading'} onClick={loadOlder}>
                  Cargar mensajes anteriores
                </Button>
                {olderState === 'failed' && <p className={styles.feedback} role="status">No pudimos cargar esos mensajes. Inténtalo de nuevo.</p>}
              </div>
            )}
            <div
              ref={threadElement}
              className={styles.thread}
              role="log"
              aria-label="Conversación con soporte"
              tabIndex={0}
              onScroll={event => {
                const element = event.currentTarget
                followLatest.current = element.scrollHeight - element.clientHeight - element.scrollTop <= 32
              }}
            >
              {messages.map(message => (
                <div key={message.id} className={styles.message} data-direction={message.direction}>
                  <span className={styles.messageMeta}>
                    <span>{message.direction === 'customer' ? 'Tú' : 'Soporte'}</span>
                    <time dateTime={message.createdAt}>{formatInTimezone(message.createdAt, timezone, {
                      dateStyle: 'short',
                      timeStyle: 'short'
                    })}</time>
                  </span>
                  <p>{message.text}</p>
                </div>
              ))}
              {nextCursor === undefined && !threadError && messages.length === 0 && <Loading compact message="Cargando conversación…" />}
              {nextCursor === null && messages.length === 0 && <p className={styles.empty}>Cuéntanos en qué te podemos ayudar.</p>}
            </div>
            {threadError && <p className={styles.feedback} role="status">No pudimos actualizar la conversación. Volveremos a intentar.</p>}
            <form className={styles.composer} onSubmit={send}>
              <label className="sr-only" htmlFor="ristak-customer-support-message">Mensaje a soporte</label>
              <textarea
                id="ristak-customer-support-message"
                placeholder="Escribe tu mensaje…"
                rows={2}
                maxLength={MAX_MESSAGE_LENGTH}
                value={draft}
                disabled={sending}
                onChange={event => {
                  setDraft(event.target.value)
                  setSendError(false)
                }}
              />
              <Button type="submit" iconOnly aria-label="Enviar mensaje" title="Enviar mensaje" disabled={!draft.trim()} loading={sending}>
                <Send size={17} aria-hidden="true" />
              </Button>
            </form>
            {sendError && <p className={styles.feedback} role="status">No pudimos confirmar el envío. Puedes intentarlo de nuevo.</p>}
          </>
        )}
      </Modal>
    </>
  )
}
