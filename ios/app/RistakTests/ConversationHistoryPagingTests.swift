import XCTest
@testable import Ristak

final class ConversationHistoryPagingTests: XCTestCase {
    @MainActor
    func testUpdatesDuringDecelerationArePresentedTogetherAfterTheGesture() {
        let thread = ConversationViewModel(contactID: "history", seedContact: nil) { _ in }
        let first = ChatMessage(id: "a", contactId: "history", date: "2026-11-30T19:00:00Z",
                                direction: .inbound, text: "Primero", channel: "whatsapp")
        var older = first
        older.id = "older"
        older.date = "2026-11-30T18:00:00Z"
        var incoming = first
        incoming.id = "b"
        incoming.date = "2026-11-30T20:00:00Z"
        thread.applyRecentPage(.init(
            events: [], messages: [first], writePermit: nil, verifiedEmpty: false
        ), reset: true)
        let visible = thread.timeline
        var changes = 0
        thread.willChangeTimeline = { [weak thread] next in
            XCTAssertEqual(thread?.timeline, visible)
            XCTAssertTrue(next.contains { $0.id == "older" })
            XCTAssertTrue(next.contains { $0.id == "b" })
            changes += 1
        }
        thread.setTimelineScrolling(true)
        XCTAssertTrue(thread.applyOlderPage([older], contexts: [:]))
        thread.applyRecentPage(.init(
            events: [], messages: [incoming], writePermit: nil, verifiedEmpty: false
        ), reset: false)
        XCTAssertEqual(thread.serverMessages.count, 3)
        XCTAssertEqual(thread.timeline, visible)
        XCTAssertEqual(changes, 0)
        thread.setTimelineScrolling(false)
        thread.setTimelineScrolling(false)
        XCTAssertEqual(changes, 1)
        XCTAssertTrue(thread.timeline.contains { $0.id == "b" })
    }

    @MainActor
    func testShiftedFreshPageKeepsOnlyTheCachedPrefixOutsideItsWindow() async throws {
        let cache = RistakSnapshotCache.shared
        cache.reset()
        defer { cache.reset() }
        cache.configure(namespace: "test-shifted-window")
        let permit = try XCTUnwrap(ChatThreadSnapshotCache.beginWrite(contactID: "history"))
        let messages = (0...3).map { index in
            ChatMessage(id: "m\(index)", contactId: "history", date: "2026-11-30T19:00:0\(index)Z",
                        direction: .inbound, text: "Fila \(index)", channel: "whatsapp")
        }
        let saved = await ChatThreadSnapshotCache.savePrepared(
            Array(messages.prefix(3)), contactID: "history", flushToDisk: false, using: permit
        )
        XCTAssertTrue(saved)
        let thread = ConversationViewModel(contactID: "history", seedContact: nil) { _ in }
        thread.restoreThreadCache(ifCurrent: cache.namespaceToken())
        let event = try XCTUnwrap(decode("""
        [{"type":"whatsapp_message","date":"2026-11-30T19:00:01Z","cursorKey":"whatsapp_api:m1"}]
        """).first)
        thread.applyRecentPage(.init(
            events: Array(repeating: event, count: JourneyService.defaultMessageLimit),
            messages: [messages[1], messages[3]], writePermit: nil, verifiedEmpty: false
        ), reset: true)
        XCTAssertEqual(thread.serverMessages.map(\.id), ["m0", "m1", "m3"])
        var corrected = messages[0]
        corrected.text = "Versión confirmada"
        XCTAssertFalse(thread.applyOlderPage([corrected], contexts: [:]))
        XCTAssertEqual(thread.serverMessages.first?.text, corrected.text)
        thread.applyRecentPage(.init(
            events: [], messages: [], writePermit: nil, verifiedEmpty: true
        ), reset: false)
        XCTAssertTrue(thread.serverMessages.isEmpty)
        XCTAssertFalse(thread.hasOlderMessages)
        thread.restoreThreadCache(ifCurrent: cache.namespaceToken())
        thread.applyRecentPage(.init(
            events: Array(repeating: event, count: JourneyService.defaultMessageLimit),
            messages: [messages[1], messages[3]], writePermit: nil, verifiedEmpty: false
        ), reset: true)
        XCTAssertFalse(thread.applyOlderPage([], contexts: [:]))
        XCTAssertEqual(thread.serverMessages.map(\.id), ["m1", "m3"])
        XCTAssertFalse(thread.hasOlderMessages)
    }

