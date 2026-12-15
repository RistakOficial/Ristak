import CoreLocation
import Foundation
import Observation
import SwiftUI
import UIKit

/// ViewModel del hilo de conversación + composer (docs research/04 y 05).
///
/// Reglas duras que implementa:
/// - Ids ESTABLES de `ChatJourneyParser` y merges identity-preserving: un poll
///   sin cambios es no-op de render (memoria del proyecto: jamás reemplazar el
///   array si es igual, jamás ids por índice).
/// - Paginación hacia atrás con el cursor compuesto del servidor y merge por id.
/// - SSE como ruta normal; polling de reconciliación a 25 s únicamente mientras
///   el stream está desconectado.
/// - Envíos optimistas con `externalId` idempotente y reconciliación con la
///   copia del servidor (ventana ±4 min, paridad RN).
@MainActor
@Observable
final class ConversationViewModel {
    // MARK: Dependencias

    let contactID: String
    /// Puente directo hacia la bandeja: el hilo puede estar cubriendola en
    /// iPhone, pero sus filas deben seguir reaccionando en tiempo real.
    private let onInboxActivity: (ChatInboxActivity) -> Void
    private let journeyService = JourneyService()
    private let chatsService = ChatsService()
    private let contactsService = ContactsService()
    private let scheduledService = ScheduledMessagesService()
    private let messagingService = MessagingService()
    private let agentService = AgentStateService()
    private let templatesService = TemplatesService()
    private let tagsService = TagsService()
    private let locationSender = LocationSender()
    private let chatEventsClient = ChatEventsClient()
    private let clock = PollingClock()

    /// Store de config (formatters con TZ del negocio, sugerencias IA).
    private(set) var appConfig: AppConfigStore?

    // MARK: Estado del contacto / header

    private(set) var seedContact: ChatContact?
    private(set) var contactDetail: ContactDetail?
    private(set) var appointmentConfirmationAction: AppointmentConfirmationAction?

    var activeAppointmentConfirmation: ActiveAppointmentConfirmation? {
        contactDetail?.activeAppointmentConfirmation
    }

    var displayName: String {
        let candidates = [contactDetail?.name, seedContact?.name, contactPhone]
        for candidate in candidates {
            if let candidate, !candidate.trimmingCharacters(in: .whitespaces).isEmpty {
                return candidate
            }
        }
        return "Contacto"
    }

    var contactPhone: String? {
        if let selected = seedContact?.matchedPhone,
           !selected.isEmpty {
            if let contactDetail {
                if ChatNavigationDestinationResolver.validationStatus(
                    phone: selected,
                    contact: contactDetail
                ) == .valid {
                    return selected
                }
            } else if seedContact?.destinationPhoneRequiresValidation == true {
                return nil
            } else {
                return selected
            }
        }
        let phone = contactDetail?.phone ?? seedContact?.phone ?? ""
        return phone.isEmpty ? nil : phone
    }

    /// Correo del contacto (para el proxy de cobro presentado desde el header).
    var contactEmail: String? {
        let email = contactDetail?.email ?? seedContact?.email ?? ""
        return email.isEmpty ? nil : email
    }

    var avatarURL: URL? {
        let raw = contactDetail?.profilePhotoUrl ?? seedContact?.profilePhotoUrl ?? ""
        return raw.isEmpty ? nil : URL(string: raw)
    }

    /// Canal para el badge del avatar del header.
    var headerChannel: RistakChatChannel? {
        if let seed = seedContact {
            if let channel = RistakChatChannel(raw: seed.lastMessageChannel) { return channel }
            if let channel = RistakChatChannel(raw: seed.lastMessageTransport) { return channel }
        }
        if let last = serverMessages.last(where: { $0.direction != .system }) {
            return RistakChatChannel(raw: last.transport ?? last.channel)
        }
        return nil
    }

    /// Detalle bajo el nombre del header: teléfono o canal.
    var headerDetail: String {
        if let contactPhone { return contactPhone }
        switch headerChannel {
        case .instagram: return "Instagram"
        case .messenger, .facebook: return "Messenger"
        case .gmail: return "Correo"
        default: return ""
        }
    }

    // MARK: Estado del hilo

    private(set) var serverMessages: [ChatMessage] = []
    /// Filas que quedan visibles antes del borde recién validado. La página
    /// de historial tiene prioridad sobre ellas, incluso si viene vacía.
    @ObservationIgnored private var provisionalHistoryIDs: Set<String> = []
    private(set) var optimisticMessages: [ChatMessage] = []
    /// Filas del servidor ya absorbidas por un globo optimista estable. Se
    /// excluyen del combinado para no pintar dos veces el mismo envío.
    private var reconciledServerMessageIDs: Set<String> = []
    private(set) var scheduledItems: [ScheduledChatMessage] = []
    private(set) var activityMarkers: [ConversationActivityMarker] = []
    private(set) var commentContexts: [String: CommentPostContext] = [:]

    private(set) var timeline: [ConversationTimelineItem] = []
    @ObservationIgnored var willChangeTimeline: (([ConversationTimelineItem]) -> Void)?
    @ObservationIgnored private var timelineScrolling = false
    @ObservationIgnored private var timelineNeedsUpdate = false
    private(set) var dayIndex = ConversationDayIndex()
    private(set) var combinedMessages: [ChatMessage] = []

    private(set) var hasLoadedOnce = false
    private(set) var loadErrorMessage: String?
    private(set) var accessDenied = false
    private(set) var blocksCachedHistory = false
    private(set) var isShowingCachedData = false
    /// Invalida lecturas y escrituras del ciclo anterior al dejar el hilo.
    @ObservationIgnored private var visibilityGeneration: UInt64 = 0
    @ObservationIgnored private var threadNamespace: RistakSnapshotCache.NamespaceToken?
    @ObservationIgnored private var initialLoadTask: Task<Void, Never>?
    @ObservationIgnored private var silentRefreshTask: Task<Void, Never>?
    @ObservationIgnored private var catalogTask: Task<Void, Never>?
    @ObservationIgnored private var threadMetadataTask: Task<Void, Never>?
    private var needsScheduledRefresh = false
    private var lastScheduledFetch: Date?

    /// Backpressure compartido por SSE, push, fallback y envíos. Una ráfaga puede
    /// confirmar una vez después del request en vuelo, pero nunca crear un loop
    /// ilimitado de recargas completas si el backend está lento.
    private var refreshBurstGate = ChatRefreshBurstGate()
    /// Un nudge que aterriza durante el follow-up se reconcilia tras un cooldown
    /// corto. Una sola tarea cubre toda la ráfaga y se cancela al cerrar el hilo.
    private var trailingRefreshTask: Task<Void, Never>?
    private var trailingRefreshTaskID: UUID?

    private(set) var hasOlderMessages = false
    private(set) var isLoadingOlder = false
    private var historyCursor: JourneyService.ConversationCursor?
    @ObservationIgnored private var olderPageTask: Task<Void, Never>?

    /// Tick para countdowns de programados (se refresca cada 30 s si hay).
    private(set) var scheduledTickNow = Date()
    private var scheduledTickTask: Task<Void, Never>?

    /// Sólo un envío propio solicita un salto. La pantalla decide si sigue
    /// el final al recibir mensajes, sin órdenes de scroll desde la red.
    private(set) var localSendSignal = 0

    var searchQuery: String = "" {
        didSet { if searchQuery != oldValue { rebuildTimeline() } }
    }

    // MARK: Estado del composer

    var draftText: String = ""
    var replyTarget: ChatMessage?
    private(set) var attachments: [ComposerAttachmentDraft] = []
    private(set) var attachmentPreparationCount = 0
    var isPreparingAttachments: Bool { attachmentPreparationCount > 0 }
    @ObservationIgnored private var attachmentPreparationTasks: [UUID: Task<Void, Never>] = [:]
    let voiceRecorder = VoiceRecorderController()
    private(set) var isSending = false

    private(set) var whatsAppStatus: WhatsAppAPIStatus?
    private(set) var highLevelConnected = false
    private(set) var metaMessengerConnected = false
    private(set) var metaInstagramConnected = false
    private(set) var highLevelPhoneNumbers: [HighLevelPhoneNumber] = []
    private(set) var selectedChannel: ComposerChannel = .whatsapp(phoneNumberId: "")
    private var channelResolved = false
    private(set) var isSavingChannelSelection = false

    private(set) var agentStates: [ConversationAgentState] = []
    private(set) var agentActionInFlight = false
    private(set) var clearingAgentSignal = false
    /// Última vez que el poll/SSE refrescó el estado del agente (throttle 10 s).
    private var lastAgentStatesFetch: Date?
    /// Controla la presentación del sheet de controles del agente (header robot).
    var agentControlsPresented = false
    /// Envío detenido esperando la decisión de agente (doc 05 §6.3).
    var agentConfirmationPending = false


    // Sheets / alertas
    var alert: ConversationAlert?
    var templatesSheetReason: String?
    var isTemplatesSheetPresented = false
    var scheduleSheet: ScheduleSheetState?
    var infoMessage: ChatMessage?
    var isChannelSheetPresented = false
    var isComposerChannelSheetPresented = false
    var isTagSheetPresented = false
    var isAttachmentSheetPresented = false

    /// Payloads de mensajes fallidos para «Reintentar» (repone al composer).
    private var failedPayloads: [String: FailedSendPayload] = [:]

    /// `externalId`s cuyo POST sigue en vuelo (aún sin respuesta ni fallo). La
    /// reconciliación JAMÁS elimina una burbuja en vuelo: evita que un eco
    /// "ok" previo borre el globo que aún se está enviando (y con él su estado
    /// de reintento/fallo).
    private var inFlightExternalIds: Set<String> = []
    /// Fallos que sí fueron contestados por el proveedor dentro de un HTTP 2xx.
    /// A diferencia de una caída de red, éstos tienen espejo durable y pueden
    /// reconciliarse sin duplicar el globo que conserva «Reintentar».
    private var providerAcknowledgedFailureExternalIds: Set<String> = []
    /// Id de la fila durable que devuelve el backend. HighLevel puede contestar
    /// sin `messageId`; este vínculo exacto evita recurrir a heurísticas de texto.
    private var authoritativeServerMessageIDsByExternalID: [String: String] = [:]

    private var lastActivityFetch: Date?
    private var realtimeTask: Task<Void, Never>?
    /// Cadena serial de operaciones start/stop del engine SSE.
    private var realtimeControl: Task<Void, Never>?
    /// Un evento que entra antes del primer `/conversation` no se descarta: se
    /// reconcilia una vez apenas la carga inicial queda lista.
    private var realtimeBootstrapGate = ConversationRealtimeBootstrapGate()
    private var realtimePollingPolicy = ConversationRealtimePollingPolicy()
    private var pollingStarted = false
    private var fallbackPollingScheduled = false
    private var isScenePaused = false

    struct FailedSendPayload {
        var text: String
        var attachment: ComposerAttachmentDraft?
    }

    // MARK: Init

    init(
        contactID: String,
        seedContact: ChatContact?,
        onInboxActivity: @escaping (ChatInboxActivity) -> Void
    ) {
        self.contactID = contactID
        self.seedContact = seedContact
        self.onInboxActivity = onInboxActivity
        // Para el estado del agente: el robot del header se pinta en el
        // PRIMER frame desde caché, sin esperar el fetch en frío (~10 s).
        hydrateAgentStatesFromCache()
        // El catálogo guardado por Ajustes permite rutear desde el primer toque,
        // aunque el GET local de status siga en vuelo o falle transitoriamente.
        whatsAppStatus = RistakSnapshotCache.shared.value(
            WhatsAppAPIStatus.self,
            for: SettingsCacheKey.whatsappStatus
        )
    }

    func bind(appConfig: AppConfigStore) {
        guard self.appConfig !== appConfig else { return }
        self.appConfig = appConfig
        rebuildTimeline()
    }

    private var formatters: BusinessFormatters {
        appConfig?.formatters ?? BusinessFormatters(
            timeZone: TimeZone(identifier: AppConfigStore.defaultTimeZoneIdentifier) ?? .current
        )
    }

    // MARK: - Carga inicial / refresh

    func loadInitial() async {
        let generation = visibilityGeneration
        guard isCurrentThread(generation), !accessDenied else { return }
        guard !hasLoadedOnce else {
            loadCatalogIfNeeded(generation: generation)
            refreshThreadMetadata()
            return
        }

        if initialLoadTask == nil {
            restoreThreadCache(ifCurrent: threadNamespace)
            initialLoadTask = Task { [weak self] in
                await self?.performInitialLoad(generation: generation)
            }
        }
        guard let task = initialLoadTask else { return }
        loadCatalogIfNeeded(generation: generation)
        await withTaskCancellationHandler {
            await task.value
        } onCancel: {
            task.cancel()
        }
    }

    private func performInitialLoad(generation: UInt64) async {
        guard isCurrentThread(generation), !Task.isCancelled else {
            if visibilityGeneration == generation { initialLoadTask = nil }
            return
        }
        realtimeBootstrapGate.beginInitialAttempt()
        let span = RistakObservability.begin(.conversationInitialLoad)
        var outcome: RistakPerformanceOutcome = .failed
        var allowsSilentRecovery = false
        defer {
            span.finish(outcome: outcome, itemCount: combinedMessages.count)
            if visibilityGeneration == generation { initialLoadTask = nil }
        }

        do {
            try await loadConversation(reset: true, generation: generation)
            hasLoadedOnce = true
            allowsSilentRecovery = true
            outcome = .success
            markRead()
        } catch is CancellationError {
            outcome = .cancelled
            return
        } catch {
            guard isCurrentThread(generation), !Task.isCancelled else {
                outcome = .cancelled
                return
            }
            allowsSilentRecovery = applyLoadError(error)
            if let apiError = error as? RistakAPIError,
               apiError.deniesThreadAccess || apiError.kind == .network
                || apiError.kind == .starting || apiError.kind == .notConfigured {
                outcome = .unavailable
            }
        }

        let shouldRefresh = realtimeBootstrapGate.finishInitialAttempt(
            allowsSilentRecovery: allowsSilentRecovery
        )
        realtimePollingPolicy.needsInitialRecovery = allowsSilentRecovery && !hasLoadedOnce
        reconcileFallbackPolling()
        refreshThreadMetadata()
        if shouldRefresh || (!hasLoadedOnce && allowsSilentRecovery && realtimePollingPolicy.isConnected) {
            requestSilentRefresh()
        }
    }

    func retryInitialLoad() {
        if realtimeBootstrapGate.initialAttemptFinished {
            requestSilentRefresh()
        } else {
            Task { [weak self] in await self?.loadInitial() }
        }
    }

    /// Comparte el mismo GET con SSE, push y poll. El pull-to-refresh puede
    /// esperar la ráfaga, pero el lector de SSE sigue procesando nuevos frames.
    func refreshSilently() async {
        requestSilentRefresh()
        await silentRefreshTask?.value
    }

    private func requestSilentRefresh() {
        let generation = visibilityGeneration
        guard isCurrentThread(generation), !isScenePaused, !accessDenied else { return }
        guard realtimeBootstrapGate.receiveVisibleThreadEvent() else { return }
        guard refreshBurstGate.beginOrQueue() else { return }
        startSilentRefresh(generation: generation)
    }

    private func startSilentRefresh(generation: UInt64) {
        silentRefreshTask = Task { [weak self] in
            guard let self else { return }
            await self.performSilentRefreshBurst(generation: generation)
            if self.visibilityGeneration == generation { self.silentRefreshTask = nil }
        }
    }

