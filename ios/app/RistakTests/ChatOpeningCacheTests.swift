import XCTest
@testable import Ristak

final class ChatOpeningCacheTests: XCTestCase {
    func testInboxBootstrapIdentityChangesWhenAccountOrAccessBecomesReady() {
        let unresolved = ChatBootstrapIdentity(namespace: nil, canReadChat: false)
        let accountReady = ChatBootstrapIdentity(
            namespace: "tenant.example|user-1",
            canReadChat: false
        )
        let accessReady = ChatBootstrapIdentity(
            namespace: "tenant.example|user-1",
            canReadChat: true
        )

        XCTAssertNotEqual(unresolved, accountReady)
        XCTAssertNotEqual(accountReady, accessReady)
    }

    @MainActor
    func testInboxPublishesItsCachedRowsDuringNamespaceSetup() throws {
        let cache = RistakSnapshotCache.shared
        cache.reset()
        defer { cache.reset() }

        cache.configure(namespace: "tenant-immediate.user-immediate")
        let namespace = try XCTUnwrap(cache.namespaceToken())
        let cachedRows = try JSONDecoder().decode([ChatContact].self, from: Data("""
        [{"id":"cached-contact","name":"Conversación guardada","messageCount":1}]
        """.utf8))
        XCTAssertTrue(ChatInboxDiskCache.save(cachedRows, ifCurrent: namespace))

        let viewModel = InboxViewModel()
        viewModel.updateNamespace("tenant-immediate|user-immediate")

        XCTAssertEqual(viewModel.rows.map(\.id), ["cached-contact"])
        XCTAssertTrue(viewModel.isShowingCachedData)
    }

    @MainActor
    func testThreadPublishesCachedMessagesWithoutWaitingForTheNetwork() async throws {
        let cache = RistakSnapshotCache.shared
        cache.reset()
        defer { cache.reset() }

        cache.configure(namespace: "tenant-thread.user-thread")
        let namespace = try XCTUnwrap(cache.namespaceToken())
        let permit = try XCTUnwrap(ChatThreadSnapshotCache.beginWrite(
            contactID: "thread",
            ifCurrent: namespace
        ))
        let message = ChatMessage(
            id: "saved-message",
            contactId: "thread",
            date: "2026-11-30T19:00:01.123Z",
            direction: .inbound,
            text: "Mensaje guardado",
            channel: "whatsapp"
        )
        let stored = await ChatThreadSnapshotCache.savePrepared(
            [message],
            contactID: "thread",
            flushToDisk: false,
            using: permit
        )
        XCTAssertTrue(stored)

        let thread = ConversationViewModel(contactID: "thread", seedContact: nil) { _ in }
        thread.restoreThreadCache(ifCurrent: namespace)

        XCTAssertEqual(thread.combinedMessages, [message])
        XCTAssertTrue(thread.isShowingCachedData)
        XCTAssertFalse(thread.hasLoadedOnce)
    }

    @MainActor
    func testThreadCannotOpenUsingTheCacheNamespaceOfAnEarlierSession() async throws {
        let cache = RistakSnapshotCache.shared
        cache.reset()
        defer { cache.reset() }

        cache.configure(namespace: "tenant-old.user-old")
        let oldNamespace = try XCTUnwrap(cache.namespaceToken())
        cache.configure(namespace: "tenant-new.user-new")
        let currentNamespace = try XCTUnwrap(cache.namespaceToken())
        let permit = try XCTUnwrap(ChatThreadSnapshotCache.beginWrite(
            contactID: "thread",
            ifCurrent: currentNamespace
        ))
        let message = ChatMessage(
            id: "new-session-message",
            contactId: "thread",
            date: "2026-11-30T19:00:01.123Z",
            direction: .inbound,
            text: "Copia de la cuenta nueva",
            channel: "whatsapp"
        )
        let stored = await ChatThreadSnapshotCache.savePrepared(
            [message],
            contactID: "thread",
            flushToDisk: false,
            using: permit
        )
        XCTAssertTrue(stored)

        let thread = ConversationViewModel(contactID: "thread", seedContact: nil) { _ in }
        thread.restoreThreadCache(ifCurrent: oldNamespace)

        XCTAssertTrue(thread.combinedMessages.isEmpty)
        XCTAssertFalse(thread.isShowingCachedData)

        thread.restoreThreadCache(ifCurrent: currentNamespace)
        XCTAssertEqual(thread.combinedMessages, [message])
    }
}
