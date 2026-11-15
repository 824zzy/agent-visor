import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ProviderEnvironment } from "./environment.js";
import { isRecord } from "./shared.js";

const editorKey = "memento/workbench.parts.editor";

export type CursorClaudeTab = {
  workspace: string;
  group: number;
  index: number;
  count: number;
  title: string;
  windowFrame?: { x: number; y: number; width: number; height: number };
};

/** Match the exact serialized Claude webview by session ID. Titles alone are not identity. */
export async function cursorClaudeTab(environment: ProviderEnvironment, cwd: string, sessionId: string):
  Promise<CursorClaudeTab | undefined> {
  const root = path.join(environment.home, "Library/Application Support/Cursor/User/workspaceStorage");
  const workspaces: Array<{ directory: string; workspace: string }> = [];
  const directories = await environment.directory(root);
  if (directories.length > 512) return undefined;
  for (const directory of directories) {
    if (!/^[a-zA-Z0-9_-]+$/.test(directory)) continue;
    const folder = path.join(root, directory);
    const metadata = json(await environment.read(path.join(folder, "workspace.json"), 16 * 1024));
    const workspace = isRecord(metadata) ? folderPath(metadata.folder) : undefined;
    if (workspace && workspace !== "/" && (cwd === workspace || cwd.startsWith(workspace + "/"))) {
      workspaces.push({ directory: folder, workspace });
    }
  }
  const matches: CursorClaudeTab[] = [];
  if (workspaces.length > 8) return undefined;
  const longest = Math.max(0, ...workspaces.map(({ workspace }) => workspace.length));
  // A more specific folder owns the conversation. Historical databases for
  // ancestor folders may be unavailable and cannot bind this window.
  for (const { directory, workspace } of workspaces.filter(item => item.workspace.length === longest)) {
    const rows = await environment.sqlite(path.join(directory, "state.vscdb"),
      `SELECT value FROM ItemTable WHERE key = '${editorKey}' AND length(value) <= 1048576`).catch(() => undefined);
    if (!rows || rows.length > 1) return undefined;
    const state = json(isRecord(rows[0]) ? rows[0].value : undefined);
    const editor = isRecord(state) ? state["editorpart.state"] : undefined;
    const grid = isRecord(editor) ? editor.serializedGrid : undefined;
    if (!isRecord(grid)) continue;
    let group = 0;
    let budget = 128;
    function visit(node: unknown): boolean {
      if (--budget < 0 || !isRecord(node)) return false;
      if (node.type === "branch" && Array.isArray(node.data)) return node.data.every(visit);
      if (node.type !== "leaf" || ++group > 32
        || !isRecord(node.data) || !Array.isArray(node.data.editors) || node.data.editors.length > 128) return false;
      const editors = node.data.editors;
      editors.forEach((entry, index) => {
        if (!isRecord(entry) || entry.id !== "workbench.editors.webviewInput") return;
        const tab = json(entry.value);
        if (!isRecord(tab) || tab.providedId !== "claudeVSCodePanel"
          || typeof tab.extensionId !== "string" || tab.extensionId.toLowerCase() !== "anthropic.claude-code") return;
        const state = json(tab.state);
        if (!isRecord(state) || state.sessionID !== sessionId) return;
        if (typeof tab.title === "string" && tab.title.trim() && tab.title.length <= 512) {
          matches.push({ workspace, group, index, count: editors.length, title: tab.title });
        }
      });
      return true;
    }
    if (!visit(grid.root)) return undefined;
  }
  const [tab] = matches;
  if (matches.length !== 1 || !tab) return undefined;
  // Cursor drops AXDocument when a Claude webview has focus. Its existing
  // window record supplies a second workspace binding for that case.
  const storage = json(await environment.read(path.resolve(root, "../globalStorage/storage.json"), 512 * 1024));
  const windowState = isRecord(storage) ? storage.windowsState : undefined;
  const opened = isRecord(windowState) && Array.isArray(windowState.openedWindows) ? windowState.openedWindows : [];
  const windows = opened.filter(window => isRecord(window) && folderPath(window.folder) === tab.workspace);
  if (windows.length > 1) return undefined;
  const window = windows[0];
  if (!isRecord(window) || !isRecord(window.uiState)) return tab;
  const { x, y, width, height } = window.uiState;
  if (typeof x !== "number" || typeof y !== "number" || typeof width !== "number" || typeof height !== "number"
    || ![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return tab;
  return { ...tab, windowFrame: { x, y, width, height } };
}

function folderPath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try { return path.normalize(fileURLToPath(value)).replace(/\/$/, "") || "/"; } catch { return undefined; }
}

function json(value: unknown): unknown {
  if (typeof value !== "string") return undefined;
  try { return JSON.parse(value); } catch { return undefined; }
}
