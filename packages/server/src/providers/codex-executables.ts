import path from "node:path";

/** Both desktop apps ship the same CLI, either nested or directly in Resources. */
export function codexBundleExecutables(contents: string): string[] {
  return [
    path.join(contents, "Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex"),
    path.join(contents, "Resources/codex"),
  ];
}

// Use fixed installation paths even when Electron starts without a shell PATH.
// A usage-only CODEX_BINARY override must never authorize session repair.
export const installedCodexBundleExecutables = [
  ...codexBundleExecutables("/Applications/ChatGPT.app/Contents"),
  ...codexBundleExecutables("/Applications/Codex.app/Contents"),
];