    private func performSilentRefreshBurst(generation: UInt64) async {
        await performSilentRefreshOnce(generation: generation)
        guard isCurrentThread(generation), !Task.isCancelled else { return }
        if !accessDenied, !isScenePaused, refreshBurstGate.consumeFollowUp() {
            await performSilentRefreshOnce(generation: generation)
        }
        guard isCurrentThread(generation), !Task.isCancelled else { return }

        let needsTrailing = refreshBurstGate.finishBurst()
        if needsTrailing, !accessDenied, !isScenePaused {
            scheduleTrailingRefresh()
        } else if needsTrailing {
            refreshBurstGate.cancelCooldown()
        }
        refreshThreadMetadata()
    }

    private func scheduleTrailingRefresh() {
        guard trailingRefreshTask == nil, refreshBurstGate.isCoolingDown else { return }
        let taskID = UUID()
        trailingRefreshTaskID = taskID
        trailingRefreshTask = Task { [weak self] in
            do {
                try await Task.sleep(
                    nanoseconds: ChatRefreshBurstGate.trailingCooldownNanoseconds
                )
            } catch {
                guard let self, self.trailingRefreshTaskID == taskID else { return }
                self.trailingRefreshTask = nil
                self.trailingRefreshTaskID = nil
                self.refreshBurstGate.cancelCooldown()
                return
            }

            guard let self, self.trailingRefreshTaskID == taskID else { return }
            self.trailingRefreshTask = nil
            self.trailingRefreshTaskID = nil
            guard !Task.isCancelled,
                  self.isCurrentThread(self.visibilityGeneration),
                  !self.isScenePaused, !self.accessDenied,
                  self.refreshBurstGate.beginTrailingRefresh() else {
                self.refreshBurstGate.cancelCooldown()
                return
            }
            self.startSilentRefresh(generation: self.visibilityGeneration)
        }
    }

    private func cancelTrailingRefresh() {
        trailingRefreshTask?.cancel()
        trailingRefreshTask = nil
        trailingRefreshTaskID = nil
        refreshBurstGate.cancelCooldown()
    }

    private func performSilentRefreshOnce(generation: UInt64) async {
        guard isCurrentThread(generation), !Task.isCancelled else { return }
        let isBootstrapRecovery = !hasLoadedOnce
        do {
            try await loadConversation(reset: isBootstrapRecovery, generation: generation)
            if isBootstrapRecovery {
                hasLoadedOnce = true
                realtimePollingPolicy.needsInitialRecovery = false
                reconcileFallbackPolling()
                markRead()
            }
        } catch is CancellationError {
            return
        } catch {
            guard isCurrentThread(generation), !Task.isCancelled else { return }
            let allowsRecovery = applyLoadError(error)
            realtimePollingPolicy.needsInitialRecovery = allowsRecovery && isBootstrapRecovery
            reconcileFallbackPolling()
        }
    }

    /// Un POST aceptado conserva su burbuja local mientras el hilo confirma.
    private func scheduleServerReconciliation() {
        requestSilentRefresh()
    }

    private func applyLoadError(_ error: Error) -> Bool {
        let apiError = error as? RistakAPIError
        if apiError?.deniesThreadAccess == true {
            accessDenied = true
            return false
        }
        let recoverable = apiError?.allowsThreadRecovery ?? true
        if !recoverable {
            hasLoadedOnce = false
            blocksCachedHistory = true
        }
        if !hasLoadedOnce {
            loadErrorMessage = apiError?.message ?? "No se pudo cargar la conversación."
        }
        return recoverable
    }

    /// El GET de mensajes es la ruta crítica, incluso cuando confirma un hilo
    /// vacío. Programados, actividad, catálogos y detalles tienen su propia carga.
    private func loadConversation(reset: Bool, generation: UInt64) async throws {
        let recent = try await fetchRecentConversationWithEmptyRecovery(generation: generation)
        guard isCurrentThread(generation), !Task.isCancelled else { throw CancellationError() }
        applyRecentPage(recent, reset: reset)
    }

    func applyRecentPage(_ recent: RecentConversationResult, reset: Bool) {
        var freshContexts = ConversationTimelineBuilder.buildCommentContexts(from: recent.events)
        let replacesPrevious = ConversationPagePolicy.replacesPreviousMessages(
            isInitialLoad: reset, verifiedEmpty: recent.verifiedEmpty
        )
        let merged: [ChatMessage]
        if replacesPrevious {
            provisionalHistoryIDs.removeAll()
            historyCursor = JourneyService.nextHistoryCursor(in: recent.events)
            hasOlderMessages = historyCursor != nil
            // Si entraron mensajes desde la última apertura, el límite de la
            // página pudo avanzar mientras el usuario ya leía la copia local.
            // Conserva sólo el tramo anterior a un borde compartido. Dentro
            // de la página manda la red, también si faltan filas eliminadas.
            if isShowingCachedData, hasOlderMessages, let first = recent.messages.first,
               let boundary = serverMessages.firstIndex(where: { $0.id == first.id }), boundary > 0 {
                let prefix = serverMessages[..<boundary]
                provisionalHistoryIDs = Set(prefix.map(\.id)).subtracting(recent.messages.map(\.id))
                merged = ChatJourneyParser.mergeById(Array(prefix) + recent.messages)
            } else {
                merged = recent.messages
            }
        } else {
            if !provisionalHistoryIDs.isEmpty {
                provisionalHistoryIDs.subtract(recent.messages.map(\.id))
            }
            merged = ChatJourneyParser.mergeById(serverMessages + recent.messages)
            freshContexts.merge(commentContexts) { fresh, _ in fresh }
        }
        let emptySnapshotNeedsWrite = recent.verifiedEmpty && serverMessages.isEmpty
        applyServerMessages(merged, contexts: freshContexts, cacheWritePermit: recent.writePermit)
        if emptySnapshotNeedsWrite, let permit = recent.writePermit {
            // Persiste el vacío autoritativo aunque la pantalla ya estuviera vacía.
            ChatThreadSnapshotCache.save([], contactID: contactID, using: permit)
        }
        blocksCachedHistory = false
        loadErrorMessage = nil
        isShowingCachedData = false
    }

    struct RecentConversationResult {
        let events: [JourneyEvent]
        let messages: [ChatMessage]
        let writePermit: ChatThreadSnapshotCache.WritePermit?
        let verifiedEmpty: Bool
    }

    /// Solo un vacío que contradice mensajes conocidos requiere contrastar la
    /// proyección con la página de mensajes de origen. Ambas lecturas son acotadas.
    private func fetchRecentConversationWithEmptyRecovery(generation: UInt64) async throws -> RecentConversationResult {
        let permit = ChatThreadSnapshotCache.beginWrite(contactID: contactID, ifCurrent: threadNamespace)
        let payload = try await ChatRecentConversationLoader.shared.load(contactID: contactID)
        guard isCurrentThread(generation), !Task.isCancelled else { throw CancellationError() }
        let messages = ChatJourneyParser.buildMessages(
            contactId: contactID, events: payload.events, appBaseURL: payload.appBaseURL
        )
        let seedHasMessages = (seedContact?.messageCount ?? 0) > 0
            || seedContact?.lastMessageDate != nil || seedContact?.lastMessageText.isEmpty == false
        let historyExpected = !serverMessages.isEmpty || (!hasLoadedOnce && seedHasMessages)
        guard ConversationPagePolicy.needsSourceVerification(
            pageIsEmpty: messages.isEmpty, historyExpected: historyExpected
        ) else {
            return RecentConversationResult(events: payload.events, messages: messages,
                                           writePermit: permit, verifiedEmpty: false)
        }

        let events = try await journeyService.fetchConversationEvents(
            contactId: contactID, verifyAgainstStoredMessages: true
        )
        guard isCurrentThread(generation), !Task.isCancelled else { throw CancellationError() }
        let stored = ChatJourneyParser.buildMessages(
            contactId: contactID, events: events, appBaseURL: payload.appBaseURL
        )
        return RecentConversationResult(events: events, messages: stored,
                                       writePermit: permit, verifiedEmpty: stored.isEmpty)
    }

    private func fetchScheduledSafely() async -> [ScheduledChatMessage]? {
        try? await scheduledService.fetchScheduledMessages(contactId: contactID)
    }

    /// Fetch + build de markers SIN efectos secundarios (para lanzarlo en
    /// paralelo con la petición de eventos). Devuelve nil si no toca refrescar
    /// (deja intactos los markers cacheados) o si la red falla —en ese caso
    /// `lastActivityFetch` no se toca y se reintenta en el siguiente fallback—.
    private func fetchMarkersIfNeeded(_ needed: Bool) async -> [ConversationActivityMarker]? {
        guard needed else { return nil }
        guard let events = try? await journeyService.fetchChatActivity(contactId: contactID) else { return nil }
        return ConversationTimelineBuilder.buildMarkers(from: events, formatters: formatters)
    }

    /// El snapshot ya vive en memoria bajo la cuenta activa. Pinta los mensajes
    /// guardados en la primera apertura y revalida en paralelo con la red.
    func restoreThreadCache(ifCurrent namespace: RistakSnapshotCache.NamespaceToken?) {
        guard let namespace, RistakSnapshotCache.shared.isCurrent(namespace),
              !blocksCachedHistory, serverMessages.isEmpty else { return }
        let cached = ChatThreadSnapshotCache.load(contactID: contactID)
        guard !cached.isEmpty else { return }
        serverMessages = cached
        activityMarkers = ChatThreadSnapshotCache.loadMarkers(contactID: contactID)
        isShowingCachedData = true
        rebuildCombined()
    }

    private func isCurrentThread(_ generation: UInt64) -> Bool {
        pollingStarted && generation == visibilityGeneration
            && threadNamespace == RistakSnapshotCache.shared.namespaceToken()
    }

    /// Guarda los markers de actividad para que el próximo arranque del hilo los
    /// pinte al instante (sin esperar el journey completo).
    private func persistThreadMarkers() {
        ChatThreadSnapshotCache.saveMarkers(activityMarkers, contactID: contactID)
    }

    /// Hidrata el estado del agente desde la caché instantánea para pintar el
    /// robot del header (controles/activo/señal) AL INSTANTE, sin esperar los
    /// ~10 s del fetch en frío. Idempotente y no destructivo: solo hidrata si aún
    /// no hay estados en memoria (una recarga no pisa un fetch reciente).
    private func hydrateAgentStatesFromCache() {
        guard agentStates.isEmpty else { return }
        let cached = ChatThreadSnapshotCache.load(agentStatesContactID: contactID)
        guard !cached.isEmpty else { return }
        agentStates = cached
    }

    /// Persiste el estado RAW del agente (sin filtrar phantoms) para que el
    /// próximo arranque del hilo pinte el robot al instante. `assignedAgentStates`
    /// decide qué se MUESTRA; guardar el RAW conserva el historial sin cambiar lo
    /// visible.
    private func persistAgentStatesCache() {
        ChatThreadSnapshotCache.save(agentStates, contactID: contactID)
    }

    /// Aplica mensajes del servidor con identidad preservada + reconciliación
    /// de optimistas (ventana ±4 min, RN `NATIVE_OPTIMISTIC_RECONCILE_WINDOW_MS`).
    private func applyServerMessages(
        _ messages: [ChatMessage],
        contexts: [String: CommentPostContext],
        cacheWritePermit: ChatThreadSnapshotCache.WritePermit?
    ) {
        let messagesChanged = messages != serverMessages
        let contextsChanged = contexts != commentContexts

        // Poll idéntico y sin optimistas que reconciliar: no hay nada que hacer.
        // Evita el merge+sort del hilo (reconcileOptimisticMessages/rebuildCombined)
        // en el hilo principal cada 4 s cuando el servidor devuelve lo mismo. NO se
        // puede saltar si hay optimistas: un eco maduro necesita esa pasada para
        // borrar el globo optimista.
        guard messagesChanged || contextsChanged || !optimisticMessages.isEmpty else { return }

        if messagesChanged {
            serverMessages = messages
            refreshSelectedHighLevelWhatsAppRouteIfNeeded()
            // Una página antigua no puede adelantar la versión del respaldo
            // y descartar la respuesta reciente que aún está en vuelo.
            if let cacheWritePermit {
                let confirmed = provisionalHistoryIDs.isEmpty ? messages : messages.filter {
                    !provisionalHistoryIDs.contains($0.id)
                }
                ChatThreadSnapshotCache.save(confirmed, contactID: contactID, using: cacheWritePermit)
            }
        }
        if contextsChanged {
            commentContexts = contexts
        }
        reconcileOptimisticMessages()
        rebuildCombined()
    }

    private func applyScheduled(_ items: [ScheduledChatMessage]?) {
        guard let items else { return }
        if items != scheduledItems {
            scheduledItems = items
            rebuildCombined()
        }
        updateScheduledTicker()
    }

    private func reconcileOptimisticMessages() {
        guard !optimisticMessages.isEmpty else {
            reconciledServerMessageIDs.removeAll()
            return
        }
        let window: TimeInterval = 4 * 60
        let outboundServer = serverMessages.filter { $0.direction == .outbound }
        var availableServerIndexes = Set(outboundServer.indices)
        var matchedServerByOptimisticIndex: [Int: Int] = [:]
        let candidateIndexes = optimisticMessages.indices.filter { index in
            let message = optimisticMessages[index]
            return ConversationOptimisticReconciliationPolicy.canMatch(
                optimistic: message,
                isInFlight: inFlightExternalIds.contains(message.id),
                providerAcknowledgedFailure: providerAcknowledgedFailureExternalIds.contains(message.id),
                authoritativeServerMessageID: authoritativeServerMessageIDsByExternalID[message.id]
            )
        }

        // Primera pasada: identidad definitiva. Se hace antes del fallback para
        // que un mensaje de texto parecido nunca consuma el eco que pertenece a
        // otro optimista con providerMessageId conocido.
        for optimisticIndex in candidateIndexes {
            let optimistic = optimisticMessages[optimisticIndex]
            let provider = optimistic.providerMessageId
            let localServerID = authoritativeServerMessageIDsByExternalID[optimistic.id]
            guard provider?.isEmpty == false || localServerID?.isEmpty == false else { continue }
            guard let match = availableServerIndexes.first(where: { index in
                ConversationOptimisticReconciliationPolicy.identitiesMatch(
                    optimisticProviderMessageID: provider,
                    authoritativeServerMessageID: localServerID,
                    server: outboundServer[index]
                )
            }) else { continue }
            availableServerIndexes.remove(match)
            matchedServerByOptimisticIndex[optimisticIndex] = match
        }

        // Segunda pasada: fallback estricto para los que aun no tienen match.
        // Cada eco puede satisfacer exactamente una burbuja local.
        for optimisticIndex in candidateIndexes where matchedServerByOptimisticIndex[optimisticIndex] == nil {
            let optimistic = optimisticMessages[optimisticIndex]
            // Un fallo reconocido sólo se une por ID remoto exacto. Hacerle
            // fallback por texto podría tragarse otro envío legítimo igual.
            guard !optimistic.failed else { continue }
            guard let optimisticDate = optimistic.parsedDate else { continue }
            let orderedIndexes = availableServerIndexes.sorted { lhs, rhs in
                let left = outboundServer[lhs].parsedDate ?? .distantFuture
                let right = outboundServer[rhs].parsedDate ?? .distantFuture
                return abs(left.timeIntervalSince(optimisticDate))
                    < abs(right.timeIntervalSince(optimisticDate))
            }
            guard let match = orderedIndexes.first(where: { index in
                let server = outboundServer[index]
                guard let serverDate = server.parsedDate else { return false }
                guard abs(serverDate.timeIntervalSince(optimisticDate)) <= window else { return false }
                guard serverDate.timeIntervalSince(optimisticDate) >= -5 else { return false }
                let sameText = !optimistic.text.isEmpty
                    && optimistic.text.trimmingCharacters(in: .whitespacesAndNewlines)
                        == server.text.trimmingCharacters(in: .whitespacesAndNewlines)
                let bothAttachments = optimistic.attachment?.type == server.attachment?.type
                    && optimistic.attachment != nil
                let bothLocations = optimistic.location != nil && server.location != nil
                return sameText || bothAttachments || bothLocations
            }) else { continue }
            availableServerIndexes.remove(match)
            matchedServerByOptimisticIndex[optimisticIndex] = match
        }

        var consumedServerIDs: Set<String> = []
        for (optimisticIndex, serverIndex) in matchedServerByOptimisticIndex {
            let optimistic = optimisticMessages[optimisticIndex]
            let server = outboundServer[serverIndex]
            consumedServerIDs.insert(server.id)

            // La fila remota trae status/ACK/URL autoritativos, pero la identidad,
            // fecha y data URL local permanecen. SwiftUI conserva la misma fila y
            // la foto no desaparece para volver a descargarse.
            var stable = server
            stable.id = optimistic.id
            stable.date = optimistic.date
            stable.text = server.text.isEmpty ? optimistic.text : server.text
            let disposition = ChatSendDeliveryDisposition.resolve(
                status: server.status,
                hasError: server.errorReason?.isEmpty == false
            )
            stable.pending = disposition == .pending
            stable.failed = disposition == .failed
            if stable.providerMessageId?.isEmpty != false {
                stable.providerMessageId = optimistic.providerMessageId
            }
            stable.attachment = Self.reconciledAttachment(
                server: server.attachment,
                optimistic: optimistic.attachment,
                status: server.status
            )
            optimisticMessages[optimisticIndex] = stable

            if disposition.shouldRetainRetryPayload {
                if disposition == .failed {
                    providerAcknowledgedFailureExternalIds.insert(optimistic.id)
                }
            } else {
                failedPayloads.removeValue(forKey: optimistic.id)
                providerAcknowledgedFailureExternalIds.remove(optimistic.id)
                authoritativeServerMessageIDsByExternalID.removeValue(forKey: optimistic.id)
            }
        }

        reconciledServerMessageIDs = consumedServerIDs
    }

