import Foundation
import XCTest
@testable import AgentVisorCore

final class PiTtyBackfillWiringAuditTests: XCTestCase {
    func testBackfillPolicyNormalizesSuccessfulProcessReadAndFailsClosed() {
        // The app-side resolver deliberately keeps process execution behind
        // ProcessExecutor. The Core contract is the observable boundary: a
        // successful bounded local read yields one normalized TTY, while a
        // timeout, non-zero exit, empty response, or malformed response is
        // indistinguishable from no identity evidence.
        XCTAssertEqual(
            PiTtyBackfillPolicy.tty(from: " ttys012\n", succeeded: true),
            "ttys012"
        )

        let failedReads: [(String?, Bool)] = [
            (" ttys012\n", false),
            (nil, true),
            ("", true),
            ("??\n", true),
        ]
        for (output, succeeded) in failedReads {
            XCTAssertNil(
                PiTtyBackfillPolicy.tty(from: output, succeeded: succeeded),
                "A failed or unparseable local process read must fail closed."
            )
        }

        // Pi backfill is a local identity probe, not an unbounded action.
        XCTAssertGreaterThan(SubprocessDeadlinePolicy.localRead, 0)
        XCTAssertLessThanOrEqual(SubprocessDeadlinePolicy.localRead, 10)
    }
}
