import CoreGraphics
import XCTest
@testable import AgentVisorNativeHelper

final class NativeStatusItemReaderTests: XCTestCase {
    private let icon = CGRect(x: 1795, y: 2, width: 154, height: 24)

    func testAccessoryLaunchWithoutNotificationFindsLateIconBeforeFullScan() {
        var cache = NativeStatusItemReader.OwnerCache()
        XCTAssertEqual(cache.refresh(running: [1], now: 0) { _ in [] }, [])
        // App 2 appears in the process list before it installs its icon.
        XCTAssertEqual(cache.refresh(running: [1, 2], now: 1) { pid in
            XCTAssertEqual(pid, 2)
            return []
        }, [])
        XCTAssertEqual(cache.refresh(running: [1, 2], now: 2) { pid in
            XCTAssertEqual(pid, 2)
            return [icon]
        }, [icon])
        XCTAssertEqual(cache.refresh(running: [1], now: 2.5) { _ in
            XCTFail("A closed owner should be dropped without a read")
            return nil
        }, [])
    }

    func testBusyOwnerKeepsBoundaryUntilAnEmptyReadingConfirmsRemoval() {
        var cache = NativeStatusItemReader.OwnerCache()
        XCTAssertEqual(cache.refresh(running: [1], now: 0) { _ in [icon] }, [icon])
        XCTAssertEqual(cache.refresh(running: [1], now: 1) { _ in nil }, [icon])
        XCTAssertEqual(cache.refresh(running: [1], now: 15) { _ in nil }, [icon])
        XCTAssertEqual(cache.refresh(running: [1], now: 16) { _ in [] }, [])
    }

    func testDiscoveryStopsRetryingAndPeriodicScanFindsAnExistingAppsNewItem() {
        var cache = NativeStatusItemReader.OwnerCache()
        _ = cache.refresh(running: [], now: 0) { _ in [] }
        _ = cache.refresh(running: [1], now: 1) { _ in [] }
        XCTAssertEqual(cache.refresh(running: [1], now: 4) { _ in
            XCTFail("An app without icons should leave the fast scan after launch")
            return []
        }, [])
        XCTAssertEqual(cache.refresh(running: [1], now: 15) { _ in [icon] }, [icon])
    }
}
