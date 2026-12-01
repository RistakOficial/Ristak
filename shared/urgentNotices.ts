export type UrgentNotice = {
  id: string
  title: string
  message: string
  action: 'info' | 'whatsapp_qr' | 'whatsapp_api' | 'facebook' | 'google_calendar' | 'ai'
  repeat_minutes: number
  can_resolve: boolean
}

export const URGENT_NOTICE_POLL_MS = 60_000

export function urgentNoticeGuidance(notice: UrgentNotice, needsComputer: boolean): string | undefined {
  if (notice.action === 'info') return undefined
  if (!notice.can_resolve) return 'Si tu cuenta usa esta conexión, pídele a un administrador que la revise.'
  if (needsComputer) return 'Abre Ristak en tu computadora para resolverlo.'
  return undefined
}

type UrgentNoticeFeedOptions = {
  load: (signal: AbortSignal) => Promise<UrgentNotice[]>
  snooze: (id: string, signal: AbortSignal) => Promise<unknown>
  isForeground: () => boolean
  onNotice: (notice: UrgentNotice | null) => void
}

export function createUrgentNoticeFeed(options: UrgentNoticeFeedOptions) {
  let selected: UrgentNotice | null = null
  let read: AbortController | null = null
  let write: AbortController | null = null
  let disposed = false

  const show = (notice: UrgentNotice | null) => {
    selected = notice
    options.onNotice(notice)
  }

  const refresh = async () => {
    if (disposed || read || write || !options.isForeground()) return
    const request = new AbortController()
    read = request
    const timeout = setTimeout(() => {
      request.abort()
      if (read === request) read = null
    }, 15_000)
    try {
      const notices = await options.load(request.signal)
      if (request.signal.aborted) return
      show(notices.find((notice) => notice.id === selected?.id) ?? notices[0] ?? null)
    } catch {
      // A temporary network failure should not clear a known active notice.
    } finally {
      clearTimeout(timeout)
      if (read === request) read = null
    }
  }

  const snooze = async (id: string) => {
    if (disposed || selected?.id !== id || write) return false
    read?.abort()
    read = null
    const request = new AbortController()
    write = request
    show(null)
    // Let the user act right away. A failed save is reconciled on the next refresh.
    const timeout = setTimeout(() => {
      request.abort()
      if (write === request) write = null
    }, 10_000)
    try {
      await options.snooze(id, request.signal)
    } catch {
    } finally {
      clearTimeout(timeout)
      if (write === request) write = null
    }
    return true
  }

  return {
    refresh,
    snooze,
    dispose() {
      disposed = true
      read?.abort()
      write?.abort()
    }
  }
}
