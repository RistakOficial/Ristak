import { useEffect, useId, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { Button } from '@/components/common/Button'
import { Modal } from '@/components/common/Modal'
import { PhoneButton, PhoneSheet } from '@/components/phone/ui'
import { useAuth } from '@/contexts/AuthContext'
import apiClient from '@/services/apiClient'
import {
  DESKTOP_LOGIN_PATH,
  PHONE_APP_LOGIN_PATH,
  PHONE_APP_TENANT_PATH,
  SETUP_PATH,
  isPhoneAppPath,
  isPublicCustomerExperiencePath,
  toCanonicalPhoneAppPath
} from '@/utils/phoneAccess'
import {
  createUrgentNoticeFeed,
  urgentNoticeGuidance,
  URGENT_NOTICE_POLL_MS,
  type UrgentNotice
} from '../../../../shared/urgentNotices'
import styles from './UrgentNoticePopup.module.css'

const excludedPaths = new Set([
  DESKTOP_LOGIN_PATH, PHONE_APP_LOGIN_PATH, PHONE_APP_TENANT_PATH, SETUP_PATH,
  '/sso', '/reset-password', '/accept-invitation', '/license-blocked',
  '/oauth/authorize', '/mcp/actions/confirm'
])

const resolveActions: Partial<Record<UrgentNotice['action'], { label: string; path: string }>> = {
  whatsapp_qr: { label: 'Revisar WhatsApp por QR', path: '/settings/whatsapp/numbers' },
  whatsapp_api: { label: 'Revisar WhatsApp API', path: '/settings/whatsapp/numbers' },
  facebook: { label: 'Revisar conexión de Facebook', path: '/settings/meta-ads/redes-sociales' },
  google_calendar: { label: 'Revisar Google Calendar', path: '/settings/calendars/google' },
  ai: { label: 'Revisar conexión de IA', path: '/ai-agent/conversational' }
}

export function UrgentNoticePopup({ suspended }: { suspended: boolean }) {
  const { user, isLoading, needsSetup } = useAuth()
  const { pathname } = useLocation()
  const canonicalPath = toCanonicalPhoneAppPath(pathname.replace(/\/+$/, '') || '/')
  if (!user || isLoading || needsSetup || excludedPaths.has(canonicalPath) || isPublicCustomerExperiencePath(canonicalPath)) {
    return null
  }

  return <UrgentNoticeFeed key={`${user.tenant}:${user.id}`} isPhone={isPhoneAppPath(canonicalPath)} suspended={suspended} />
}

function UrgentNoticeFeed({ isPhone, suspended }: { isPhone: boolean; suspended: boolean }) {
  const navigate = useNavigate()
  const [notice, setNotice] = useState<UrgentNotice | null>(null)
  const lastNoticeRef = useRef<UrgentNotice | null>(null)
  const feedRef = useRef<ReturnType<typeof createUrgentNoticeFeed> | null>(null)
  const descriptionId = useId()

  useEffect(() => {
    const feed = createUrgentNoticeFeed({
      isForeground: () => document.visibilityState === 'visible',
      onNotice: (next) => {
        if (next) lastNoticeRef.current = next
        setNotice(next)
      },
      load: async (signal) => {
        const result = await apiClient.get<{ notices?: UrgentNotice[] }>('/urgent-notices', { signal })
        return result.notices ?? []
      },
      snooze: (id, signal) => apiClient.post(`/urgent-notices/${encodeURIComponent(id)}/snooze`, undefined, { signal })
    })
    feedRef.current = feed
    const refresh = () => { void feed.refresh() }
    refresh()
    const poll = window.setInterval(refresh, URGENT_NOTICE_POLL_MS)
    document.addEventListener('visibilitychange', refresh)
    window.addEventListener('focus', refresh)
    window.addEventListener('online', refresh)
    return () => {
      feed.dispose()
      feedRef.current = null
      window.clearInterval(poll)
      document.removeEventListener('visibilitychange', refresh)
      window.removeEventListener('focus', refresh)
      window.removeEventListener('online', refresh)
    }
  }, [])

  const displayedNotice = notice ?? (isPhone ? lastNoticeRef.current : null)
  if (!displayedNotice || (!isPhone && suspended)) return null

  const defer = () => { void feedRef.current?.snooze(displayedNotice.id) }
  const resolution = !isPhone && displayedNotice.can_resolve ? resolveActions[displayedNotice.action] : undefined
  const guidance = urgentNoticeGuidance(displayedNotice, isPhone)
  const body = (
    <div className={styles.copy} id={descriptionId}>
      <p>{displayedNotice.message}</p>
      {guidance && <p>{guidance}</p>}
    </div>
  )

  if (isPhone) {
    return (
      <PhoneSheet
        key={displayedNotice.id}
        isOpen={Boolean(notice) && !suspended}
        onClose={defer}
        title={displayedNotice.title}
        subtitle="Aviso urgente"
        panelClassName={styles.phoneNotice}
        contentClassName={styles.phoneContent}
      >
        {body}
        <PhoneButton fullWidth onClick={defer}>Recordarme después</PhoneButton>
      </PhoneSheet>
    )
  }

  return (
    <Modal
      key={displayedNotice.id}
      isOpen
      onClose={defer}
      title={displayedNotice.title}
      subtitle="Aviso urgente"
      type="alert"
      role="alertdialog"
      ariaDescribedBy={descriptionId}
      closeOnBackdropClick={false}
      showCloseButton={false}
      className={styles.notice}
      footer={(
        <>
          <Button variant={resolution ? 'secondary' : 'primary'} onClick={defer}>Recordarme después</Button>
          {resolution && (
            <Button onClick={() => { defer(); navigate(resolution.path) }}>{resolution.label}</Button>
          )}
        </>
      )}
    >
      {body}
    </Modal>
  )
}