    /// Conserva el preview binario únicamente mientras el servidor todavía no
    /// devuelve una URL HTTP(S) remota. Un `data:` base64 no es remoto: ocupa
    /// más memoria que el binario y no debe provocar que se conserve esa copia
    /// inflada en vez del preview local.
    nonisolated static func reconciledAttachment(
        server: ChatAttachment?,
        optimistic: ChatAttachment?,
        status: String? = nil
    ) -> ChatAttachment? {
        if ["removed", "deleted"].contains(status?.lowercased() ?? "") { return nil }
        guard var merged = server else { return optimistic }
        guard let optimistic else { return merged }

        let hasRemoteSource: Bool = {
            guard let raw = merged.url?.trimmingCharacters(in: .whitespacesAndNewlines),
                  let url = URL(string: raw),
                  let scheme = url.scheme?.lowercased(),
                  url.host?.isEmpty == false else { return false }
            return scheme == "http" || scheme == "https"
        }()
        merged.localPreviewData = hasRemoteSource ? nil : optimistic.localPreviewData
        if hasRemoteSource,
           ChatThreadSnapshotCache.persistableDataURL(merged.dataUrl) == nil {
            // Ya existe CDN: no retener además el fallback base64.
            merged.dataUrl = nil
        } else if optimistic.localPreviewData != nil {
            if ChatThreadSnapshotCache.persistableMediaURL(merged.url) == nil {
                merged.url = nil
            }
            if ChatThreadSnapshotCache.persistableDataURL(merged.dataUrl) == nil {
                // El preview binario ya pinta la burbuja; no retener además el
                // mismo archivo como String base64 (~33 % más grande).
                merged.dataUrl = nil
            }
        }
        if merged.name?.isEmpty != false { merged.name = optimistic.name }
        if merged.mimeType?.isEmpty != false { merged.mimeType = optimistic.mimeType }
        if merged.durationMs == nil { merged.durationMs = optimistic.durationMs }
        if merged.size == nil { merged.size = optimistic.size }
        return merged
    }

    private func rebuildCombined() {
        let visibleServerMessages = serverMessages.filter { !reconciledServerMessageIDs.contains($0.id) }
        var all = ChatJourneyParser.mergeById(visibleServerMessages + optimisticMessages)
        all.append(contentsOf: ChatJourneyParser.buildScheduledMessages(contactId: contactID, items: scheduledItems))
        all.sort { ($0.parsedDate ?? .distantPast) < ($1.parsedDate ?? .distantPast) }
        if all != combinedMessages {
            combinedMessages = all
            rebuildTimeline()
        }
    }

    // Recibir y reconciliar los datos no espera al gesto. Sólo se agrupa la
    // actualización visual para no interrumpir el arrastre o la inercia.
    func setTimelineScrolling(_ scrolling: Bool) {
        timelineScrolling = scrolling
        if !scrolling && timelineNeedsUpdate { rebuildTimeline() }
    }

    private func rebuildTimeline() {
        guard !timelineScrolling else {
            timelineNeedsUpdate = true
            return
        }
        timelineNeedsUpdate = false
        let items = ConversationTimelineBuilder.build(
            messages: combinedMessages,
            markers: activityMarkers,
            formatters: formatters,
            searchQuery: searchQuery
        )
        if items != timeline {
            willChangeTimeline?(items)
            timeline = items
            dayIndex = ConversationDayIndex(items)
        }
    }

    // MARK: - Paginación hacia atrás

    func loadOlderIfNeeded() {
        let generation = visibilityGeneration
        guard isCurrentThread(generation), !accessDenied, hasLoadedOnce,
              olderPageTask == nil, let cursor = historyCursor else { return }
        isLoadingOlder = true
        olderPageTask = Task { [weak self] in
            guard let self else { return }
            defer {
                if self.visibilityGeneration == generation {
                    self.olderPageTask = nil
                    self.isLoadingOlder = false
                }
            }
            await self.loadOlder(startingAt: cursor, generation: generation)
        }
    }

    private func loadOlder(startingAt initialCursor: JourneyService.ConversationCursor, generation: UInt64) async {
        var cursor = initialCursor
        // Una página puede contener sólo reacciones a burbujas ya visibles.
        // Una búsqueda acotada evita que el borde quede atascado en esa página.
        for _ in 0..<3 {
            do {
                let events = try await journeyService.fetchConversationEvents(
                    contactId: contactID,
                    beforeMessageDate: cursor.date,
                    beforeMessageCursor: cursor.key
                )
                let appBaseURL = await journeyService.currentBaseURL()
                guard isCurrentThread(generation), !Task.isCancelled, !accessDenied,
                      historyCursor == cursor else { return }

                let older = ChatJourneyParser.buildMessages(contactId: contactID, events: events, appBaseURL: appBaseURL)
                if applyOlderPage(
                    older,
                    contexts: ConversationTimelineBuilder.buildCommentContexts(from: events),
                    nextCursor: JourneyService.nextHistoryCursor(in: events, preceding: cursor)
                ) {
                    return
                }
                guard let next = historyCursor else { return }
                cursor = next
            } catch {
                // Conserva tanto el contenido visible como el cursor reintentable.
                return
            }
        }
    }

    /// La primera fila puede ser una cita anterior a todas las páginas de
    /// mensajes. Sólo seguimos buscando si el merge no añadió ninguna burbuja
    /// (duplicados o reacciones absorbidas). La posición pertenece a la vista.
    func applyOlderPage(
        _ older: [ChatMessage],
        contexts: [String: CommentPostContext],
        nextCursor: JourneyService.ConversationCursor? = nil
    ) -> Bool {
        historyCursor = nextCursor
        hasOlderMessages = nextCursor != nil
        guard !older.isEmpty || (!hasOlderMessages && !provisionalHistoryIDs.isEmpty) else { return false }
        let knownIDs = Set(serverMessages.map(\.id))
        var existing = serverMessages
        if !provisionalHistoryIDs.isEmpty {
            // Si esta página todavía corta el tramo guardado, conserva sólo
            // las filas anteriores al nuevo borde común.
            var remaining: Set<String> = []
            if hasOlderMessages, let first = older.first,
               let boundary = existing.firstIndex(where: { $0.id == first.id }) {
                remaining = provisionalHistoryIDs.intersection(existing[..<boundary].map(\.id))
                remaining.subtract(older.map(\.id))
            }
            existing.removeAll { provisionalHistoryIDs.contains($0.id) && !remaining.contains($0.id) }
            provisionalHistoryIDs = remaining
        }
        let merged = JourneyService.mergeOlderPage(existing: existing, older: older)
        let addedMessages = merged.contains { !knownIDs.contains($0.id) }
        let mergedContexts = contexts.merging(commentContexts) { _, current in current }
        applyServerMessages(merged, contexts: mergedContexts, cacheWritePermit: nil)
        return addedMessages
    }

    // MARK: - Polling / realtime / presencia

    /// Abre SSE antes del primer fetch del hilo. El fallback periódico se decide
    /// después del bootstrap según el estado real de esta conexión.
    func startRealtimeBootstrap() {
        startRealtime()
    }

    func startPolling() {
        if !pollingStarted {
            threadNamespace = RistakSnapshotCache.shared.namespaceToken()
        }
        pollingStarted = true
        startRealtime()
        reconcileFallbackPolling()
        updateScheduledTicker()
    }

    func stopPolling() {
        visibilityGeneration &+= 1
        pollingStarted = false
        initialLoadTask?.cancel()
        initialLoadTask = nil
        silentRefreshTask?.cancel()
        silentRefreshTask = nil
        catalogTask?.cancel()
        catalogTask = nil
        threadMetadataTask?.cancel()
        threadMetadataTask = nil
        olderPageTask?.cancel()
        olderPageTask = nil
        isLoadingOlder = false
        refreshBurstGate.reset()
        needsScheduledRefresh = false
        fallbackPollingScheduled = false
        clock.cancelAll()
        cancelTrailingRefresh()
        stopRealtime()
        scheduledTickTask?.cancel()
        scheduledTickTask = nil
        attachmentPreparationTasks.values.forEach { $0.cancel() }
        attachmentPreparationTasks.removeAll()
        attachmentPreparationCount = 0
    }

    func setScenePaused(_ paused: Bool) {
        guard isScenePaused != paused else { return }
        isScenePaused = paused
        if paused {
            clock.setPaused(true)
            cancelTrailingRefresh()
            stopRealtime()
        } else {
            // `stopRealtime()` quitó el ticker al pausar. Reinstalarlo mientras
            // el clock sigue pausado permite que `setPaused(false)` dispare una
            // única reconciliación inmediata aun si regresamos sin red.
            reconcileFallbackPolling()
            clock.setPaused(false)
            startRealtime()
        }
    }

    /// Start/stop del engine SSE encadenados en serie: un `stop()` suelto que
    /// aterrizara después de un `start()` nuevo mataría la conexión recién
    /// abierta y el hilo se quedaría sin realtime.
    private func startRealtime() {
        guard realtimeTask == nil else { return }
        let client = chatEventsClient
        let previous = realtimeControl
        let task = Task { [weak self] in
            await previous?.value
            if Task.isCancelled { return }
            let stream = await client.start()
            for await event in stream {
                if Task.isCancelled { return }
                guard let self else { return }
                switch event {
                case .connected:
                    // SSE no ofrece replay: al reconectar hay que cerrar una
                    // vez el hueco previo antes de volver a depender del stream.
                    let transition = self.setRealtimeConnected(true)
                    if ConversationRealtimeRefreshDecision.shouldReconcile(
                        transition: transition,
                        initialAttemptFinished: self.realtimeBootstrapGate.initialAttemptFinished
                    ) {
                        self.requestSilentRefresh()
                    }
                case .disconnected:
                    _ = self.setRealtimeConnected(false)
                case .message(let payload):
                    // Cualquier frame de negocio prueba que el socket está vivo,
                    // aun si una instalación antigua omitiera el frame `connected`.
                    let transition = self.setRealtimeConnected(true)
                    let shouldReconcileConnection = ConversationRealtimeRefreshDecision
                        .shouldReconcile(
                            transition: transition,
                            initialAttemptFinished: self.realtimeBootstrapGate.initialAttemptFinished
                        )
                    let belongsToVisibleThread = payload.contactId == self.contactID
                    self.onInboxActivity(ChatInboxActivity(
                        event: payload,
                        conversationIsVisible: belongsToVisibleThread
                    ))
                    if shouldReconcileConnection || belongsToVisibleThread {
                        self.requestSilentRefresh()
                    }
                case .dataChanged(let payload):
                    // Igual que `chat_message`, un cambio de datos confirma que
                    // el stream esta vivo. Solo el contacto visible relee sus
                    // programados, salvo que debamos cerrar un hueco de reconexion.
                    let transition = self.setRealtimeConnected(true)
                    let shouldReconcileConnection = ConversationRealtimeRefreshDecision
                        .shouldReconcile(
                            transition: transition,
                            initialAttemptFinished: self.realtimeBootstrapGate.initialAttemptFinished
                        )
                    if payload.contactId == self.contactID,
                       payload.domains.contains("scheduled_messages") {
                        self.refreshThreadMetadata(forceScheduled: true)
                    }
                    if shouldReconcileConnection {
                        self.requestSilentRefresh()
                    }
                }
            }
            // Fin NATURAL del stream (p. ej. 401/403 de módulo que el engine trata
            // como cierre permanente): liberar la referencia para que el próximo
            // `startRealtime()` pueda reconectar sin depender de un ciclo
            // background→foreground. Si `stopRealtime()` lo canceló, no tocar nada
            // (ya lo nilificó).
            guard let self, !Task.isCancelled else { return }
            self.realtimeTask = nil
            _ = self.setRealtimeConnected(false)
        }
        realtimeTask = task
        realtimeControl = task
    }

    private func stopRealtime() {
        realtimeTask?.cancel()
        realtimeTask = nil
        _ = setRealtimeConnected(false)
        let client = chatEventsClient
        let previous = realtimeControl
        realtimeControl = Task {
            await previous?.value
            await client.stop()
        }
    }

    /// Clasifica enlace inicial/reconexión para que el primer `connected` no
    /// duplique el GET de bootstrap. Desconexiones y frames repetidos son no-op
    /// para la reconciliación, pero una transición real siempre ajusta el fallback.
    private func setRealtimeConnected(
        _ connected: Bool
    ) -> ConversationRealtimeConnectionTransition {
        let transition = realtimePollingPolicy.setConnected(connected)
        guard transition != .none else { return .none }
        reconcileFallbackPolling()
        return transition
    }

    /// Mantiene exactamente un ticker de respaldo. Repetidos frames de
    /// desconexión durante el backoff no lo reprograman ni aplazan su primer tick.
    private func reconcileFallbackPolling() {
        let shouldSchedule = pollingStarted
            && !isScenePaused
            && !accessDenied
            && realtimePollingPolicy.shouldScheduleFallback
        if shouldSchedule {
            guard !fallbackPollingScheduled else { return }
            fallbackPollingScheduled = true
            clock.schedule(
                "thread-fallback",
                every: PollingClock.Cadence.threadFallback
            ) { [weak self] in
                await self?.refreshSilently()
            }
        } else if fallbackPollingScheduled {
            fallbackPollingScheduled = false
            clock.cancel("thread-fallback")
        }
    }

