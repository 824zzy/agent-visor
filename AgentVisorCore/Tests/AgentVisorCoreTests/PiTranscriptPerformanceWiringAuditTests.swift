import Foundation
import XCTest

final class PiTranscriptPerformanceWiringAuditTests: XCTestCase {
    func testPiTranscriptSummaryReaderUsesBoundedReads() throws {
        let root = repoRoot()
        let reader = try String(contentsOf: root
            .appendingPathComponent("AgentVisorCore/Sources/AgentVisorCore/PiTranscriptSummaryReader.swift"))

        XCTAssertTrue(reader.contains("JSONLHeadTailFileReader.read(path: path)"))
    }

    private func repoRoot() -> URL {
        URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
    }
}
