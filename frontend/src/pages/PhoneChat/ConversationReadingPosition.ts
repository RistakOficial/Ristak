import { Component, type ReactNode, type RefObject } from 'react'

type Props = {
  paneRef: RefObject<HTMLElement | null>
  followingLatestRef: RefObject<boolean>
  contactId: string | null
  groups: readonly unknown[]
  loadingHistory: boolean
  cacheStatus: 'refreshing' | 'saved' | null
  children: ReactNode
}

type Snapshot = { row: HTMLElement; top: number }[] | null

// El navegador tiene overflow-anchor desactivado en este panel. React permite
// medir antes de modificar el DOM y compensar en el mismo pintado, incluso si
// se siguió deslizando el chat durante la descarga o cambió el aviso de carga.
export class ConversationReadingPosition extends Component<Props, {}, Snapshot> {
  getSnapshotBeforeUpdate(previous: Props): Snapshot {
    const { paneRef, followingLatestRef, contactId, groups, loadingHistory, cacheStatus } = this.props
    const pane = paneRef.current
    if (!pane || !contactId || previous.contactId !== contactId || followingLatestRef.current) return null
    if (previous.groups === groups && previous.loadingHistory === loadingHistory &&
        previous.cacheStatus === cacheStatus) return null

    const bounds = pane.getBoundingClientRect()
    const rows = pane.querySelectorAll<HTMLElement>('[data-chat-search-id]')
    // El hilo puede tener cientos de mensajes. Mide solo la ventana visible.
    let first = 0
    let end = rows.length
    while (first < end) {
      const middle = Math.floor((first + end) / 2)
      if (rows[middle].getBoundingClientRect().bottom <= bounds.top) first = middle + 1
      else end = middle
    }
    const visible = []
    for (let i = first; i < rows.length; i++) {
      const top = rows[i].getBoundingClientRect().top
      if (top >= bounds.bottom) break
      visible.push({ row: rows[i], top: top - bounds.top })
    }
    return visible
  }

  componentDidUpdate(_previous: Props, _state: {}, snapshot?: Snapshot) {
    const pane = this.props.paneRef.current
    if (!pane || !snapshot) return
    const anchor = snapshot.find(({ row }) => pane.contains(row))
    if (!anchor) return
    const delta = anchor.row.getBoundingClientRect().top - pane.getBoundingClientRect().top - anchor.top
    if (Math.abs(delta) >= 0.5) pane.scrollTop += delta
  }

  render() {
    return this.props.children
  }
}
