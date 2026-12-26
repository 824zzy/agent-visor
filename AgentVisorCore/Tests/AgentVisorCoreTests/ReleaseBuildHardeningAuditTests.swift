import Foundation
import XCTest

final class ReleaseBuildHardeningAuditTests: XCTestCase {
    func testReleaseBuildVerifiesTheDistributedBundle() throws {
        let root = repoRoot(from: URL(fileURLWithPath: #filePath))
        let buildScript = try source(
            at: root.appendingPathComponent("scripts/build.sh")
        )
        let verifierURL = root.appendingPathComponent("scripts/test-release-bundle.sh")
        guard FileManager.default.fileExists(atPath: verifierURL.path) else {
            XCTFail("Release packaging needs a final-artifact verifier.")
            return
        }
        let verifier = try source(at: verifierURL)

        XCTAssertTrue(buildScript.contains("test-release-bundle.sh"))
        XCTAssertTrue(verifier.contains("codesign --verify --deep --strict"))
        XCTAssertTrue(verifier.contains("com.apple.security.get-task-allow"))
        XCTAssertTrue(verifier.contains("Contents/Helpers/AgentVisorDevCodexRuntime"))
        XCTAssertTrue(verifier.contains("Contents/Library/LaunchAgents"))
    }

    func testReleasePublicationReverifiesTheAppBeforeArchiving() throws {
        let root = repoRoot(from: URL(fileURLWithPath: #filePath))
        let releaseScript = try source(
            at: root.appendingPathComponent("scripts/create-release.sh")
        )
        let candidateVerifier = try source(
            at: root.appendingPathComponent("scripts/validate-release-candidate.sh")
        )

        XCTAssertTrue(
            releaseScript.contains("\"$SCRIPT_DIR/validate-release-candidate.sh\""),
            "Publishing must run the complete release-candidate gate before archiving."
        )
        XCTAssertTrue(
            candidateVerifier.contains("test-release-bundle.sh"),
            "Publishing must reject an app that changed after scripts/build.sh completed."
        )
        XCTAssertTrue(
            candidateVerifier.contains("verify-stable-release-signature.sh")
        )
        XCTAssertTrue(
            candidateVerifier.contains("verify-notarized-release.sh")
        )
        XCTAssertFalse(
            releaseScript.contains("test-homebrew-resign.sh"),
            "Publishing must never replace the distributed release signature."
        )
        XCTAssertTrue(
            releaseScript.contains("\"$SCRIPT_DIR/test-release-archive.sh\" \"$ZIP_PATH\""),
            "Publishing must verify the exact archive that users will download."
        )
    }

    func testReleaseArchiveVerifierRejectsMetadataJunkAndChecksTheExtractedApp() throws {
        let root = repoRoot(from: URL(fileURLWithPath: #filePath))
        let verifierURL = root.appendingPathComponent("scripts/test-release-archive.sh")
        guard FileManager.default.fileExists(atPath: verifierURL.path) else {
            XCTFail("Release publication needs a final archive verifier.")
            return
        }
        let verifier = try source(at: verifierURL)

        XCTAssertTrue(verifier.contains("__MACOSX"))
        XCTAssertTrue(verifier.contains(".DS_Store"))
        XCTAssertTrue(verifier.contains("test-release-bundle.sh"))
        XCTAssertTrue(verifier.contains("release_distribution_mode"))
        XCTAssertTrue(verifier.contains("test-homebrew-resign.sh"))
        XCTAssertTrue(verifier.contains("verify-stable-release-signature.sh"))
        XCTAssertTrue(verifier.contains("verify-notarized-release.sh"))
    }

    func testCIRunsCoreTestsAndReleasePackaging() throws {
        let root = repoRoot(from: URL(fileURLWithPath: #filePath))
        let workflowURL = root.appendingPathComponent(".github/workflows/ci.yml")
        guard FileManager.default.fileExists(atPath: workflowURL.path) else {
            XCTFail("The release snapshot needs a repeatable CI gate.")
            return
        }
        let workflow = try source(at: workflowURL)

        XCTAssertTrue(workflow.contains("runs-on: macos-15"))
        XCTAssertTrue(
            workflow.contains(
                "DEVELOPER_DIR: /Applications/Xcode_26.2.app/Contents/Developer"
            ),
            "CI must use the same Xcode release toolchain as the validated local build."
        )
        XCTAssertTrue(workflow.contains("swift test --package-path AgentVisorCore"))
        XCTAssertTrue(workflow.contains("brew style Casks/agent-visor.rb"))
        XCTAssertTrue(
            workflow.contains(
                "AV_RELEASE_DERIVED=\"$RUNNER_TEMP/av-release-build\" scripts/build.sh"
            ),
            "Runner-specific paths must be resolved inside a step, where RUNNER_TEMP is available."
        )
        XCTAssertFalse(
            workflow.contains("${{ runner.temp }}"),
            "The runner context is unavailable in job-level env and invalidates the workflow."
        )
    }

    func testReleaseAndKeyGenerationUseTheSamePinnedSparkleTools() throws {
        let root = repoRoot(from: URL(fileURLWithPath: #filePath))
        for script in ["build", "create-release", "generate-keys"] {
            let content = try source(at: root.appendingPathComponent("scripts/\(script).sh"))
            XCTAssertTrue(content.contains("sparkle-tool.sh"))
            XCTAssertFalse(content.contains("SourcePackages"))
        }
        let tools = try source(at: root.appendingPathComponent("scripts/sparkle-tool.sh"))
        XCTAssertTrue(tools.contains("version=2.9.0"))
        XCTAssertTrue(tools.contains("checksum=44a0d5a00d5bfb6c2ad1755a92b694d948876d61ad44f35a0119eb0e7ace4b65"))
    }

    func testHomebrewMetadataDescribesTheNavigationProduct() throws {
        let root = repoRoot(from: URL(fileURLWithPath: #filePath))
        let signingConfig = try source(
            at: root.appendingPathComponent("config/release-signing.env")
        )
        for name in ["agent-visor.rb"] {
            let cask = try source(at: root.appendingPathComponent("Casks/\(name)"))
            XCTAssertTrue(
                cask.contains(
                    "desc \"Monitor and return to coding-agent sessions from the menu bar\""
                )
            )
            XCTAssertFalse(
                cask.contains("One window for every coding agent"),
                "Release metadata must not promise the retired chat-first product."
            )
            XCTAssertTrue(
                cask.contains("depends_on arch: :arm64"),
                "Homebrew must not offer the arm64-only app to Intel Macs."
            )
            XCTAssertTrue(
                cask.contains("com.apple.quarantine"),
                "The no-Developer-ID distribution still needs Homebrew quarantine recovery."
            )
            if cask.contains("version \"2.4.7\"") {
                XCTAssertTrue(
                    signingConfig.contains("AGENT_VISOR_ADHOC_BRIDGE_VERSION=\"2.4.7\"")
                )
                XCTAssertTrue(cask.contains("/usr/bin/codesign"))
                XCTAssertTrue(cask.contains("--preserve-metadata=entitlements,flags"))
            } else {
                XCTAssertFalse(
                    cask.contains("/usr/bin/codesign"),
                    "Homebrew must preserve the pinned self-signed release identity."
                )
            }
        }
    }

    func testCredentialFreeBuildExercisesTheHistoricalAdHocInstallPath() throws {
        let root = repoRoot(from: URL(fileURLWithPath: #filePath))
        let buildScript = try source(at: root.appendingPathComponent("scripts/build.sh"))
        let verifierURL = root.appendingPathComponent("scripts/test-homebrew-resign.sh")
        guard FileManager.default.fileExists(atPath: verifierURL.path) else {
            XCTFail("Local and CI verification must cover the historical ad-hoc install path.")
            return
        }
        let verifier = try source(at: verifierURL)

        XCTAssertTrue(buildScript.contains("test-homebrew-resign.sh"))
        XCTAssertTrue(verifier.contains("--preserve-metadata=entitlements,flags"))
        XCTAssertTrue(verifier.contains("com.apple.security.cs.disable-library-validation"))
        XCTAssertTrue(verifier.contains("com.apple.security.get-task-allow"))
    }

    func testReleaseVerifierChecksSupportedPlatformAndRuntime() throws {
        let root = repoRoot(from: URL(fileURLWithPath: #filePath))
        let verifier = try source(
            at: root.appendingPathComponent("scripts/test-release-bundle.sh")
        )
        let releaseConfig = try source(
            at: root.appendingPathComponent("config/release-version.env")
        )

        XCTAssertTrue(verifier.contains("LSMinimumSystemVersion"))
        XCTAssertTrue(
            releaseConfig.contains("AGENT_VISOR_MIN_MACOS="),
            "The platform floor must come from the canonical release configuration."
        )
        XCTAssertTrue(
            verifier.contains("release_load_version_config \"$PROJECT_DIR\""),
            "The release verifier must load the canonical release configuration."
        )
        XCTAssertTrue(
            verifier.contains("LSMinimumSystemVersion \"$AGENT_VISOR_MIN_MACOS\""),
            "The release verifier must compare the bundle floor with the configured value."
        )
        XCTAssertTrue(verifier.contains("file \"$EXECUTABLE\""))
        XCTAssertTrue(verifier.contains("Mach-O 64-bit executable arm64"))
        XCTAssertTrue(verifier.contains("flags=.*runtime"))
    }

    func testAutomationPermissionCopyMatchesOriginalFirstNavigation() throws {
        let root = repoRoot(from: URL(fileURLWithPath: #filePath))
        let info = try source(at: root.appendingPathComponent("config/release-version.env"))

        XCTAssertTrue(
            info.contains(
                "Agent Visor uses automation to open the agent session you choose in its owning app or terminal."
            )
        )
        XCTAssertFalse(info.contains("when you click a session in the sidebar"))
    }

    func testReleaseSigningRejectsExposedPrivateKeys() throws {
        let root = repoRoot(from: URL(fileURLWithPath: #filePath))
        let releaseScript = try source(
            at: root.appendingPathComponent("scripts/create-release.sh")
        )

        XCTAssertTrue(releaseScript.contains("require_private_key_security"))
        XCTAssertTrue(releaseScript.contains("stat -f '%Lp'"))
        XCTAssertTrue(releaseScript.contains("key_mode_value & 077"))
        XCTAssertTrue(releaseScript.contains("chmod 600"))
    }

    func testSparkleKeyGenerationUsesTheAgentVisorAccount() throws {
        let root = repoRoot(from: URL(fileURLWithPath: #filePath))
        let keyScript = try source(
            at: root.appendingPathComponent("scripts/generate-keys.sh")
        )
        let info = try source(
            at: root.appendingPathComponent("config/release-signing.env")
        )

        XCTAssertTrue(
            keyScript.contains("KEY_ACCOUNT=\"com.824zzy.AgentVisor\""),
            "The clean app identity must not reuse another product's default Sparkle key."
        )
        XCTAssertGreaterThanOrEqual(
            keyScript.components(separatedBy: "--account \"$KEY_ACCOUNT\"").count - 1,
            2,
            "Both key generation and private-key export must use the app-specific account."
        )
        XCTAssertTrue(
            keyScript.contains("sparkle-tool.sh"),
            "Local key generation must use the same pinned tools as release signing."
        )
        XCTAssertTrue(
            info.contains("qgVbB+rSiMGsCFha7UmnjyfkOm9f0lnlq7aQHC8WuEs="),
            "Shipped Swift clients require this public update key."
        )
        XCTAssertTrue(
            keyScript.contains("chmod 600 \"$KEYS_DIR/eddsa_private_key\""),
            "Exported update keys must be private before any release tooling reads them."
        )
    }

    func testDebugSigningKeyIsScopedToCodeSigning() throws {
        let root = repoRoot(from: URL(fileURLWithPath: #filePath))
        let setupScript = try source(
            at: root.appendingPathComponent("scripts/dev-sign-setup.sh")
        )

        XCTAssertFalse(
            setupScript.contains("\n    -A \\"),
            "The debug private key must not be available to every application."
        )
        XCTAssertTrue(setupScript.contains("-T /usr/bin/codesign"))
        XCTAssertTrue(
            setupScript.contains(
                "security add-trusted-cert -r trustRoot -p codeSign"
            ),
            "The self-signed certificate trust must be constrained to code signing."
        )
    }

    private func source(at url: URL) throws -> String {
        try String(contentsOf: url)
    }

    private func repoRoot(from testFile: URL) -> URL {
        testFile
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
    }
}
