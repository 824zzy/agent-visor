import Foundation
import XCTest

final class PiRebootRestorationWiringAuditTests: XCTestCase {
    /// An exact SessionStart is the one hook event allowed to set the phase of a
    /// row whose phase is otherwise read from the transcript. The store must read
    /// that from the named evidence, not from its own agent-and-event test, and it
    /// must read it once: the same evidence decides resurrection.
    func testSnapshotLoadSanitizesAndPersistsBeforeReturning() throws {
        let root = repoRoot()
        let store = try String(contentsOf: root.appendingPathComponent(
            "AgentVisorCore/Sources/AgentVisorCore/PiRestorationSnapshotStore.swift"
        ))
        guard let functionStart = store.range(of: "public func load() throws")?.lowerBound,
              let functionEnd = store.range(
                of: "public func save(",
                range: functionStart..<store.endIndex
              )?.lowerBound else {
            return XCTFail("Expected snapshot load implementation")
        }
        let implementation = store[functionStart..<functionEnd]
        guard let schemaCheck = implementation.range(of: "snapshot.schemaVersion ==")?.lowerBound,
              let bootIDValidation = implementation.range(
                of: "MacBootIdentity.canonicalize(snapshot.bootID)",
                range: schemaCheck..<implementation.endIndex
              )?.lowerBound,
              let invalidBootIDRemoval = implementation.range(
                of: "try remove()",
                range: bootIDValidation..<implementation.endIndex
              )?.lowerBound,
              let sanitize = implementation.range(
                of: "PiRestorationSessionFilePolicy.sanitizing(authorized)",
                range: invalidBootIDRemoval..<implementation.endIndex
              )?.lowerBound,
              let conditionalSave = implementation.range(
                of: "if sanitized != snapshot",
                range: sanitize..<implementation.endIndex
              )?.lowerBound,
              let save = implementation.range(
                of: "try save(sanitized)",
                range: conditionalSave..<implementation.endIndex
              )?.lowerBound,
              let returned = implementation.range(
                of: "return sanitized",
                range: save..<implementation.endIndex
              )?.lowerBound else {
            return XCTFail("Expected schema check -> sanitize -> save -> return ordering")
        }

        XCTAssertLessThan(schemaCheck, bootIDValidation)
        XCTAssertLessThan(bootIDValidation, invalidBootIDRemoval)
        XCTAssertLessThan(invalidBootIDRemoval, sanitize)
        XCTAssertLessThan(sanitize, conditionalSave)
        XCTAssertLessThan(conditionalSave, save)
        XCTAssertLessThan(save, returned)
        XCTAssertFalse(implementation.contains("return snapshot"))
    }

    func testBootIdentityUsesBootSessionUUIDAndNeverTimestampApproximation() throws {
        let root = repoRoot()
        let identity = try String(contentsOf: root.appendingPathComponent(
            "AgentVisorCore/Sources/AgentVisorCore/MacBootIdentity.swift"
        ))

        XCTAssertTrue(identity.contains("let name = \"kern.bootsessionuuid\""))
        XCTAssertTrue(identity.contains("sysctlbyname(name, nil, &size, nil, 0)"))
        XCTAssertTrue(identity.contains("withUnsafeMutableBytes"))
        XCTAssertTrue(identity.contains("UUID(uuidString: rawValue)"))
        XCTAssertTrue(identity.contains("return canonicalize(rawValue)"))
        XCTAssertFalse(identity.contains("kern.boottime"))
        XCTAssertFalse(identity.contains("systemUptime"))
        XCTAssertFalse(identity.contains("Date().timeIntervalSince1970"))
    }

    private func repoRoot() -> URL {
        URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
    }
}
