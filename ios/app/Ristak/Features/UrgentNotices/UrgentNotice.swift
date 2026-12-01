import Foundation

struct UrgentNotice: Decodable, Sendable {
    let id: UUID
    let title: String
    let message: String
    let action: String
    let canResolve: Bool

    enum CodingKeys: String, CodingKey {
        case id, title, message, action
        case canResolve = "can_resolve"
    }

    var mobileMessage: String {
        guard action != "info" else { return message }
        let nextStep = canResolve
            ? "Abre Ristak en tu computadora para resolverlo."
            : "Si tu cuenta usa esta conexión, pídele a un administrador que la revise."
        return "\(message)\n\n\(nextStep)"
    }
}
