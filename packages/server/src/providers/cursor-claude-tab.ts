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

type Workspace = { directory: string; workspace: string };
type RestoredTab = { sessionId: string; tab: CursorClaudeTab };

function storageRoot(environment: ProviderEnvironment) {
  return path.join(environment.home, "Library/Application Support/Cursor/User/workspaceStorage");
}

async function workspaceDirectories(environment: ProviderEnvironment, includes: (workspace: string) => boolean) {
  const root = storageRoot(environment);
  const workspaces: Workspace[] = [];
  const directories = await environment.directory(root);
  if (directories.length > 512) return [];
  for (const directory of directories) {
    if (!/^[a-zA-Z0-9_-]+$/.test(directory)) continue;
    const folder = path.join(root, directory);
    const metadata = json(await environment.read(path.join(folder, "workspace.json"), 16 * 1024));
    const workspace = isRecord(metadata) ? folderPath(metadata.folder) : undefined;
    if (workspace && workspace !== "/" && includes(workspace)) workspaces.push({ directory: folder, workspace });
  }
  return workspaces;
}

async function readTabs(environment: ProviderEnvironment, { directory, workspace }: Workspace): Promise<RestoredTab[] | undefined> {
  const rows = await environment.sqlite(path.join(directory, "state.vscdb"),
    `SELECT value FROM ItemTable WHERE key = '${editorKey}' AND length(value) <= 1048576`).catch(() => undefined);
  if (!rows || rows.length > 1) return undefined;
  const state = json(isRecord(rows[0]) ? rows[0].value : undefined);
  const editor = isRecord(state) ? state["editorpart.state"] : undefined;
  const grid = isRecord(editor) ? editor.serializedGrid : undefined;
  if (!isRecord(grid)) return [];
  const matches: RestoredTab[] = [];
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
      if (!isRecord(state) || typeof state.sessionID !== "string"
        || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(state.sessionID)) return;
      if (typeof tab.title === "string" && tab.title.trim() && tab.title.length <= 512) {
        matches.push({ sessionId: state.sessionID.toLowerCase(), tab: { workspace, group, index, count: editors.length, title: tab.title } });
      }
    });
    return true;
  }
  if (!visit(grid.root)) return undefined;
  return matches;
}

async function openedWindows(environment: ProviderEnvironment) {
  const storage = json(await environment.read(path.resolve(storageRoot(environment), "../globalStorage/storage.json"), 512 * 1024));
  const state = isRecord(storage) ? storage.windowsState : undefined;
  if (!isRecord(state) || !Array.isArray(state.openedWindows)) return [];
  const windows = state.openedWindows.length ? state.openedWindows : [state.lastActiveWindow];
  return windows.filter(isRecord);
}

function withWindowFrame(tab: CursorClaudeTab, window?: Record<string, unknown>): CursorClaudeTab {
  if (!window || !isRecord(window.uiState)) return tab;
  const { x, y, width, height } = window.uiState;
  if (typeof x !== "number" || typeof y !== "number" || typeof width !== "number" || typeof height !== "number"
    || ![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return tab;
  return { ...tab, windowFrame: { x, y, width, height } };
}

/** Worker-backed lookup may also bind a more specific workspace than its parent. */
export async function cursorClaudeTab(environment: ProviderEnvironment, cwd: string, sessionId: string): Promise<CursorClaudeTab | undefined> {
  const workspaces = await workspaceDirectories(environment, workspace => cwd === workspace || cwd.startsWith(workspace + "/"));
  if (workspaces.length > 8) return undefined;
  const longest = Math.max(0, ...workspaces.map(({ workspace }) => workspace.length));
  const matches: CursorClaudeTab[] = [];
  for (const workspace of workspaces.filter(item => item.workspace.length === longest)) {
    const tabs = await readTabs(environment, workspace);
    if (!tabs) return undefined;
    matches.push(...tabs.filter(row => row.sessionId === sessionId.toLowerCase()).map(row => row.tab));
  }
  const [tab] = matches;
  if (!tab || matches.length !== 1) return undefined;
  const windows = (await openedWindows(environment)).filter(window => folderPath(window.folder) === tab.workspace);
  return windows.length > 1 ? undefined : withWindowFrame(tab, windows[0]);
}

/** Only restored windows participate. Other workspace databases are historical. */
export async function restoredCursorClaudeTabs(environment: ProviderEnvironment): Promise<RestoredTab[]> {
  const windows = await openedWindows(environment);
  if (!windows.length) return [];
  const byFolder = new Map<string, Record<string, unknown> | undefined>();
  for (const window of windows) {
    const folder = folderPath(window.folder);
    if (folder) byFolder.set(folder, byFolder.has(folder) ? undefined : window);
  }
  const workspaces = await workspaceDirectories(environment, workspace => !!byFolder.get(workspace));
  const matches = new Map<string, RestoredTab | undefined>();
  const databasesByFolder = new Map<string, Workspace | undefined>();
  for (const workspace of workspaces) {
    databasesByFolder.set(workspace.workspace, databasesByFolder.has(workspace.workspace) ? undefined : workspace);
  }
  for (const workspace of databasesByFolder.values()) {
    if (!workspace) continue;
    for (const row of await readTabs(environment, workspace) ?? []) {
      matches.set(row.sessionId, matches.has(row.sessionId) ? undefined
        : { sessionId: row.sessionId, tab: withWindowFrame(row.tab, byFolder.get(workspace.workspace)) });
    }
  }
  return [...matches.values()].filter((row): row is RestoredTab => row !== undefined);
}

function folderPath(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try { return path.normalize(fileURLToPath(value)).replace(/\/$/, "") || "/"; } catch { return undefined; }
}

function json(value: unknown): unknown {
  if (typeof value !== "string") return undefined;
  try { return JSON.parse(value); } catch { return undefined; }
}
