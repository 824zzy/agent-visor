import XCTest
@testable import AgentVisorCore

final class ClaudeTranscriptRecordIdentityTests: XCTestCase {
    func testDistinctJSONLRowsRemainDistinctWhenProviderMessageIDIsShared() {
        let providerMessageID = "msg_shared"

        let thinking = ClaudeTranscriptRecordIdentity.resolve(
            recordUUID: "row-thinking",
            providerMessageID: providerMessageID
        )
        let toolUse = ClaudeTranscriptRecordIdentity.resolve(
            recordUUID: "row-tool-use",
            providerMessageID: providerMessageID
        )

        XCTAssertEqual(thinking, "row-thinking")
        XCTAssertEqual(toolUse, "row-tool-use")
        XCTAssertNotEqual(thinking, toolUse)
    }

    func testProviderMessageIDIsNeverUsedWhenRecordUUIDIsMissing() {
        XCTAssertNil(ClaudeTranscriptRecordIdentity.resolve(
            recordUUID: nil,
            providerMessageID: "msg_shared"
        ))
        XCTAssertNil(ClaudeTranscriptRecordIdentity.resolve(
            recordUUID: "  ",
            providerMessageID: "msg_shared"
        ))
    }
}
