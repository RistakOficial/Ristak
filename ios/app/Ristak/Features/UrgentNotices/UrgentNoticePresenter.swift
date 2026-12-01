import SwiftUI

/// Muestra el primer aviso pendiente de la sesión actual mientras la app está abierta.
struct UrgentNoticePresenter: ViewModifier {
    @Environment(SessionStore.self) private var session
    @Environment(\.scenePhase) private var scenePhase
    @State private var presented: Presentation?
    @State private var snoozeRequest: SnoozeRequest?
    @State private var revision = 0

    private struct Presentation {
        let generation: UInt64
        let notice: UrgentNotice
    }

    private struct SnoozeRequest: Equatable {
        let generation: UInt64
        let id: UUID
    }

    private var pollingGeneration: UInt64? {
        scenePhase == .active && session.phase == .active ? session.sessionGeneration : nil
    }

    private var currentNotice: UrgentNotice? {
        guard let presented, session.isCurrentActiveSession(presented.generation) else { return nil }
        return presented.notice
    }

    func body(content: Content) -> some View {
        content
            .task(id: pollingGeneration) { [generation = pollingGeneration] in
                guard let generation else { return }
                await poll(generation: generation)
            }
            .task(id: snoozeRequest) { [request = snoozeRequest] in
                guard let request else { return }
                await snooze(request)
            }
            .alert(
                currentNotice?.title ?? "Aviso urgente",
                isPresented: Binding(get: { currentNotice != nil }, set: { _ in }),
                presenting: currentNotice
            ) { notice in
                Button("Recordarme después", role: .cancel) {
                    guard currentNotice?.id == notice.id else { return }
                    revision &+= 1
                    presented = nil
                    snoozeRequest = SnoozeRequest(generation: session.sessionGeneration, id: notice.id)
                }
            } message: { notice in
                Text(verbatim: notice.mobileMessage)
            }
    }

    @MainActor
    private func poll(generation: UInt64) async {
        while !Task.isCancelled && session.isCurrentActiveSession(generation) {
            if snoozeRequest == nil {
                let requestRevision = revision
                do {
                    let notices: [UrgentNotice] = try await APIClient.shared.get(
                        "/urgent-notices", keyedUnder: "notices"
                    )
                    guard !Task.isCancelled, session.isCurrentActiveSession(generation) else { return }
                    if revision == requestRevision {
                        if let currentNotice {
                            if !notices.contains(where: { $0.id == currentNotice.id }) {
                                presented = nil
                            }
                        } else {
                            presented = notices.first.map { Presentation(generation: generation, notice: $0) }
                        }
                    }
                } catch {
                    // Conserva el aviso durante una pérdida temporal de conexión.
                }
            }

            do {
                try await Task.sleep(for: .seconds(60))
            } catch {
                return
            }
        }
    }

    @MainActor
    private func snooze(_ request: SnoozeRequest) async {
        defer {
            if snoozeRequest == request { snoozeRequest = nil }
        }
        guard !Task.isCancelled, session.isCurrentActiveSession(request.generation) else { return }
        do {
            try await APIClient.shared.post("/urgent-notices/\(request.id.uuidString.lowercased())/snooze")
        } catch {
            // La próxima consulta vuelve a mostrar el aviso si sigue pendiente.
        }
    }
}