    /// Nudge de push en foreground (NotificationRouter).
    func handleForegroundNudge(contactID nudgeContactID: String?) {
        guard nudgeContactID == nil || nudgeContactID == contactID else { return }
        requestSilentRefresh()
    }

    private func updateScheduledTicker() {
        let hasScheduled = !scheduledItems.isEmpty
        if hasScheduled, scheduledTickTask == nil {
            scheduledTickTask = Task { [weak self] in
                while !Task.isCancelled {
                    try? await Task.sleep(nanoseconds: 30_000_000_000)
                    guard let self else { return }
                    self.scheduledTickNow = Date()
                }
            }
        } else if !hasScheduled {
            scheduledTickTask?.cancel()
            scheduledTickTask = nil
        }
    }

    // MARK: - Hidratación secundaria

    private func loadCatalogIfNeeded(generation: UInt64) {
        guard catalogTask == nil, !channelResolved else { return }
        hydrateAgentStatesFromCache()
        catalogTask = Task { [weak self] in
            guard let self else { return }
            async let agent: Void = self.loadAgentStates()
            async let contact: Void = self.hydrateContactDetail(warmProfilePictures: true)
            async let whatsapp: Void = self.loadWhatsAppStatus()
            async let integrations: Void = self.loadHighLevelChannels()
            _ = await (agent, contact, whatsapp, integrations)
            guard self.isCurrentThread(generation), !Task.isCancelled else { return }
            self.catalogTask = nil
            self.resolveDefaultChannelIfNeeded()
        }
    }

    private func refreshThreadMetadata(forceScheduled: Bool = false) {
        if forceScheduled { needsScheduledRefresh = true }
        let generation = visibilityGeneration
        guard isCurrentThread(generation), hasLoadedOnce, !accessDenied,
              !isScenePaused, threadMetadataTask == nil else { return }

        let schedule = needsScheduledRefresh || (lastScheduledFetch.map {
            Date().timeIntervalSince($0) >= 30
        } ?? true)
        let markers = lastActivityFetch.map { Date().timeIntervalSince($0) >= 30 } ?? true
        needsScheduledRefresh = false
        threadMetadataTask = Task { [weak self] in
            guard let self else { return }
            // Los GET secundarios tienen dueño propio. Aun si uno se cuelga,
            // la siguiente recepción puede reconciliar las burbujas de inmediato.
            async let scheduled = schedule ? self.fetchScheduledSafely() : nil
            async let activity = self.fetchMarkersIfNeeded(markers)
            async let contact: Void = self.catalogTask == nil ? self.hydrateContactDetail() : ()
            async let agent: Void = self.catalogTask == nil ? self.refreshAgentStatesIfStale() : ()
            let loadedSchedule = await scheduled
            guard self.isCurrentThread(generation), !Task.isCancelled, !self.accessDenied else { return }
            if let loadedSchedule {
                self.lastScheduledFetch = Date()
                self.applyScheduled(loadedSchedule)
            }
            let loadedActivity = await activity
            guard self.isCurrentThread(generation), !Task.isCancelled, !self.accessDenied else { return }
            if let loadedActivity {
                self.lastActivityFetch = Date()
                if loadedActivity != self.activityMarkers {
                    self.activityMarkers = loadedActivity
                    self.persistThreadMarkers()
                    self.rebuildTimeline()
                }
            }
            _ = await (contact, agent)
            guard self.isCurrentThread(generation), !Task.isCancelled else { return }
            self.threadMetadataTask = nil
            if self.needsScheduledRefresh { self.refreshThreadMetadata() }
        }
    }

    private func hydrateContactDetail(warmProfilePictures: Bool = false) async {
        if let detail = try? await contactsService.fetchContact(
            id: contactID, warmProfilePictures: warmProfilePictures
        ), !Task.isCancelled {
            contactDetail = detail
            if var seed = seedContact,
               let selected = seed.matchedPhone,
               !selected.isEmpty {
                if ChatNavigationDestinationResolver.validationStatus(
                    phone: selected,
                    contact: detail
                ) != .valid {
                    seed.matchedPhone = nil
                }
                seed.destinationPhoneRequiresValidation = false
                seedContact = seed
            }
        }
    }

    func resolveAppointmentConfirmation(_ action: AppointmentConfirmationAction) async {
        guard appointmentConfirmationAction == nil,
              let confirmation = activeAppointmentConfirmation,
              !confirmation.id.isEmpty else { return }

        appointmentConfirmationAction = action
        defer { appointmentConfirmationAction = nil }

        do {
            _ = try await CalendarsService.resolveAppointmentConfirmation(
                id: confirmation.id,
                action: action,
                expectedStatus: confirmation.currentStatus.isEmpty ? nil : confirmation.currentStatus
            )
            await hydrateContactDetail()
        } catch let error as RistakAPIError {
            await hydrateContactDetail()
            alert = ConversationAlert(
                title: action == .confirm ? "No se pudo confirmar la cita" : "No se pudo cancelar la cita",
                message: error.message
            )
        } catch {
            await hydrateContactDetail()
            alert = ConversationAlert(
                title: action == .confirm ? "No se pudo confirmar la cita" : "No se pudo cancelar la cita",
                message: "La cita pudo cambiar mientras realizabas la acción. Recarga el chat e intenta otra vez."
            )
        }
    }

    private func loadWhatsAppStatus() async {
        do {
            let fresh = try await ConversationLocalCatalogRetry.load {
                try await WhatsAppNumbersService.status()
            }
            try Task.checkCancellation()
            whatsAppStatus = fresh
            RistakSnapshotCache.shared.store(
                SettingsWhatsAppStatusSnapshot(fresh),
                for: SettingsCacheKey.whatsappStatus
            )
        } catch {
            // Conserva el catálogo cacheado/anterior. Un fallo transitorio del
            // GET local no debe convertir un número operativo en "desconectado".
        }
    }

    private func loadHighLevelChannels() async {
        let status: IntegrationsStatus
        do {
            status = try await ConversationLocalCatalogRetry.load {
                try await IntegrationsService.status()
            }
        } catch {
            // No borres un estado conocido por un timeout momentáneo.
            return
        }

        guard !Task.isCancelled else { return }
        let connected = status.isHighLevelConnected
        metaMessengerConnected = status.isMetaMessengerConnected
        metaInstagramConnected = status.isMetaInstagramConnected
        guard connected else {
            highLevelConnected = false
            highLevelPhoneNumbers = []
            return
        }

        highLevelConnected = true
        do {
            let catalog = try await ConversationLocalCatalogRetry.load {
                try await IntegrationsService.highLevelPhoneNumbers()
            }
            try Task.checkCancellation()
            highLevelPhoneNumbers = catalog.phoneNumbers
        } catch {
            // HighLevel sigue conectado. Conserva remitentes conocidos; si no
            // había ninguno, el endpoint de envío usa el default de la cuenta.
        }
    }

    func loadAgentStates() async {
        guard let fresh = try? await agentService.fetchAllStates(contactId: contactID) else {
            // Red caída en frío: NO pises lo hidratado desde caché (el robot
            // conserva el último estado conocido). Si nunca hubo nada, sigue vacío.
            return
        }
        // No pises una acción del usuario en vuelo (pausar/tomar/omitir): paridad
        // con refreshAgentStatesIfStale. `applyUpdatedAgentState` ya dejó el estado
        // correcto; un fetch que salió antes traería el estado ANTERIOR.
        if agentActionInFlight || Task.isCancelled { return }
        agentStates = fresh
        lastAgentStatesFetch = Date()
        persistAgentStatesCache()
    }

    /// Refresco silencioso del estado del agente desde el poll/SSE. Throttled
    /// (≥10 s) para no martillar la red; nunca pisa una acción en vuelo ni borra
    /// lo que ya se ve si la red falla (a diferencia de la carga inicial).
    private func refreshAgentStatesIfStale() async {
        if agentActionInFlight { return }
        if let last = lastAgentStatesFetch, Date().timeIntervalSince(last) < 10 { return }
        guard let fresh = try? await agentService.fetchAllStates(contactId: contactID),
              !Task.isCancelled, !agentActionInFlight else { return }
        agentStates = fresh
        lastAgentStatesFetch = Date()
        persistAgentStatesCache()
    }

    private func markRead() {
        let generation = visibilityGeneration
        Task { [weak self] in
            guard let self, self.isCurrentThread(generation) else { return }
            _ = try? await self.chatsService.markChatRead(contactId: self.contactID)
        }
    }

    // MARK: - Canal de envío

    var whatsAppPhones: [WhatsAppPhoneNumber] { whatsAppStatus?.phoneNumbers ?? [] }

    var selectedWhatsAppPhone: WhatsAppPhoneNumber? {
        guard case .whatsapp(let phoneId) = selectedChannel else { return nil }
        if !phoneId.isEmpty, let match = whatsAppPhones.first(where: { $0.id == phoneId }) {
            return match
        }
        return ConversationWhatsAppRouteResolver.resolvePhone(
            from: whatsAppPhones,
            preferredPhoneNumberID: preferredWhatsAppPhoneNumberID,
            lastInboundBusinessPhoneNumberID: seedContact?.lastInboundBusinessPhoneNumberId,
            lastInboundBusinessPhone: seedContact?.lastInboundBusinessPhone,
            lastBusinessPhoneNumberID: seedContact?.lastBusinessPhoneNumberId,
            lastBusinessPhone: seedContact?.lastBusinessPhone
        )
    }

    private var preferredWhatsAppPhoneNumberID: String {
        let candidates = [
            contactDetail?.preferredWhatsAppPhoneNumberId,
            seedContact?.preferredWhatsAppPhoneNumberId,
        ]
        return candidates.compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .first(where: { !$0.isEmpty }) ?? ""
    }

    /// Remitente verificable de WhatsApp HighLevel. No sale del catálogo LC
    /// Phone (SMS): se deriva únicamente del inbound GHL más reciente.
    private var highLevelWhatsAppFromNumber: String? {
        ConversationHighLevelWhatsAppRouteResolver.latestInboundBusinessPhone(
            in: serverMessages
        )
    }

    private func refreshSelectedHighLevelWhatsAppRouteIfNeeded() {
        guard case .highLevelWhatsApp = selectedChannel else { return }
        selectedChannel = .highLevelWhatsApp(fromNumber: highLevelWhatsAppFromNumber ?? "")
    }