    @MainActor
    func testProgressUsesMessageIDsAndOnlyRecentPagesCanUpdateTheSnapshot() async throws {
        let cache = RistakSnapshotCache.shared
        cache.reset()
        defer { cache.reset() }
        cache.configure(namespace: "test-history-merge")
        let thread = ConversationViewModel(contactID: "history", seedContact: nil) { _ in }
        let latest = ChatMessage(id: "latest", contactId: "history", date: "2026-11-30T19:00:00Z",
                                 direction: .inbound, text: "Último", channel: "whatsapp")
        var older = latest
        older.id = "older"
        older.date = "2026-11-30T18:00:00Z"
        older.text = "Anterior"
        var reaction = older
        reaction.id = "reaction"
        reaction.messageType = "reaction"
        reaction.reactionTargetMessageId = "older"
        reaction.reactionEmoji = "👍"

        thread.applyRecentPage(.init(
            events: [], messages: [latest], writePermit: nil, verifiedEmpty: false
        ), reset: true)
        let recentPermit = try XCTUnwrap(ChatThreadSnapshotCache.beginWrite(contactID: "history"))
        // El primer elemento de la búsqueda no cambia al añadir la página.
        thread.searchQuery = "Último"
        XCTAssertTrue(thread.applyOlderPage([older], contexts: [:]))
        XCTAssertFalse(thread.applyOlderPage([older], contexts: [:]))
        XCTAssertFalse(thread.applyOlderPage([reaction], contexts: [:]))
        XCTAssertEqual(thread.combinedMessages.map(\.id), ["older", "latest"])
        XCTAssertEqual(thread.combinedMessages.first?.reactions.first?.emoji, "👍")
        XCTAssertEqual(thread.localSendSignal, 0)
        let committed = await ChatThreadSnapshotCache.savePrepared(
            [latest], contactID: "history", flushToDisk: false, using: recentPermit
        )
        XCTAssertTrue(committed)
        XCTAssertEqual(ChatThreadSnapshotCache.load(contactID: "history"), [latest])
    }

    func testRawReactionDefinesBoundaryAndKeepsServerTimestampPrecision() throws {
        let events = try decode("""
        [
          {"type":"whatsapp_message","date":"2026-11-30T19:00:01.123Z",
           "cursorDate":"2026-11-30 19:00:01.123401+00","cursorKey":"whatsapp_api:one",
           "data":{"message_type":"reaction"}},
          {"type":"meta_message","date":"2026-11-30T19:00:01.123Z",
           "cursorDate":"2026-11-30 19:00:01.123402+00","cursorKey":"meta_social:two"}
        ]
        """)

        XCTAssertEqual(
            JourneyService.nextHistoryCursor(in: events, limit: 2),
            JourneyService.ConversationCursor(
                date: "2026-11-30 19:00:01.123401+00",
                key: "whatsapp_api:one"
            )
        )
    }

    func testHistoryCanAdvanceWithinTheSameTimestamp() throws {
        let events = try decode("""
        [{"type":"email_message","date":"2026-11-30T19:00:01.123Z","cursorKey":"email:one"}]
        """)
        let previous = JourneyService.ConversationCursor(
            date: "2026-11-30T19:00:01.123Z", key: "email:two"
        )
        let next = JourneyService.ConversationCursor(
            date: "2026-11-30T19:00:01.123Z", key: "email:one"
        )

        XCTAssertEqual(JourneyService.nextHistoryCursor(in: events, limit: 1, preceding: previous), next)
        XCTAssertNil(JourneyService.nextHistoryCursor(in: events, limit: 1, preceding: next))
        XCTAssertNil(JourneyService.nextHistoryCursor(in: events, limit: 2))
    }

    func testLegacyPageCanUseTheOriginalDateWithoutKey() throws {
        let events = try decode("""
        [{"type":"whatsapp_message","date":"2026-11-30T19:00:01.123Z"}]
        """)

        XCTAssertEqual(
            JourneyService.nextHistoryCursor(in: events, limit: 1),
            JourneyService.ConversationCursor(date: "2026-11-30T19:00:01.123Z", key: nil)
        )
    }

    private func decode(_ json: String) throws -> [JourneyEvent] {
        try JSONDecoder().decode([JourneyEvent].self, from: Data(json.utf8))
    }
}
