// Una instancia por bandeja o hilo. Una lectura que ya había empezado al
// llegar el aviso puede devolver un estado anterior al mensaje.
const BATCH_MS = 80
const TRAILING_MS = 500

export class ChatLiveRefresh {
  private pending: (() => void) | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private revision = 0
  private reading = false
  private followUp = false

  request(refresh: () => void) {
    this.pending = refresh
    if (!this.reading) this.schedule(BATCH_MS)
  }

  requestOpenThread(
    eventContactId: string | undefined,
    active: { readonly current: string },
    refresh: (id: string) => void
  ) {
    const openId = active.current
    if (!openId || (eventContactId && eventContactId !== openId)) return
    this.request(() => {
      if (active.current === openId) refresh(openId)
    })
  }

  private schedule(delay: number) {
    // La ventana se mide desde el primer aviso. Una ráfaga continua no la alarga.
    if (this.timer !== null) return
    this.timer = setTimeout(() => {
      this.timer = null
      const refresh = this.pending
      this.pending = null
      refresh?.()
    }, delay)
  }

  // Llamar al iniciar una lectura real, incluida la apertura. Una petición
  // nueva cubre los avisos anteriores, nunca los que lleguen mientras responde.
  beginRead() {
    const isFollowUp = this.followUp
    this.reset()
    this.reading = true
    const revision = this.revision
    return () => {
      if (this.revision !== revision || !this.reading) return
      this.reading = false
      if (!this.pending) return
      this.followUp = !isFollowUp
      this.schedule(isFollowUp ? TRAILING_MS : 0)
    }
  }

  reset() {
    this.revision++
    if (this.timer !== null) clearTimeout(this.timer)
    this.timer = null
    this.pending = null
    this.reading = false
    this.followUp = false
  }
}
