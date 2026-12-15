import Foundation

/// Seguir el final es una decisión del usuario. Las medidas intermedias del
/// layout (teclado, barra superior o burbujas aún sin medir) no la cambian.
struct ConversationViewport {
    private(set) var followsLatest = true
    private(set) var userIsScrolling = false

    mutating func beginUserScroll() {
        userIsScrolling = true
        followsLatest = false
    }

    mutating func endUserScroll(distanceFromBottom: CGFloat) {
        guard userIsScrolling else { return }
        userIsScrolling = false
        followsLatest = Self.isAtLatest(distanceFromBottom: distanceFromBottom)
    }

    mutating func jump(followLatest: Bool) {
        userIsScrolling = false
        followsLatest = followLatest
    }

    static func isAtLatest(distanceFromBottom: CGFloat) -> Bool {
        distanceFromBottom <= 8
    }
}

/// Una página anterior requiere un arrastre hacia el historial. La geometría
/// puede cambiar al abrir el teclado o reemplazar la copia guardada sin que el
/// usuario haya pedido desplazarse.
struct ConversationHistoryScrollIntent {
    private var towardHistory: Bool?

    mutating func beginDrag(towardHistory: Bool) {
        self.towardHistory = towardHistory
    }

    mutating func changeDirection(towardHistory: Bool) {
        // Tras consumir una página, invertir el gesto no autoriza una segunda.
        guard let current = self.towardHistory, current != towardHistory else { return }
        self.towardHistory = towardHistory
    }

    mutating func cancel() {
        towardHistory = nil
    }

    mutating func consume() -> Bool {
        guard towardHistory == true else { return false }
        cancel()
        return true
    }
}

/// Decide cómo tratar un `200 []` durante la primera apertura. La bandeja puede
/// saber que sí existe historial mientras la proyección de conversación todavía
/// está alcanzando el mensaje recién recibido. En ese caso vaciar un snapshot
/// bueno produce exactamente el síntoma de “salgo y vuelvo a entrar y aparece”.
enum ConversationPagePolicy {
    static func needsSourceVerification(pageIsEmpty: Bool, historyExpected: Bool) -> Bool {
        pageIsEmpty && historyExpected
    }

    static func replacesPreviousMessages(isInitialLoad: Bool, verifiedEmpty: Bool) -> Bool {
        isInitialLoad || verifiedEmpty
    }
}
