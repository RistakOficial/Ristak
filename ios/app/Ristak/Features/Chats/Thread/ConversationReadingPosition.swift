import SwiftUI
import UIKit

/// Una marca sólo para las filas materializadas. No participa en el tamaño
/// de la burbuja, el reconocimiento de gestos ni el árbol de accesibilidad.
struct ConversationRowMarker: UIViewRepresentable {
    let id: String
    let reading: ConversationReadingPosition

    final class Marker: UIView {
        var rowID = ""

        var scrollView: UIScrollView? {
            var ancestor = superview
            while let view = ancestor {
                if let scroll = view as? UIScrollView { return scroll }
                ancestor = view.superview
            }
            return nil
        }
    }

    func makeUIView(context: Context) -> Marker {
        let marker = Marker()
        marker.isUserInteractionEnabled = false
        marker.accessibilityElementsHidden = true
        reading.register(marker)
        return marker
    }

    func updateUIView(_ marker: Marker, context: Context) {
        marker.rowID = id
    }
}

/// LazyVStack estima la altura de lo que aún no ha medido. Al insertar una
/// página esas estimaciones y la barra de búsqueda pueden cambiar en el
/// mismo layout. Guardar la posición en la ventana cubre ambos movimientos.
@MainActor
final class ConversationReadingPosition: NSObject {
    private typealias Marker = ConversationRowMarker.Marker
    private let markers = NSHashTable<Marker>.weakObjects()
    private weak var scroll: UIScrollView?
    private var anchor: (id: String, y: CGFloat)?
    private var link: CADisplayLink?
    private var deadline: CFTimeInterval = 0
    private var recoverMissingRow: (() -> Void)?

    func register(_ marker: ConversationRowMarker.Marker) {
        markers.add(marker)
    }

    func capture(before items: [ConversationTimelineItem], position: Binding<ScrollPosition>) {
        // Varias respuestas pueden coincidir antes del siguiente layout.
        // La barra de búsqueda tarda en plegarse. La duración debe ser la
        // misma en una pantalla de 60 Hz y en una de 120 Hz.
        deadline = CACurrentMediaTime() + 0.35
        if let anchor, items.contains(where: { $0.id == anchor.id }) { return }
        cancel()
        let rows = markers.allObjects
        guard let scroll = rows.first(where: { $0.window != nil })?.scrollView,
              let window = scroll.window, !scroll.isDragging, !scroll.isDecelerating else { return }
        let visible = scroll.convert(scroll.bounds.inset(by: scroll.adjustedContentInset), to: window)
        let candidates = rows.compactMap { marker -> (String, CGRect)? in
            guard marker.window === window, !marker.isHidden, marker.scrollView === scroll else { return nil }
            let frame = marker.convert(marker.bounds, to: window)
            guard frame.intersects(visible) else { return nil }
            return (marker.rowID, frame)
        }.sorted { abs($0.1.midY - visible.midY) < abs($1.1.midY - visible.midY) }
        guard let (id, rect) = candidates.first(where: { candidate in
            items.contains { $0.id == candidate.0 }
        }) else { return }
        self.scroll = scroll
        anchor = (id, rect.minY)
        // Si el cálculo de alturas sacó la fila del área materializada,
        // volver a pedirla una sola vez en su fracción original del visor.
        let range = visible.height - rect.height
        let fraction = abs(range) < 1 ? 0.5 : min(1, max(0, (rect.minY - visible.minY) / range))
        recoverMissingRow = {
            position.wrappedValue.scrollTo(id: id, anchor: UnitPoint(x: 0.5, y: fraction))
        }
        // Ventana acotada al layout del cambio. No queda ningún observador
        // activo durante la lectura, ni se reintenta después de un gesto.
        let displayLink = CADisplayLink(target: self, selector: #selector(reconcile(_:)))
        link = displayLink
        displayLink.add(to: .main, forMode: .common)
    }

    @objc private func reconcile(_ sender: CADisplayLink) {
        guard sender === link else { return }
        guard let anchor, let scroll, let window = scroll.window,
              !scroll.isTracking, !scroll.isDragging, !scroll.isDecelerating else {
            cancel()
            return
        }
        defer { if sender.targetTimestamp >= deadline { cancel() } }
        guard let row = markers.allObjects.first(where: {
            $0.rowID == anchor.id && $0.window === window && !$0.isHidden && $0.scrollView === scroll
        }) else {
            recoverMissingRow?()
            recoverMissingRow = nil
            return
        }
        let delta = row.convert(row.bounds, to: window).minY - anchor.y
        guard abs(delta) > 0.5 else { return }
        let lower = -scroll.adjustedContentInset.top
        let upper = scroll.contentSize.height + scroll.adjustedContentInset.bottom - scroll.bounds.height
        let y = max(lower, min(upper, scroll.contentOffset.y + delta))
        scroll.setContentOffset(CGPoint(x: scroll.contentOffset.x, y: y), animated: false)
    }

    func cancel() {
        link?.invalidate()
        link = nil
        scroll = nil
        anchor = nil
        recoverMissingRow = nil
    }
}
