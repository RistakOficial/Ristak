type TouchPoint = {
  x: number
  y: number
}

const MINIMUM_VERTICAL_DRAG_PX = 6

/**
 * Separa el gesto humano de los eventos `scroll` creados por relayouts,
 * restauraciones de ancla o descargas tardías. El permiso es de un solo uso:
 * una página histórica requiere un gesto vertical nuevo.
 */
export class ConversationHistoryPaginationGate {
  private pendingUserGesture = false
  private touchStart: TouchPoint | null = null

  reset() {
    this.pendingUserGesture = false
    this.touchStart = null
  }

  touchDidStart(clientX?: number, clientY?: number) {
    this.pendingUserGesture = false
    this.touchStart = this.validPoint(clientX, clientY)
  }

  touchDidMove(clientX?: number, clientY?: number) {
    const current = this.validPoint(clientX, clientY)
    if (!this.touchStart || !current) return false

    const verticalDistance = current.y - this.touchStart.y
    const horizontalDistance = Math.abs(current.x - this.touchStart.x)
    if (Math.abs(verticalDistance) < MINIMUM_VERTICAL_DRAG_PX || Math.abs(verticalDistance) <= horizontalDistance) {
      return false
    }

    // Medir desde el último tramo permite detectar un cambio de sentido
    // sin levantar el dedo. Consumir la página termina el gesto completo.
    this.touchStart = current
    if (verticalDistance < 0) {
      this.pendingUserGesture = false
      return false
    }
    if (this.pendingUserGesture) return false
    this.pendingUserGesture = true
    return true
  }

  touchDidEnd() {
    this.touchStart = null
  }

  wheelDidMove(deltaY: number) {
    if (!Number.isFinite(deltaY) || Math.abs(deltaY) < 1) return false
    this.pendingUserGesture = deltaY < 0
    return this.pendingUserGesture
  }

  consumeIfAtBoundary(isAtBoundary: boolean) {
    if (!isAtBoundary || !this.pendingUserGesture) return false
    this.reset()
    return true
  }

  get hasPendingIntent() {
    return this.pendingUserGesture
  }

  private validPoint(clientX?: number, clientY?: number): TouchPoint | null {
    if (typeof clientX !== 'number' || !Number.isFinite(clientX)
      || typeof clientY !== 'number' || !Number.isFinite(clientY)) return null
    return { x: clientX, y: clientY }
  }
}