    @discardableResult
    private func requireVerifiedHighLevelWhatsAppSender() -> Bool {
        guard case .highLevelWhatsApp(let fromNumber) = selectedChannel else { return true }
        guard !fromNumber.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            alert = ConversationAlert(
                title: "WhatsApp de HighLevel sin remitente",
                message: "Este chat todavía no tiene un número de WhatsApp de HighLevel verificado. Recibe primero un mensaje por ese canal o elige otro remitente."
            )
            return false
        }
        return true
    }

    private func resolveDefaultChannelIfNeeded() {
        guard !channelResolved else { return }
        channelResolved = true

        let evidence = channelEvidence()
        if contactPhone == nil || contactPhone?.isEmpty == true {
            if metaInstagramConnected && evidence.contains("instagram") {
                selectedChannel = .instagram
                return
            }
            if metaMessengerConnected && (evidence.contains("messenger") || evidence.contains("facebook")) {
                selectedChannel = .messenger
                return
            }
        }

        selectedChannel = ConversationWhatsAppRouteResolver.defaultChannel(
            latestChannelEvidence: latestChannelEvidence(),
            highLevelConnected: highLevelConnected,
            highLevelWhatsAppFromNumber: highLevelWhatsAppFromNumber,
            highLevelPhoneNumbers: highLevelPhoneNumbers,
            whatsAppPhones: whatsAppPhones,
            preferredPhoneNumberID: preferredWhatsAppPhoneNumberID,
            lastInboundBusinessPhoneNumberID: seedContact?.lastInboundBusinessPhoneNumberId,
            lastInboundBusinessPhone: seedContact?.lastInboundBusinessPhone,
            lastBusinessPhoneNumberID: seedContact?.lastBusinessPhoneNumberId,
            lastBusinessPhone: seedContact?.lastBusinessPhone
        )
    }

    /// Solo el canal MÁS RECIENTE decide si el composer abre en HighLevel. Usar
    /// `contains` sobre todo el historial hacía que un GHL viejo ganara incluso
    /// después de recibir el mensaje actual por Meta Direct.
    private func latestChannelEvidence() -> String {
        let lastServerMessage = serverMessages.last(where: { $0.direction != .system })
        let serverEvidence = lastServerMessage.map { "\($0.channel) \($0.transport ?? "")" } ?? ""

        if let seed = seedContact {
            let seedEvidence = "\(seed.lastMessageChannel) \(seed.lastMessageTransport)"
            let seedDate = RistakDateParsing.date(fromISO: seed.lastMessageDate)
            let serverDate = lastServerMessage?.parsedDate
            if !seedEvidence.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
               lastServerMessage == nil || (seedDate ?? .distantPast) >= (serverDate ?? .distantPast) {
                return seedEvidence.lowercased()
            }
        }

        return serverEvidence.lowercased()
    }

    /// Probe de canales visto en el hilo/bandeja para habilitar Meta/SMS.
    private func channelEvidence() -> String {
        var pieces: [String] = []
        if let seed = seedContact {
            pieces.append(seed.lastMessageChannel)
            pieces.append(seed.lastMessageTransport)
        }
        for message in serverMessages.suffix(60) {
            pieces.append(message.channel)
            pieces.append(message.transport ?? "")
        }
        return pieces.joined(separator: " ").lowercased()
    }

    /// Opciones del sheet «Elegir canal de envío» (copys doc 05 §7.1).
    var channelOptions: [ComposerChannelOption] {
        ConversationChannelOptionsBuilder.build(
            whatsAppStatus: whatsAppStatus,
            highLevelConnected: highLevelConnected,
            metaMessengerConnected: metaMessengerConnected,
            metaInstagramConnected: metaInstagramConnected,
            highLevelWhatsAppFromNumber: highLevelWhatsAppFromNumber,
            highLevelPhoneNumbers: highLevelPhoneNumbers,
            hasContactPhone: !(contactPhone ?? "").isEmpty,
            channelEvidence: channelEvidence()
        )
    }

    var selectedChannelTitle: String {
        channelOptions.first(where: { $0.channel == selectedChannel })?.title ?? "Canal de envío"
    }

    func selectChannel(_ option: ComposerChannelOption) {
        if let reason = option.disabledReason {
            alert = ConversationAlert(title: "Canal no disponible", message: reason)
            return
        }
        guard !isSavingChannelSelection else { return }

        selectedChannel = option.channel
        channelResolved = true
        isChannelSheetPresented = false
        isComposerChannelSheetPresented = false

        guard case .whatsapp(let phoneNumberId) = option.channel,
              !phoneNumberId.isEmpty else { return }
        guard preferredWhatsAppPhoneNumberID != phoneNumberId else { return }

        isSavingChannelSelection = true
        Task { [weak self] in
            guard let self else { return }
            defer { self.isSavingChannelSelection = false }
            do {
                self.contactDetail = try await self.contactsService.setPreferredWhatsAppPhoneNumber(
                    contactId: self.contactID,
                    phoneNumberId: phoneNumberId,
                    routingReason: "Cambio desde selector inferior o ficha del chat"
                )
            } catch {
                // La preferencia es comodidad, no autoridad de transporte. Un
                // 404 (contacto movido/oculto) o timeout no revierte el canal:
                // el envío actual conserva explícitos `from` + `phoneNumberId`.
            }
        }
    }

    // MARK: - Ventana de 24 h (preflight cliente, doc 05 §1.1)

    /// Último inbound WhatsApp nativo del remitente seleccionado. No toma
    /// prestada la ventana de HighLevel ni de otro número conectado.
    private var lastWhatsAppInboundDate: Date? {
        ConversationWhatsAppReplyWindowResolver.lastInboundDate(
            in: serverMessages,
            selectedPhone: selectedWhatsAppPhone
        )
    }

    var apiReplyWindowOpen: Bool {
        WhatsAppReplyWindowRules.isWindowOpen(lastInboundDate: lastWhatsAppInboundDate)
    }

    private var selectedPhoneQRReady: Bool {
        guard let phone = selectedWhatsAppPhone else { return false }
        return phone.isQRConnected && phone.qrSendEnabled
    }

    private var selectedPhoneAPIAvailable: Bool {
        guard let phone = selectedWhatsAppPhone else { return false }
        if let availability = phone.availability {
            return availability.apiAvailable
        }
        return (whatsAppStatus?.connected ?? false) && phone.apiSendEnabled
    }

    /// El respaldo QR del mismo número toma los mensajes libres cuando la API
    /// oficial no está disponible o su ventana de respuesta ya cerró.
    private func resolveWhatsAppTransport() -> WhatsAppSendTransport {
        WhatsAppReplyWindowRules.resolveTransport(
            apiAvailable: selectedPhoneAPIAvailable,
            qrReady: selectedPhoneQRReady,
            replyWindowOpen: apiReplyWindowOpen
        )
    }

    /// Un mensaje programado decide su ventana al despacharse, no al guardarse.
    /// Sólo fija QR desde ahora cuando la API del número ya no está disponible.
    private func resolveScheduledWhatsAppTransport() -> WhatsAppSendTransport {
        WhatsAppReplyWindowRules.resolveTransport(
            apiAvailable: selectedPhoneAPIAvailable,
            qrReady: selectedPhoneQRReady,
            replyWindowOpen: true
        )
    }

    private func presentTemplatesSheet(reason: String?) {
        templatesSheetReason = reason
        isTemplatesSheetPresented = true
    }

    // MARK: - Envío principal

    var canSendDraft: Bool {
        !isPreparingAttachments && (
            !draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || !attachments.isEmpty
            || voiceRecorder.hasPreview
        )
    }

    /// Solo agentes asignados y que aún existen. TODO lo que muestra, cuenta,
    /// controla o acciona agentes lee de aquí; `agentStates` crudo es solo store
    /// (conserva las filas legado como historial sin mostrarlas como asignadas).
    var assignedAgentStates: [ConversationAgentState] {
        ConversationAgentState.uniqueAssignedStates(from: agentStates)
    }

    var activeAgentStates: [ConversationAgentState] {
        assignedAgentStates.filter { $0.status.lowercased() == "active" }
    }

    func sendCurrentDraft(skipAgentConfirm: Bool = false) {
        guard canSendDraft, !isSending else { return }
        if !skipAgentConfirm, !activeAgentStates.isEmpty {
            agentConfirmationPending = true
            return
        }
        Task { await performSend() }
    }

    /// Decisión del diálogo «Agente activo» (doc 05 §6.3):
    /// `.pause` = «Pausar 24h y enviar», `.skip` = «Quitar del agente y enviar».
    func resolveAgentConfirmation(action: ConversationAgentAction?) {
        agentConfirmationPending = false
        guard let action else { return } // Cancelar: no se envía.
        Task {
            do {
                for state in activeAgentStates {
                    try await agentService.updateState(contactId: contactID, action: action, agentId: state.agentId)
                }
                await loadAgentStates()
                await performSend()
            } catch {
                alert = ConversationAlert(
                    title: "No se pudo pausar el agente",
                    message: "El mensaje no se envió. Intenta otra vez."
                )
            }
        }
    }

    private func performSend() async {
        isSending = true
        defer { isSending = false }

        // 1. Nota de voz pendiente.
        if voiceRecorder.hasPreview {
            await sendVoiceNote()
            return
        }

        let text = draftText.trimmingCharacters(in: .whitespacesAndNewlines)
        let pendingAttachments = attachments

        switch selectedChannel {
        case .messenger, .instagram:
            if selectedChannel == .instagram, pendingAttachments.contains(where: { $0.kind == .document }) {
                alert = ConversationAlert(
                    title: "Instagram no admite documentos",
                    message: "Cambia a Messenger, WhatsApp QR u otro canal compatible para mandar este archivo."
                )
                return
            }
            guard !text.isEmpty || !pendingAttachments.isEmpty else {
                alert = ConversationAlert(title: "Escribe o graba algo", message: "Manda texto o una nota de voz desde este chat.")
                return
            }
            if !pendingAttachments.isEmpty {
                if !text.isEmpty {
                    guard await sendMetaText(text, preserveComposer: true) else { return }
                }
                await sendMetaAttachments(pendingAttachments)
            } else {
                await sendMetaText(text)
            }

        case .highLevelWhatsApp, .sms:
            guard !text.isEmpty || !pendingAttachments.isEmpty else { return }
            if case .highLevelWhatsApp = selectedChannel,
               pendingAttachments.contains(where: { $0.media.isUnsupportedByWhatsAppAPI }) {
                alert = ConversationAlert(
                    title: "WhatsApp API no admite ZIP ni XML",
                    message: "Elige un número conectado sólo por QR o cambia a Messenger u otro canal compatible."
                )
                return
            }
            await sendHighLevel(text: text, drafts: pendingAttachments)

        case .whatsapp:
            guard let phone = contactPhone, !phone.isEmpty else {
                alert = ConversationAlert(
                    title: "Falta el teléfono",
                    message: "Guarda el número del contacto antes de escribir por WhatsApp."
                )
                return
            }
            if resolveWhatsAppTransport() == .api, !selectedPhoneQRReady,
               pendingAttachments.contains(where: { $0.media.isUnsupportedByWhatsAppAPI }) {
                alert = ConversationAlert(
                    title: "WhatsApp API no admite ZIP ni XML",
                    message: "Elige un número conectado sólo por QR o cambia a Messenger u otro canal compatible."
                )
                return
            }
            // Una ventana cerrada exige plantilla sólo cuando el mismo número
            // no tiene un respaldo QR compatible listo.
            if WhatsAppReplyWindowRules.requiresOfficialTemplate(
                apiAvailable: selectedPhoneAPIAvailable,
                qrReady: selectedPhoneQRReady,
                replyWindowOpen: apiReplyWindowOpen
            ) {
                presentTemplatesSheet(reason: WhatsAppReplyWindowRules.closedReason)
                return
            }
            if pendingAttachments.isEmpty {
                await sendWhatsAppText(text, to: phone)
            } else {
                await sendWhatsAppAttachments(pendingAttachments, caption: text, to: phone)
            }
        }
    }

    // MARK: WhatsApp texto

    private func sendWhatsAppText(_ text: String, to phone: String) async {
        guard !text.isEmpty else { return }
        let externalId = MessageExternalIdFactory.text()
        let transport = resolveWhatsAppTransport()
        let reply = replyTarget

        var optimistic = makeOptimisticMessage(id: externalId, text: text, transport: transport.rawValue)
        optimistic.replyToMessageId = reply?.id
        optimistic.replyToProviderMessageId = reply?.providerMessageId
        appendOptimistic(optimistic, restore: FailedSendPayload(text: text, attachment: nil))
        clearComposerAfterSend()

        do {
            let result = try await messagingService.sendText(
                TextMessageSendRequest(
                    to: phone,
                    from: selectedWhatsAppPhone?.phoneNumber ?? selectedWhatsAppPhone?.displayPhoneNumber,
                    contactId: contactID,
                    text: text,
                    externalId: externalId,
                    transport: transport,
                    phoneNumberId: selectedWhatsAppPhone?.id,
                    replyToMessageId: reply?.id,
                    replyToProviderMessageId: reply?.providerMessageId
                )
            )
            applySendResult(result, to: externalId)
            scheduleServerReconciliation()
        } catch {
            handleSendFailure(error, externalId: externalId, restoreOnWindowError: text)
        }
    }

    // MARK: WhatsApp adjuntos

    private func sendWhatsAppAttachments(_ drafts: [ComposerAttachmentDraft], caption: String, to phone: String) async {
        clearComposerAfterSend()
        let transport = resolveWhatsAppTransport()

        for (index, draft) in drafts.enumerated() {
            let media = draft.media
            let externalId = MessageExternalIdFactory.make(media.kind.rawValue)
            let messageCaption = index == 0 ? caption : ""

            var optimistic = makeOptimisticMessage(id: externalId, text: messageCaption, transport: transport.rawValue)
            optimistic.messageType = media.kind.rawValue
            optimistic.attachment = ChatAttachment(
                type: attachmentKind(for: media.kind),
                localPreviewData: media.kind == .image ? media.binaryData : nil,
                name: media.filename,
                mimeType: media.mimeType,
                durationMs: media.durationMs,
                size: Double(media.sizeBytes)
            )
            appendOptimistic(optimistic, restore: FailedSendPayload(text: messageCaption, attachment: draft))

            do {
                let mediaReference = try await messagingService.prepareMediaReference(
                    media,
                    clientUploadID: "ios-chat-\(draft.id)",
                    contactID: contactID
                )
                let result: MessageSendResult
                switch media.kind {
                case .image:
                    result = try await messagingService.sendImage(
                        ImageMessageSendRequest(
                            to: phone,
                            from: selectedWhatsAppPhone?.phoneNumber,
                            contactId: contactID,
                            imageDataUrl: mediaReference.legacyDataURL,
                            imageUrl: mediaReference.publicURL,
                            imageMediaAssetId: mediaReference.mediaAssetID,
                            caption: messageCaption.isEmpty ? nil : messageCaption,
                            externalId: externalId,
                            transport: transport,
                            phoneNumberId: selectedWhatsAppPhone?.id
                        )
                    )
                case .video:
                    result = try await messagingService.sendVideo(
                        VideoMessageSendRequest(
                            to: phone,
                            from: selectedWhatsAppPhone?.phoneNumber,
                            contactId: contactID,
                            videoDataUrl: mediaReference.legacyDataURL,
                            videoUrl: mediaReference.publicURL,
                            videoMediaAssetId: mediaReference.mediaAssetID,
                            caption: messageCaption.isEmpty ? nil : messageCaption,
                            externalId: externalId,
                            transport: transport,
                            phoneNumberId: selectedWhatsAppPhone?.id
                        )
                    )
                case .audio:
                    result = try await messagingService.sendAudio(
                        AudioMessageSendRequest(
                            to: phone,
                            from: selectedWhatsAppPhone?.phoneNumber,
                            contactId: contactID,
                            audioDataUrl: mediaReference.legacyDataURL,
                            audioUrl: mediaReference.publicURL,
                            audioMediaAssetId: mediaReference.mediaAssetID,
                            durationMs: media.durationMs,
                            voice: true,
                            externalId: externalId,
                            transport: transport,
                            phoneNumberId: selectedWhatsAppPhone?.id
                        )
                    )
                case .document:
                    result = try await messagingService.sendDocument(
                        DocumentMessageSendRequest(
                            to: phone,
                            from: selectedWhatsAppPhone?.phoneNumber,
                            contactId: contactID,
                            documentDataUrl: mediaReference.legacyDataURL,
                            documentUrl: mediaReference.publicURL,
                            documentMediaAssetId: mediaReference.mediaAssetID,
                            filename: media.filename,
                            mimeType: media.mimeType,
                            caption: messageCaption.isEmpty ? nil : messageCaption,
                            externalId: externalId,
                            transport: transport,
                            phoneNumberId: selectedWhatsAppPhone?.id
                        )
                    )
                }
                applySendResult(result, to: externalId)
            } catch {
                handleSendFailure(error, externalId: externalId, restoreOnWindowError: nil)
            }
        }
        scheduleServerReconciliation()
    }

    private func attachmentKind(for kind: ChatMediaKind) -> ChatAttachment.Kind {
        switch kind {
        case .image: return .image
        case .video: return .video
        case .audio: return .audio
        case .document: return .document
        }
    }

    // MARK: Nota de voz

    private func sendVoiceNote() async {
        guard selectedChannel.isWhatsApp || selectedChannel.isHighLevel || selectedChannel.isMetaSocial else {
            alert = ConversationAlert(
                title: "Adjunto no disponible",
                message: "Este canal acepta texto o audio en este chat."
            )
            return
        }
        guard requireVerifiedHighLevelWhatsAppSender() else { return }
        if selectedChannel.isWhatsApp || selectedChannel.isHighLevel {
            guard let phone = contactPhone, !phone.isEmpty else {
                alert = ConversationAlert(
                    title: "Falta el teléfono",
                    message: "Guarda el número del contacto antes de escribir por WhatsApp."
                )
                return
            }
        }
        guard let preview = voiceRecorder.consumePreview() else { return }

        let encoded: EncodedChatMedia
        do {
            encoded = try await Task.detached(priority: .userInitiated) {
                try MediaEncoder.encodeAudioFile(at: preview.url, durationMs: preview.durationMs)
            }.value
        } catch {
            alert = ConversationAlert(title: "Audio", message: error.localizedDescription)
            return
        }

        let voiceDraft = ComposerAttachmentDraft(id: UUID().uuidString, media: encoded, previewImage: nil)
        if selectedChannel.isMetaSocial {
            await sendMetaAudio(media: encoded, localURL: preview.url, restoreDraft: voiceDraft)
            return
        }

        guard let phone = contactPhone, !phone.isEmpty else {
            alert = ConversationAlert(
                title: "Falta el teléfono",
                message: "Guarda el número del contacto antes de escribir por WhatsApp."
            )
            return
        }

        let externalId = MessageExternalIdFactory.audio()
        let optimisticTransport = selectedChannel.isHighLevel
            ? (selectedChannel.highLevelChannel == "sms_qr" ? "ghl_sms" : "ghl_whatsapp")
            : resolveWhatsAppTransport().rawValue
        var optimistic = makeOptimisticMessage(id: externalId, text: "", transport: optimisticTransport)
        optimistic.messageType = "audio"
        if selectedChannel.isHighLevel {
            optimistic.businessPhone = selectedChannel.highLevelFromNumber
        }
        optimistic.attachment = ChatAttachment(
            type: .audio,
            url: preview.url.absoluteString,
            name: encoded.filename,
            mimeType: encoded.mimeType,
            durationMs: preview.durationMs
        )
        // Guardamos el audio ya codificado como borrador recuperable: si el
        // envío falla, «Reintentar» rearma el composer con la nota de voz en
        // vez de perderla (doc 05 §7.6).
        appendOptimistic(optimistic, restore: FailedSendPayload(text: "", attachment: voiceDraft))

        do {
            let mediaReference = try await messagingService.prepareMediaReference(
                encoded,
                clientUploadID: "ios-chat-\(voiceDraft.id)",
                contactID: contactID
            )
            if selectedChannel.isHighLevel {
                let result = try await messagingService.sendHighLevelMessage(
                    HighLevelMessageSendRequest(
                        contactId: contactID,
                        channel: selectedChannel.highLevelChannel ?? "sms_qr",
                        audioDataUrl: mediaReference.legacyDataURL,
                        audioUrl: mediaReference.publicURL,
                        audioMediaAssetId: mediaReference.mediaAssetID,
                        durationMs: preview.durationMs,
                        fromNumber: selectedChannel.highLevelFromNumber,
                        externalId: externalId
                    )
                )
                applySendResult(result, to: externalId)
            } else {
                let result = try await messagingService.sendAudio(
                    AudioMessageSendRequest(
                        to: phone,
                        from: selectedWhatsAppPhone?.phoneNumber,
                        contactId: contactID,
                        audioDataUrl: mediaReference.legacyDataURL,
                        audioUrl: mediaReference.publicURL,
                        audioMediaAssetId: mediaReference.mediaAssetID,
                        durationMs: preview.durationMs,
                        voice: true,
                        externalId: externalId,
                        transport: resolveWhatsAppTransport(),
                        phoneNumberId: selectedWhatsAppPhone?.id
                    )
                )
                applySendResult(result, to: externalId)
                // Guarda el m4a original indexado por la URL (opus) que asigna el
                // servidor: iOS no reproduce opus, así que la burbuja saliente
                // reproducirá ESTE m4a local en su lugar.
                if let remote = result.audio?.bestUrl ?? result.localMedia?.bestUrl {
                    VoiceNoteLocalStore.store(m4aData: encoded.binaryData, forRemoteURL: remote)
                }
            }
            scheduleServerReconciliation()
        } catch {
            handleSendFailure(error, externalId: externalId, restoreOnWindowError: nil)
        }
    }

    // MARK: Meta social / HighLevel

    private func sendMetaAudioDraft(_ draft: ComposerAttachmentDraft) async {
        await sendMetaAudio(media: draft.media, localURL: nil, restoreDraft: draft)
    }

    private func sendMetaAttachments(_ drafts: [ComposerAttachmentDraft]) async {
        for draft in drafts {
            if draft.kind == .audio {
                await sendMetaAudioDraft(draft)
            } else {
                await sendMetaAttachmentDraft(draft)
            }
        }
    }

    private func sendMetaAttachmentDraft(_ draft: ComposerAttachmentDraft) async {
        guard let platform = selectedChannel.metaPlatform else { return }
        let media = draft.media
        let externalId = MessageExternalIdFactory.metaAttachment()
        let transport = platform == .instagram ? "instagram" : "messenger"

        var optimistic = makeOptimisticMessage(id: externalId, text: "", transport: transport)
        optimistic.messageType = media.kind.rawValue
        optimistic.attachment = ChatAttachment(
            type: attachmentKind(for: media.kind),
            localPreviewData: media.kind == .image ? media.binaryData : nil,
            name: media.filename,
            mimeType: media.mimeType,
            durationMs: media.durationMs,
            size: Double(media.sizeBytes)
        )
        appendOptimistic(optimistic, restore: FailedSendPayload(text: "", attachment: draft))
        clearComposerAfterSend()

        do {
            let mediaReference = try await messagingService.prepareMediaReference(
                media,
                clientUploadID: "ios-chat-\(draft.id)",
                contactID: contactID
            )
            let result = try await messagingService.sendMetaSocialAttachment(
                MetaSocialAttachmentSendRequest(
                    contactId: contactID,
                    platform: platform,
                    attachmentType: media.kind == .document ? "file" : media.kind.rawValue,
                    attachmentDataUrl: mediaReference.legacyDataURL,
                    attachmentUrl: mediaReference.publicURL,
                    attachmentMediaAssetId: mediaReference.mediaAssetID,
                    mimeType: media.mimeType,
                    filename: media.filename,
                    externalId: externalId
                )
            )
            applySendResult(result, to: externalId)
            scheduleServerReconciliation()
        } catch {
            handleSendFailure(error, externalId: externalId, restoreOnWindowError: nil)
        }
    }

    private func sendMetaAudio(media: EncodedChatMedia, localURL: URL?, restoreDraft: ComposerAttachmentDraft) async {
        guard let platform = selectedChannel.metaPlatform else { return }
        let externalId = MessageExternalIdFactory.metaAudio()
        let transport = platform == .instagram ? "instagram" : "messenger"
        let reply = replyTarget

        var optimistic = makeOptimisticMessage(id: externalId, text: "", transport: transport)
        optimistic.messageType = "audio"
        optimistic.replyToMessageId = reply?.id
        optimistic.replyToProviderMessageId = reply?.providerMessageId
        optimistic.attachment = ChatAttachment(
            type: .audio,
            url: localURL?.absoluteString,
            name: media.filename,
            mimeType: media.mimeType,
            durationMs: media.durationMs,
            size: Double(media.sizeBytes)
        )
        appendOptimistic(optimistic, restore: FailedSendPayload(text: "", attachment: restoreDraft))
        clearComposerAfterSend()

        do {
            let mediaReference = try await messagingService.prepareMediaReference(
                media,
                clientUploadID: "ios-chat-\(restoreDraft.id)",
                contactID: contactID
            )
            let result = try await messagingService.sendMetaSocialAudio(
                MetaSocialAudioSendRequest(
                    contactId: contactID,
                    platform: platform,
                    audioDataUrl: mediaReference.legacyDataURL,
                    audioUrl: mediaReference.publicURL,
                    audioMediaAssetId: mediaReference.mediaAssetID,
                    durationMs: media.durationMs,
                    externalId: externalId,
                    replyToMessageId: reply?.id,
                    replyToProviderMessageId: reply?.providerMessageId
                )
            )
            applySendResult(result, to: externalId)
            scheduleServerReconciliation()
        } catch {
            handleSendFailure(error, externalId: externalId, restoreOnWindowError: nil)
        }
    }

    @discardableResult
    private func sendMetaText(_ text: String, preserveComposer: Bool = false) async -> Bool {
        guard let platform = selectedChannel.metaPlatform else { return false }
        let externalId = MessageExternalIdFactory.meta()
        let reply = preserveComposer ? nil : replyTarget

        var optimistic = makeOptimisticMessage(
            id: externalId,
            text: text,
            transport: platform == .instagram ? "instagram" : "messenger"
        )
        optimistic.replyToMessageId = reply?.id
        optimistic.replyToProviderMessageId = reply?.providerMessageId
        appendOptimistic(optimistic, restore: FailedSendPayload(text: text, attachment: nil))
        if !preserveComposer {
            clearComposerAfterSend()
        }

        do {
            let result = try await messagingService.sendMetaSocialText(
                MetaSocialTextSendRequest(
                    contactId: contactID,
                    platform: platform,
                    message: text,
                    externalId: externalId,
                    replyToMessageId: reply?.id,
                    replyToProviderMessageId: reply?.providerMessageId
                )
            )
            applySendResult(result, to: externalId)
            scheduleServerReconciliation()
            return true
        } catch {
            handleSendFailure(error, externalId: externalId, restoreOnWindowError: nil)
            return false
        }
    }

    private func sendHighLevel(text: String, drafts: [ComposerAttachmentDraft], preserveComposer: Bool = false) async {
        guard requireVerifiedHighLevelWhatsAppSender() else { return }
        let externalId = MessageExternalIdFactory.highLevel()
        let highLevelChannel = selectedChannel.highLevelChannel ?? "sms_qr"
        let highLevelTransport = highLevelChannel == "sms_qr" ? "ghl_sms" : "ghl_whatsapp"
        var optimistic = makeOptimisticMessage(id: externalId, text: text, transport: highLevelTransport)
        optimistic.businessPhone = selectedChannel.highLevelFromNumber
        if let first = drafts.first {
            optimistic.attachment = ChatAttachment(
                type: attachmentKind(for: first.kind),
                localPreviewData: first.kind == .image ? first.media.binaryData : nil,
                name: first.filename,
                mimeType: first.media.mimeType
            )
        }
        appendOptimistic(optimistic, restore: FailedSendPayload(text: text, attachment: drafts.first))
        if !preserveComposer {
            clearComposerAfterSend()
        }

        do {
            var mediaReferences: [ChatMediaSendReference] = []
            mediaReferences.reserveCapacity(drafts.count)
            for draft in drafts {
                mediaReferences.append(try await messagingService.prepareMediaReference(
                    draft.media,
                    clientUploadID: "ios-chat-\(draft.id)",
                    contactID: contactID
                ))
            }
            let uploadedURLs = mediaReferences.compactMap(\.publicURL)
            let uploadedAssetIDs = mediaReferences.compactMap(\.mediaAssetID)
            let legacyAttachments = zip(drafts, mediaReferences).compactMap { draft, reference in
                reference.legacyDataURL.map {
                    HighLevelAttachmentDataUrl(
                        dataUrl: $0,
                        filename: draft.filename,
                        mimeType: draft.media.mimeType,
                        kind: draft.kind.rawValue
                    )
                }
            }
            let result = try await messagingService.sendHighLevelMessage(
                HighLevelMessageSendRequest(
                    contactId: contactID,
                    channel: highLevelChannel,
                    message: text.isEmpty ? nil : text,
                    attachments: uploadedURLs.isEmpty ? nil : uploadedURLs,
                    attachmentMediaAssetIds: uploadedAssetIDs.isEmpty ? nil : uploadedAssetIDs,
                    attachmentDataUrls: legacyAttachments.isEmpty ? nil : legacyAttachments,
                    fromNumber: selectedChannel.highLevelFromNumber,
                    externalId: externalId
                )
            )
            applySendResult(result, to: externalId)
            scheduleServerReconciliation()
        } catch {
            handleSendFailure(error, externalId: externalId, restoreOnWindowError: nil)
        }
    }

    // MARK: Plantillas

    func sendTemplate(_ template: WhatsAppTemplate) async {
        guard let phone = contactPhone, !phone.isEmpty else {
            alert = ConversationAlert(
                title: "Falta el teléfono",
                message: "Guarda el número del contacto antes de escribir por WhatsApp."
            )
            return
        }
        let externalId = MessageExternalIdFactory.template()
        let optimistic = makeOptimisticMessage(id: externalId, text: template.previewText, transport: "api")
        appendOptimistic(optimistic, restore: FailedSendPayload(text: "", attachment: nil))
        isTemplatesSheetPresented = false

        do {
            let result = try await messagingService.sendTemplate(
                TemplateSendRequest(
                    to: phone,
                    from: selectedWhatsAppPhone?.phoneNumber,
                    contactId: contactID,
                    templateId: template.id,
                    templateName: template.officialName ?? template.name,
                    language: template.language ?? "es_MX",
                    externalId: externalId,
                    phoneNumberId: selectedWhatsAppPhone?.id
                )
            )
            applySendResult(result, to: externalId)
            scheduleServerReconciliation()
        } catch {
            handleSendFailure(error, externalId: externalId, restoreOnWindowError: nil)
        }
    }

    func fetchSendableTemplates() async throws -> [WhatsAppTemplate] {
        try await templatesService.fetchSendableTemplates()
    }

    // MARK: Ubicación

    func sendCurrentLocation() {
        guard !isSending else { return }
        if !attachments.isEmpty || voiceRecorder.phase != .idle {
            alert = ConversationAlert(
                title: "Termina el adjunto",
                message: "Envía o quita los adjuntos pendientes antes de compartir ubicación."
            )
            return
        }
        if replyTarget != nil {
            alert = ConversationAlert(
                title: "Respuesta solo con texto",
                message: "Para contestar un globo específico, manda texto. Para archivos o ubicación, cancela la respuesta primero."
            )
            return
        }
        Task { await performSendLocation() }
    }

    private func performSendLocation() async {
        // Marca el envío en curso para que el `guard !isSending` de
        // `sendCurrentLocation()` realmente bloquee un segundo tap mientras el GPS
        // resuelve (antes esta ruta no lo marcaba y colisionaba con LocationSender).
        isSending = true
        defer { isSending = false }
        let coordinate: CLLocationCoordinate2DBox
        do {
            let raw = try await locationSender.currentCoordinate()
            coordinate = CLLocationCoordinate2DBox(latitude: raw.latitude, longitude: raw.longitude)
        } catch let error as LocationSender.LocationError {
            let title = error == .denied ? "Ubicación bloqueada" : "Ubicación"
            alert = ConversationAlert(title: title, message: error.localizedDescription)
            return
        } catch {
            alert = ConversationAlert(title: "Ubicación", message: "No se pudo obtener tu ubicación. Intenta de nuevo.")
            return
        }

        // Meta/SMS: la ubicación viaja como texto con link (doc 05 §2.3).
        // Se envía como override SIN tocar el composer (patrón /movil
        // textOverride + preserveComposer), para no pisar lo que el usuario
        // esté escribiendo.
        if !selectedChannel.isWhatsApp {
            let link = ChatLocation.googleMapsURL(latitude: coordinate.latitude, longitude: coordinate.longitude)
            let text = "📍 Mi ubicación: \(link)"
            switch selectedChannel {
            case .messenger, .instagram:
                await sendMetaText(text, preserveComposer: true)
            default:
                await sendHighLevel(text: text, drafts: [], preserveComposer: true)
            }
            return
        }

        guard let phone = contactPhone, !phone.isEmpty else {
            alert = ConversationAlert(
                title: "Falta el teléfono",
                message: "Guarda el número del contacto antes de escribir por WhatsApp."
            )
            return
        }

        let externalId = MessageExternalIdFactory.location()
        var optimistic = makeOptimisticMessage(id: externalId, text: "", transport: resolveWhatsAppTransport().rawValue)
        optimistic.messageType = "location"
        optimistic.location = ChatLocation(
            latitude: coordinate.latitude,
            longitude: coordinate.longitude,
            url: ChatLocation.googleMapsURL(latitude: coordinate.latitude, longitude: coordinate.longitude)
        )
        appendOptimistic(optimistic, restore: FailedSendPayload(text: "", attachment: nil))

        do {
            let result = try await messagingService.sendLocation(
                LocationSendRequest(
                    to: phone,
                    from: selectedWhatsAppPhone?.phoneNumber,
                    contactId: contactID,
                    latitude: coordinate.latitude,
                    longitude: coordinate.longitude,
                    externalId: externalId,
                    transport: resolveWhatsAppTransport(),
                    phoneNumberId: selectedWhatsAppPhone?.id
                )
            )
            applySendResult(result, to: externalId)
            scheduleServerReconciliation()
        } catch {
            handleSendFailure(error, externalId: externalId, restoreOnWindowError: nil)
        }
    }

    private struct CLLocationCoordinate2DBox {
        let latitude: Double
        let longitude: Double
    }

    // MARK: - Optimistas / resultado / fallo

    private func makeOptimisticMessage(id: String, text: String, transport: String) -> ChatMessage {
        ChatMessage(
            id: id,
            contactId: contactID,
            date: RistakDateParsing.isoString(from: Date()),
            direction: .outbound,
            text: text,
            channel: transport,
            status: "enviando",
            transport: transport,
            businessPhone: selectedWhatsAppPhone?.phoneNumber,
            businessPhoneNumberId: selectedWhatsAppPhone?.id,
            pending: true
        )
    }

    private func appendOptimistic(_ message: ChatMessage, restore: FailedSendPayload) {
        optimisticMessages.append(message)
        failedPayloads[message.id] = restore
        inFlightExternalIds.insert(message.id)
        rebuildCombined()
        onInboxActivity(ChatInboxActivity(message: message))
        localSendSignal &+= 1
    }

    private func applySendResult(_ result: MessageSendResult, to externalId: String) {
        let disposition = result.deliveryDisposition
        let failureMessage = "El proveedor rechazó el mensaje después de recibir la solicitud."
        mutateMessage(id: externalId) { message in
            message.pending = disposition == .pending
            message.failed = disposition == .failed
            message.status = result.status?.isEmpty == false ? result.status : "sent"
            message.errorReason = disposition == .failed ? failureMessage : nil
            if let transport = result.transport, !transport.isEmpty {
                message.transport = transport
                message.channel = transport
            }
            message.routingReason = result.resolvedRoutingReason
            if let provider = result.resolvedProviderMessageId {
                message.providerMessageId = provider
            }
            if var attachment = message.attachment {
                let echo = result.image ?? result.video ?? result.audio ?? result.document ?? result.localMedia
                if let url = echo?.bestUrl {
                    attachment.url = url
                    message.attachment = attachment
                }
            }
        }
        inFlightExternalIds.remove(externalId)
        if let localMessageId = result.localMessageId, !localMessageId.isEmpty {
            authoritativeServerMessageIDsByExternalID[externalId] = localMessageId
        }
        if disposition == .failed {
            providerAcknowledgedFailureExternalIds.insert(externalId)
            alert = ConversationAlert(title: "No se envió el mensaje", message: failureMessage)
        } else {
            providerAcknowledgedFailureExternalIds.remove(externalId)
        }
        if !disposition.shouldRetainRetryPayload {
            failedPayloads.removeValue(forKey: externalId)
        }
    }

    private func handleSendFailure(_ error: Error, externalId: String, restoreOnWindowError: String?) {
        // El POST terminó (con error): sale de "en vuelo".
        inFlightExternalIds.remove(externalId)
        providerAcknowledgedFailureExternalIds.remove(externalId)
        authoritativeServerMessageIDsByExternalID.removeValue(forKey: externalId)

        // 400 de ventana de 24 h (doc 05 §1.1 / gap §10.5).
        if WhatsAppReplyWindowRules.isReplyWindowError(error) {
            if let restoreOnWindowError {
                // Envío de texto: quita la burbuja, repone el texto al composer
                // y ofrece plantillas.
                removeOptimistic(id: externalId)
                if draftText.isEmpty { draftText = restoreOnWindowError }
                presentTemplatesSheet(reason: (error as? RistakAPIError)?.message)
                return
            }
            // Adjunto/voz/ubicación: NO destruir el medio. Se conserva la
            // burbuja fallida; «Reintentar» rearma el composer con el borrador
            // guardado (doc 05 §7.6). Cae al marcado de fallo de abajo.
        }

        let isQuotaDecision = error is MediaStorageQuotaGateError || error is CancellationError
        let message = (error as? RistakAPIError)?.message
            ?? (error as? MediaStorageQuotaGateError)?.localizedDescription
            ?? (error is CancellationError ? "Subida cancelada." : "No se pudo enviar el mensaje.")
        mutateMessage(id: externalId) { bubble in
            bubble.pending = false
            bubble.failed = true
            bubble.status = "error"
            bubble.errorReason = message
        }
        if !isQuotaDecision {
            alert = ConversationAlert(title: "No se envió el mensaje", message: message)
        }
    }

    private func removeOptimistic(id: String) {
        optimisticMessages.removeAll { $0.id == id }
        failedPayloads.removeValue(forKey: id)
        inFlightExternalIds.remove(id)
        providerAcknowledgedFailureExternalIds.remove(id)
        authoritativeServerMessageIDsByExternalID.removeValue(forKey: id)
        reconcileOptimisticMessages()
        rebuildCombined()
    }

    /// Reintentar un envío fallido: repone texto/adjunto al composer y quita
    /// la burbuja (paridad RN, doc 04 §7.2).
    func retryFailedMessage(_ message: ChatMessage) {
        guard message.failed else { return }
        if let payload = failedPayloads[message.id] {
            if !payload.text.isEmpty { draftText = payload.text }
            if let attachment = payload.attachment, attachments.count < ChatMediaLimits.maxDraftAttachments {
                attachments.append(attachment)
            }
        } else if !message.text.isEmpty {
            draftText = message.text
        }
        removeOptimistic(id: message.id)
    }

    private func clearComposerAfterSend() {
        draftText = ""
        attachments = []
        replyTarget = nil
        // El scroll al final lo dispara `appendOptimistic` (después de insertar la
        // burbuja) en todos los paths de envío; hacerlo aquí también provocaba un
        // doble salto/jitter justo al enviar.
    }

    /// Muta un mensaje por id (optimistas o del servidor).
    private func mutateMessage(id: String, _ transform: (inout ChatMessage) -> Void) {
        if let index = optimisticMessages.firstIndex(where: { $0.id == id }) {
            var message = optimisticMessages[index]
            transform(&message)
            optimisticMessages[index] = message
            rebuildCombined()
            return
        }
        if let index = serverMessages.firstIndex(where: { $0.id == id }) {
            var message = serverMessages[index]
            transform(&message)
            serverMessages[index] = message
            rebuildCombined()
        }
    }

    // MARK: - Reacciones (doc 04 §5)

    func reactionCapability(for message: ChatMessage) -> ReactionCapability {
        guard message.direction == .inbound else {
            return .blocked(
                title: "Solo mensajes recibidos",
                message: "Las APIs oficiales reaccionan a mensajes que te mandó el contacto."
            )
        }
        let probe = "\(message.channel) \(message.transport ?? "")".lowercased()
        if message.isComment || probe.contains("ghl") || probe.contains("sms")
            || probe.contains("mail") || probe.contains("email") {
            return .blocked(
                title: "Canal sin reacción nativa",
                message: "Ese canal no expone una reacción real al globo desde su API."
            )
        }
        guard let provider = message.providerMessageId, !provider.isEmpty else {
            return .blocked(
                title: "Falta ID del mensaje",
                message: "Este mensaje no tiene el ID remoto necesario para reaccionar."
            )
        }
        if probe.contains("messenger") || probe.contains("instagram") || probe.contains("facebook") {
            return .metaHeartOnly
        }
        return .whatsapp
    }

    func react(to message: ChatMessage, emoji: String) {
        switch reactionCapability(for: message) {
        case .blocked(let title, let body):
            alert = ConversationAlert(title: title, message: body)
            return
        case .metaHeartOnly where emoji != "❤️":
            alert = ConversationAlert(
                title: "Reacción no disponible",
                message: "Meta solo permite reaccionar con corazón desde la API."
            )
            return
        default:
            break
        }
        Task { await performReaction(message: message, emoji: emoji) }
    }

    private func performReaction(message: ChatMessage, emoji: String) async {
        let reactionId = "local-reaction-\(Int(Date().timeIntervalSince1970 * 1000))"
        let previousReactions = message.reactions

        // Optimista: reemplaza cualquier reacción saliente previa.
        mutateMessage(id: message.id) { target in
            target.reactions.removeAll { $0.direction == .outbound }
            target.reactions.append(ChatMessageReaction(id: reactionId, emoji: emoji, direction: .outbound))
        }

        do {
            let probe = "\(message.channel) \(message.transport ?? "")".lowercased()
            if probe.contains("messenger") || probe.contains("instagram") || probe.contains("facebook") {
                let platform: MetaSocialPlatform = probe.contains("instagram") ? .instagram : .messenger
                _ = try await messagingService.sendMetaSocialReaction(
                    MetaSocialReactionSendRequest(
                        contactId: contactID,
                        platform: platform,
                        emoji: emoji,
                        targetMessageId: message.id,
                        targetProviderMessageId: message.providerMessageId
                    )
                )
            } else {
                let transport: WhatsAppSendTransport = probe.contains("qr") ? .qr : .api
                _ = try await messagingService.sendReaction(
                    ReactionSendRequest(
                        to: contactPhone ?? "",
                        from: message.businessPhone ?? selectedWhatsAppPhone?.phoneNumber,
                        contactId: contactID,
                        emoji: emoji,
                        targetMessageId: message.id,
                        targetProviderMessageId: message.providerMessageId,
                        transport: transport,
                        phoneNumberId: message.businessPhoneNumberId ?? selectedWhatsAppPhone?.id
                    )
                )
            }
        } catch {
            mutateMessage(id: message.id) { target in
                target.reactions = previousReactions
            }
            alert = ConversationAlert(title: "Reacción", message: "No se pudo mandar la reacción.")
        }
    }

    // MARK: - Responder / copiar

    func beginReply(to message: ChatMessage) {
        guard message.direction != .system, !message.isScheduled else { return }
        replyTarget = message
    }

    func cancelReply() {
        replyTarget = nil
    }

    func copyMessage(_ message: ChatMessage) {
        UIPasteboard.general.string = MessagePreviewText.preview(for: message)
    }

    /// Busca el original citado en la ventana cargada (RN `findNativeReplyTarget`).
    func findReplyTarget(for message: ChatMessage) -> ChatMessage? {
        let localId = message.replyToMessageId
        let providerId = message.replyToProviderMessageId
        guard localId != nil || providerId != nil else { return nil }
        return combinedMessages.first { candidate in
            if let localId, candidate.id == localId { return true }
            if let localId, candidate.scheduledMessageId == localId { return true }
            if let providerId, candidate.providerMessageId == providerId { return true }
            if let providerId, candidate.id == providerId { return true }
            return false
        }
    }

    // MARK: - Adjuntos del composer

    private func canAddAttachment(allowMetaSocialAttachment: Bool = false) -> Bool {
        if replyTarget != nil {
            alert = ConversationAlert(
                title: "Respuesta solo con texto",
                message: "Para contestar un globo específico, manda texto. Para archivos, ubicación o notas de voz, cancela la respuesta primero."
            )
            return false
        }
        if voiceRecorder.phase != .idle {
            alert = ConversationAlert(
                title: "Termina la nota de voz",
                message: "Termina o elimina la nota de voz antes de agregar archivos."
            )
            return false
        }
        guard selectedChannel.isWhatsApp || selectedChannel.isHighLevel || (allowMetaSocialAttachment && selectedChannel.isMetaSocial) else {
            alert = ConversationAlert(
                title: "Adjuntos por WhatsApp",
                message: "Los adjuntos nativos se envían por WhatsApp API/QR. Cambia el canal a WhatsApp para mandar este archivo."
            )
            return false
        }
        guard attachments.count + attachmentPreparationCount < ChatMediaLimits.maxDraftAttachments else {
            alert = ConversationAlert(
                title: "Límite de adjuntos",
                message: "Puedes mandar hasta 4 adjuntos por mensaje."
            )
            return false
        }
        return true
    }

    private func appendPreparedAttachment(_ draft: ComposerAttachmentDraft) {
        let currentBytes = attachments.reduce(0) { $0 + $1.media.sizeBytes }
        guard currentBytes + draft.media.sizeBytes <= ChatMediaLimits.draftTotalMaxBytes else {
            alert = ConversationAlert(
                title: "Adjuntos demasiado pesados",
                message: "Los archivos juntos pesan demasiado para prepararlos sin trabar el celular. Quita uno o envíalos por separado."
            )
            return
        }
        attachments.append(draft)
    }

    func addCameraImage(_ image: UIImage) {
        guard canAddAttachment(allowMetaSocialAttachment: true) else { return }
        attachmentPreparationCount += 1
        let preparationID = UUID()
        let task = Task { [weak self] in
            guard let self else { return }
            defer {
                self.attachmentPreparationCount = max(0, self.attachmentPreparationCount - 1)
                self.attachmentPreparationTasks.removeValue(forKey: preparationID)
            }
            do {
                let encoded = try await Task.detached(priority: .userInitiated) {
                    try MediaEncoder.encodeImage(image)
                }.value
                try Task.checkCancellation()
                self.appendPreparedAttachment(
                    ComposerAttachmentDraft(id: UUID().uuidString, media: encoded, previewImage: image)
                )
            } catch is CancellationError {
                return
            } catch {
                self.alert = ConversationAlert(title: "Foto", message: error.localizedDescription)
            }
        }
        attachmentPreparationTasks[preparationID] = task
    }

    func addCameraVideo(at url: URL) {
        guard canAddAttachment(allowMetaSocialAttachment: true) else { return }
        attachmentPreparationCount += 1
        let preparationID = UUID()
        let task = Task { [weak self] in
            guard let self else { return }
            defer {
                self.attachmentPreparationCount = max(0, self.attachmentPreparationCount - 1)
                self.attachmentPreparationTasks.removeValue(forKey: preparationID)
            }
            do {
                async let encodedTask = Task.detached(priority: .userInitiated) {
                    try MediaEncoder.encodeVideoFile(at: url)
                }.value
                async let previewTask = InboxCameraThumbnail.generate(from: url)
                let (encoded, preview) = try await (encodedTask, previewTask)
                try Task.checkCancellation()
                self.appendPreparedAttachment(
                    ComposerAttachmentDraft(id: UUID().uuidString, media: encoded, previewImage: preview)
                )
            } catch is CancellationError {
                return
            } catch {
                self.alert = ConversationAlert(title: "Video", message: error.localizedDescription)
            }
        }
        attachmentPreparationTasks[preparationID] = task
    }

    /// Media elegida de la fototeca (imagen o video ya en Data).
    func addPickedMedia(data: Data, mimeType: String?, filename: String?) {
        guard canAddAttachment(allowMetaSocialAttachment: true) else { return }
        let mime = MediaEncoder.normalizeMime(mimeType)
        attachmentPreparationCount += 1
        let preparationID = UUID()
        let task = Task { [weak self] in
            guard let self else { return }
            defer {
                self.attachmentPreparationCount = max(0, self.attachmentPreparationCount - 1)
                self.attachmentPreparationTasks.removeValue(forKey: preparationID)
            }
            do {
                let result = try await Task.detached(priority: .userInitiated) { () -> (EncodedChatMedia, UIImage?) in
                    if mime.hasPrefix("video/") {
                        let ext = MediaEncoder.fileExtension(forMime: mime) ?? "mp4"
                        let url = FileManager.default.temporaryDirectory
                            .appendingPathComponent(filename ?? "video-\(UUID().uuidString).\(ext)")
                        defer { try? FileManager.default.removeItem(at: url) }
                        try data.write(to: url, options: .atomic)
                        return (try MediaEncoder.encodeVideoFile(at: url), nil)
                    }
                    return (
                        try MediaEncoder.encodeImageData(data, mimeType: mime, filename: filename),
                        UIImage(data: data)
                    )
                }.value
                try Task.checkCancellation()
                self.appendPreparedAttachment(
                    ComposerAttachmentDraft(id: UUID().uuidString, media: result.0, previewImage: result.1)
                )
            } catch is CancellationError {
                return
            } catch {
                self.alert = ConversationAlert(title: "Adjunto", message: error.localizedDescription)
            }
        }
        attachmentPreparationTasks[preparationID] = task
    }

    func addDocument(at url: URL) {
        guard canAddAttachment(allowMetaSocialAttachment: true) else { return }
        // `fileImporter` puede entregar una URL security-scoped. Abrir el scope
        // ANTES de saltar al worker y cerrarlo solo cuando termino la lectura.
        let hasSecurityScope = url.startAccessingSecurityScopedResource()
        attachmentPreparationCount += 1
        let preparationID = UUID()
        let task = Task { [weak self] in
            defer {
                if hasSecurityScope {
                    url.stopAccessingSecurityScopedResource()
                }
            }
            guard let self else { return }
            defer {
                self.attachmentPreparationCount = max(0, self.attachmentPreparationCount - 1)
                self.attachmentPreparationTasks.removeValue(forKey: preparationID)
            }
            do {
                let encoded = try await Task.detached(priority: .userInitiated) {
                    return try MediaEncoder.encodeDocumentFile(at: url)
                }.value
                try Task.checkCancellation()
                self.appendPreparedAttachment(
                    ComposerAttachmentDraft(id: UUID().uuidString, media: encoded, previewImage: nil)
                )
            } catch is CancellationError {
                return
            } catch {
                self.alert = ConversationAlert(title: "Documento", message: error.localizedDescription)
            }
        }
        attachmentPreparationTasks[preparationID] = task
    }

    func removeAttachment(_ id: String) {
        attachments.removeAll { $0.id == id }
    }

    // MARK: - Nota de voz (composer)

    func toggleVoiceRecording() {
        switch voiceRecorder.phase {
        case .idle:
            if !draftText.trimmingCharacters(in: .whitespaces).isEmpty || !attachments.isEmpty {
                alert = ConversationAlert(
                    title: "Manda primero lo que ya tienes",
                    message: "Envía o borra el texto y los adjuntos antes de grabar una nota de voz."
                )
                return
            }
            if replyTarget != nil {
                alert = ConversationAlert(
                    title: "Respuesta solo con texto",
                    message: "Para contestar un globo específico, manda texto. Para archivos, ubicación o notas de voz, cancela la respuesta primero."
                )
                return
            }
            guard let phone = contactPhone, !phone.isEmpty else {
                alert = ConversationAlert(title: "Falta el teléfono", message: "Guarda el número del contacto antes de escribir por WhatsApp.")
                return
            }
            Task {
                let granted = await voiceRecorder.requestPermission()
                guard granted else {
                    alert = ConversationAlert(
                        title: "Micrófono",
                        message: "Necesito permiso de micrófono para grabar notas de voz."
                    )
                    return
                }
                do {
                    try voiceRecorder.start()
                } catch {
                    alert = ConversationAlert(title: "Micrófono", message: error.localizedDescription)
                }
            }
        case .recording:
            let ok = voiceRecorder.stop()
            if !ok {
                alert = ConversationAlert(title: "Audio muy corto", message: "Graba un poquito más para poder enviarlo.")
            }
        case .preview:
            break
        }
    }

    // MARK: - Programados (doc 04 §4)

    func presentScheduleSheet() {
        if !attachments.isEmpty || voiceRecorder.phase != .idle {
            alert = ConversationAlert(
                title: "Programado",
                message: "Por ahora sólo se pueden programar mensajes escritos."
            )
            return
        }
        if selectedChannel.isMetaSocial {
            alert = ConversationAlert(
                title: "Programado",
                message: "La programación para Messenger e Instagram todavía no está disponible en Meta nativo. Puedes enviarlo al momento desde Ristak."
            )
            return
        }
        guard requireVerifiedHighLevelWhatsAppSender() else { return }
        scheduleSheet = ScheduleSheetState(
            editingId: nil,
            externalId: nil,
            text: draftText,
            date: Date().addingTimeInterval(15 * 60)
        )
    }

    func beginEditingScheduled(message: ChatMessage) {
        guard let scheduledId = message.scheduledMessageId,
              let item = scheduledItems.first(where: { $0.id == scheduledId }) else {
            alert = ConversationAlert(title: "Programado", message: "No encontré el ID de esta programación.")
            return
        }
        scheduleSheet = ScheduleSheetState(
            editingId: item.id,
            externalId: item.externalId.isEmpty ? nil : item.externalId,
            text: item.text,
            date: RistakDateParsing.date(fromISO: item.scheduledAt) ?? Date().addingTimeInterval(15 * 60),
            // Conserva el shape original: reprogramar un template o un mensaje
            // HighLevel NO debe reescribirlo como whatsapp_api + text.
            origin: ScheduleSheetState.Origin(
                provider: item.provider,
                channel: item.channel,
                transport: item.transport,
                messageType: item.messageType,
                templateId: item.templateId,
                templateName: item.templateName,
                templateLanguage: item.templateLanguage,
                templateComponents: item.templateComponents,
                templateVariables: item.templateVariables,
                toPhone: item.toPhone,
                fromPhone: item.fromPhone,
                businessPhoneNumberId: item.businessPhoneNumberId
            )
        )
    }

    /// Guarda la programación. `true` = éxito (cerrar sheet).
    func submitSchedule(_ state: ScheduleSheetState) async -> Bool {
        let text = state.text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else {
            alert = ConversationAlert(title: "Programado", message: "Escribe el mensaje que quieres programar.")
            return false
        }
        guard state.date.timeIntervalSinceNow > 10 else {
            alert = ConversationAlert(title: "Programado", message: "Elige una hora futura para programar el mensaje.")
            return false
        }

        if let origin = state.origin,
           origin.provider == "highlevel",
           origin.channel == "whatsapp_api",
           origin.fromPhone.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            alert = ConversationAlert(
                title: "WhatsApp de HighLevel sin remitente",
                message: "No puedo reprogramar este WhatsApp porque no tiene un número de negocio verificado. Crea uno nuevo desde una conversación recibida por HighLevel."
            )
            return false
        }
        if state.origin == nil, !requireVerifiedHighLevelWhatsAppSender() {
            return false
        }

        let request: ScheduledMessageUpsertRequest
        if let origin = state.origin, let editingId = state.editingId {
            // EDICIÓN: solo cambian texto y hora. Se conserva EXACTAMENTE el
            // shape original (provider/channel/transport/messageType + payload
            // de plantilla + teléfonos) para no corromper templates ni GHL.
            let isWhatsAppApi = origin.provider == "whatsapp_api"
            let isTemplate = origin.messageType == "template"
            request = ScheduledMessageUpsertRequest(
                id: editingId,
                contactId: contactID,
                provider: origin.provider,
                channel: isWhatsAppApi ? nil : (origin.channel.isEmpty ? nil : origin.channel),
                transport: isWhatsAppApi ? (origin.transport.isEmpty ? resolveScheduledWhatsAppTransport().rawValue : origin.transport) : nil,
                messageType: origin.messageType,
                text: text,
                templateId: isTemplate && !origin.templateId.isEmpty ? origin.templateId : nil,
                templateName: isTemplate && !origin.templateName.isEmpty ? origin.templateName : nil,
                templateLanguage: isTemplate && !origin.templateLanguage.isEmpty ? origin.templateLanguage : nil,
                templateComponents: isTemplate ? origin.templateComponents : nil,
                templateVariables: isTemplate ? origin.templateVariables : nil,
                toPhone: origin.toPhone.isEmpty ? contactPhone : origin.toPhone,
                fromPhone: origin.fromPhone.isEmpty ? nil : origin.fromPhone,
                businessPhoneNumberId: origin.businessPhoneNumberId.isEmpty ? nil : origin.businessPhoneNumberId,
                scheduledAt: RistakDateParsing.isoString(from: state.date),
                externalId: state.externalId
            )
        } else {
            guard let phone = contactPhone, !phone.isEmpty else {
                alert = ConversationAlert(title: "Programado", message: "Este contacto necesita teléfono para programar el mensaje.")
                return false
            }
            if selectedChannel.isHighLevel {
                request = ScheduledMessageUpsertRequest(
                    id: nil,
                    contactId: contactID,
                    provider: "highlevel",
                    channel: selectedChannel.highLevelChannel,
                    messageType: "text",
                    text: text,
                    toPhone: phone,
                    fromPhone: selectedChannel.highLevelFromNumber,
                    scheduledAt: RistakDateParsing.isoString(from: state.date),
                    externalId: state.externalId
                )
            } else {
                let fromPhone = selectedWhatsAppPhone?.phoneNumber ?? selectedWhatsAppPhone?.displayPhoneNumber
                guard let fromPhone, !fromPhone.isEmpty else {
                    alert = ConversationAlert(title: "Programado", message: "Elige el WhatsApp del negocio que mandará el mensaje.")
                    return false
                }
                request = ScheduledMessageUpsertRequest(
                    id: nil,
                    contactId: contactID,
                    provider: "whatsapp_api",
                    transport: resolveScheduledWhatsAppTransport().rawValue,
                    messageType: "text",
                    text: text,
                    toPhone: phone,
                    fromPhone: fromPhone,
                    businessPhoneNumberId: selectedWhatsAppPhone?.id,
                    scheduledAt: RistakDateParsing.isoString(from: state.date),
                    externalId: state.externalId
                )
            }
        }

        do {
            _ = try await scheduledService.upsert(request)
            if state.editingId == nil, draftText == state.text {
                draftText = ""
            }
            applyScheduled(await fetchScheduledSafely())
            rebuildCombined()
            return true
        } catch {
            alert = ConversationAlert(
                title: "Programado",
                message: (error as? RistakAPIError)?.message ?? "No se pudo programar el mensaje."
            )
            return false
        }
    }

    func cancelScheduled(message: ChatMessage) {
        guard let scheduledId = message.scheduledMessageId else {
            alert = ConversationAlert(title: "Programado", message: "No encontré el ID de esta programación.")
            return
        }
        // Remoción local optimista + DELETE (doc 04 §4.2).
        scheduledItems.removeAll { $0.id == scheduledId }
        rebuildCombined()
        Task {
            do {
                _ = try await scheduledService.cancel(id: scheduledId, contactId: contactID)
            } catch {
                alert = ConversationAlert(title: "Programado", message: "No se pudo cancelar el mensaje.")
                applyScheduled(await fetchScheduledSafely())
            }
        }
    }

    // MARK: - Agente conversacional (doc 05 §6.4)

    var agentBannerText: String? {
        let states = assignedAgentStates
        guard !states.isEmpty else { return nil }
        if states.count > 1 {
            return "\(states.count) agentes asignados"
        }
        switch states[0].status.lowercased() {
        case "active": return "El agente atiende este chat."
        case "paused": return "Agente pausado por 24hrs en este chat."
        case "human": return "Conversación tomada por un humano."
        case "skipped": return "Agente omitido en este chat."
        case "completed": return "El agente ya cumplió el objetivo aquí."
        case "discarded": return "Conversación descartada por el agente."
        default: return nil
        }
    }

    /// Estado primario para el header/banner: activo-con-agente > con-señal >
    /// con-agente > cualquiera (paridad `selectPrimaryAgentState` del /movil).
    var primaryAgentState: ConversationAgentState? {
        let states = assignedAgentStates
        if states.isEmpty { return nil }
        func rank(_ s: ConversationAgentState) -> Int {
            let status = s.status.lowercased()
            if status == "active" && (s.agentId?.isEmpty == false) && (s.signal?.isEmpty ?? true) { return 0 }
            if !(s.signal?.isEmpty ?? true) { return 1 }
            if s.agentId?.isEmpty == false { return 2 }
            return 3
        }
        return states.min { rank($0) < rank($1) }
    }

    /// ¿Hay algo del agente que controlar en este chat (mostrar botón robot)?
    var hasAgentControls: Bool { !assignedAgentStates.isEmpty }

    /// El robot del header se prende cuando algún agente atiende activamente.
    var agentControllerActive: Bool {
        assignedAgentStates.contains { $0.status.lowercased() == "active" }
    }

    var agentControllerPaused: Bool {
        !agentControllerActive && assignedAgentStates.contains { $0.isPausedAssignment }
    }

    /// Estado con señal de cierre pendiente (para el banner "objetivo cumplido").
    var agentSignalState: ConversationAgentState? {
        agentStates.first { $0.referencesExistingAgent && $0.hasPendingSignal }
    }

    /// Reemplaza el estado devuelto por el backend en la lista (autoritativo, sin
    /// refetch): más ágil y consistente con el header + el sheet.
    private func applyUpdatedAgentState(_ updated: ConversationAgentState, previous: ConversationAgentState) {
        let key = previous.agentId ?? updated.agentId
        let assignmentStatuses = Set(["active", "paused"])
        let changesAssignment = assignmentStatuses.contains(previous.status.lowercased()) ||
            assignmentStatuses.contains(updated.status.lowercased())
        if changesAssignment,
           let key,
           !key.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            agentStates.removeAll {
                ($0.agentId ?? "") == key && assignmentStatuses.contains($0.status.lowercased())
            }
            agentStates.append(updated)
        } else if let index = agentStates.firstIndex(where: { $0.id == previous.id }) {
            agentStates[index] = updated
        } else {
            agentStates.append(updated)
        }
        lastAgentStatesFetch = Date()
        // Persiste tras una acción local (pausar/reanudar/tomar control) para que
        // reabrir el chat no muestre un robot con el estado ANTERIOR.
        persistAgentStatesCache()
    }

    /// Descarta la señal de cierre (paridad `clear_signal`): quita el banner de
    /// "objetivo cumplido" sin cambiar el estado del agente. Optimista.
    func clearAgentSignal() {
        guard !clearingAgentSignal, let state = agentSignalState else { return }
        clearingAgentSignal = true
        Task {
            defer { clearingAgentSignal = false }
            do {
                let updated = try await agentService.updateState(contactId: contactID, action: .clearSignal, agentId: state.agentId)
                applyUpdatedAgentState(updated, previous: state)
            } catch {
                alert = ConversationAlert(
                    title: "Agente",
                    message: (error as? RistakAPIError)?.message ?? "No se pudo descartar el aviso."
                )
            }
        }
    }

    func performAgentAction(_ action: ConversationAgentAction, state: ConversationAgentState) {
        guard !agentActionInFlight else { return }
        agentActionInFlight = true
        Task {
            defer { agentActionInFlight = false }
            do {
                let updated = try await agentService.updateState(contactId: contactID, action: action, agentId: state.agentId)
                applyUpdatedAgentState(updated, previous: state)
                let name = state.agentName ?? "El agente"
                switch action {
                case .pause:
                    alert = ConversationAlert(title: "Agente", message: "\(name) quedó pausado por 24hrs en este chat.")
                case .skip:
                    alert = ConversationAlert(title: "Agente", message: "\(name) quedó omitido en este chat.")
                case .activate, .resume:
                    alert = ConversationAlert(title: "Agente", message: "\(name) volvió a atender este chat.")
                case .takeOver:
                    alert = ConversationAlert(title: "Agente", message: "La conversación quedó en manos humanas.")
                case .clearSignal:
                    break
                }
            } catch {
                alert = ConversationAlert(
                    title: "Agente",
                    message: (error as? RistakAPIError)?.message ?? "No se pudo actualizar el agente."
                )
            }
        }
    }

    // MARK: - Etiquetas

    func fetchTags() async throws -> [ContactTag] {
        try await tagsService.fetchTags()
    }

    func addTag(_ tagIdOrName: String) async -> Bool {
        do {
            _ = try await tagsService.addTag(tagIdOrName, toContact: contactID)
            alert = ConversationAlert(title: "Etiqueta", message: "Etiqueta agregada al contacto.")
            return true
        } catch {
            alert = ConversationAlert(
                title: "Etiqueta",
                message: (error as? RistakAPIError)?.message ?? "No se pudo agregar la etiqueta."
            )
            return false
        }
    }
}

private extension RistakAPIError {
    var deniesThreadAccess: Bool {
        isUnauthorized || isAccessDenied || kind == .adminRequired
            || kind == .licenseBlocked || kind == .featureUnavailable
    }

    var allowsThreadRecovery: Bool {
        kind == .network || kind == .starting || kind == .rateLimited
            || kind == .notConfigured || kind == .server || kind == .decoding
    }
}
