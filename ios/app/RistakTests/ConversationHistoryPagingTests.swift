import XCTest
@testable import Ristak

final class ConversationHistoryPagingTests: XCTestCase {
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
