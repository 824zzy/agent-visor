import { useCallback, useEffect, useRef, useState } from "react";
import {
  serverMessageSchema,
  type HistoryRepairSelection,
  type SessionHistoryPage,
} from "@agent-visor/protocol";
import {
  connectDaemon,
  type DaemonConnection,
  type DaemonConnectionHandlers,
} from "./daemon-connection";
import { daemonUrl } from "./use-session-snapshot";

const HISTORY_PAGE_LIMIT = 100;
/** Matches the daemon's get_session_history query bound; longer text is never sent. */
const HISTORY_QUERY_MAX = 512;
/** A request the daemon never answers must not hold every later search. */
export const HISTORY_REQUEST_TIMEOUT_MS = 10_000;

export type SessionHistoryState = {
  status: "loading" | "ready";
  page?: SessionHistoryPage;
  loadingMore: boolean;
  removingSessionID?: string;
  removeError?: string;
  repairingSessionID?: string;
  repairError?: string;
};

type HistoryConnector = (handlers: DaemonConnectionHandlers) => DaemonConnection;
type HistoryRequest = { cursor?: string; append: boolean; query: string };
type PendingHistoryRequest = HistoryRequest & { id: string; timer: ReturnType<typeof setTimeout> };
type HistoryListener = (state: SessionHistoryState) => void;

/**
 * Stateful public History client. It requests one bounded page at a time,
 * keeps search at the daemon boundary, and refreshes only when a live row
 * disappears from the current snapshot.
 */
export function createSessionHistoryController(
  onState: HistoryListener,
  connect: HistoryConnector = connectDaemon,
): {
  setQuery(query: string): void;
  refresh(): void;
  loadMore(): void;
  remove(sessionId: string): void;
  repair(sessionId: string, selection: HistoryRepairSelection | null): void;
  observeLiveSessionIDs(ids: readonly string[]): void;
  close(): void;
} {
  let connection: DaemonConnection | undefined;
  let connected = false;
  let closed = false;
  let query = "";
  let state: SessionHistoryState = { status: "loading", loadingMore: false };
  let pending: PendingHistoryRequest | undefined;
  let queued: HistoryRequest | undefined;
  let pendingRemoval: { id: string; sessionId: string } | undefined;
  let pendingRepair: { id: string; sessionId: string } | undefined;
  let previousLiveIDs: Set<string> | undefined;

  const publish = (next: SessionHistoryState): void => {
    state = next;
    onState(next);
  };

  const request = (socket: DaemonConnection, next: HistoryRequest): void => {
    if (closed) return;
    if (pending) {
      queued = next;
      return;
    }
    const id = `history-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    pending = { ...next, id, timer: setTimeout(() => expire(id), HISTORY_REQUEST_TIMEOUT_MS) };
    publish(next.append
      ? { ...state, loadingMore: true }
      : { status: "loading", page: state.page, loadingMore: false });
    const message = {
      type: "get_session_history" as const,
      id,
      ...(next.query ? { query: next.query } : {}),
      ...(next.cursor ? { cursor: next.cursor } : {}),
      limit: HISTORY_PAGE_LIMIT,
    };
    socket.send(JSON.stringify(message));
  };

  const remove = (sessionId: string): void => {
    if (closed || pendingRemoval || !sessionId) return;
    if (!connected || !connection) return;
    const id = `history-remove-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    pendingRemoval = { id, sessionId };
    publish({ ...state, removingSessionID: sessionId, removeError: undefined });
    connection.send(JSON.stringify({
      type: "remove_history_session" as const,
      id,
      sessionId,
    }));
  };

  const repair = (sessionId: string, selection: HistoryRepairSelection | null): void => {
    if (closed || pendingRepair || !sessionId) return;
    if (!connected || !connection) return;
    const id = `history-repair-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    pendingRepair = { id, sessionId };
    publish({ ...state, repairingSessionID: sessionId, repairError: undefined });
    connection.send(JSON.stringify({
      type: "repair_history_session" as const,
      id,
      sessionId,
      selection,
    }));
  };

  const requestCurrent = (next: HistoryRequest): void => {
    if (!connected || !connection) {
      queued = next;
      return;
    }
    request(connection, next);
  };

  const settle = (): PendingHistoryRequest | undefined => {
    const current = pending;
    if (current) clearTimeout(current.timer);
    pending = undefined;
    return current;
  };

  const runQueued = (): void => {
    const next = queued;
    queued = undefined;
    if (next) requestCurrent(next);
  };

  const expire = (id: string): void => {
    if (closed || pending?.id !== id) return;
    const current = settle()!;
    publish({ ...state, status: "ready", loadingMore: false });
    if (current.query !== query) requestCurrent({ query, append: false });
    else runQueued();
  };

  const handlePage = (page: SessionHistoryPage): void => {
    // A page for an expired or superseded request is not this request's answer.
    if (page.id !== undefined && page.id !== pending?.id) return;
    const current = settle();
    if (!current) return;
    if (current.query !== query) {
      requestCurrent({ query, append: false });
      return;
    }
    const previousPage = current.append ? state.page : undefined;
    const sessions = current.append && previousPage
      ? mergeHistoryRows(previousPage.sessions, page.sessions)
      : page.sessions;
    const { id: _answered, ...rest } = page;
    publish({
      status: "ready",
      page: { ...rest, sessions },
      loadingMore: false,
    });
    runQueued();
  };

  const handleRemoval = (result: Extract<
    import("@agent-visor/protocol").ServerMessage,
    { type: "history_action_result" }
  >): void => {
    if (!pendingRemoval || pendingRemoval.id !== result.id) return;
    pendingRemoval = undefined;
    if (!result.ok) {
      publish({ ...state, removingSessionID: undefined, removeError: result.error ?? "History removal failed." });
      return;
    }
    publish({ ...state, removingSessionID: undefined, removeError: undefined });
    requestCurrent({ query, append: false });
  };

  const handleRepair = (result: Extract<
    import("@agent-visor/protocol").ServerMessage,
    { type: "history_action_result" }
  >): void => {
    if (!pendingRepair || pendingRepair.id !== result.id) return;
    pendingRepair = undefined;
    if (!result.ok || result.state === "rejected") {
      publish({ ...state, repairingSessionID: undefined,
        repairError: result.error ?? "History repair failed." });
      return;
    }
    publish({ ...state, repairingSessionID: undefined, repairError: undefined });
    if (result.state === "accepted") requestCurrent({ query, append: false });
  };

  const client = connect({
    url: daemonUrl(),
    onDisconnect: () => {
      connected = false;
      connection = undefined;
      settle();
      publish({ ...state, status: "loading", loadingMore: false });
    },
    onMessage: (data) => {
      const parsed = serverMessageSchema.safeParse(parseJSON(data));
      if (parsed.success && parsed.data.type === "session_history_page") handlePage(parsed.data);
      // The daemon answers a request it could not serve with an error naming it.
      if (parsed.success && parsed.data.type === "daemon_error" && parsed.data.requestId) {
        expire(parsed.data.requestId);
      }
      if (parsed.success && parsed.data.type === "history_action_result") {
        if (parsed.data.action === "remove") handleRemoval(parsed.data);
        else handleRepair(parsed.data);
      }
    },
    onOpen: (opened) => {
      connection = opened;
      connected = true;
      const next = queued ?? { query, append: false };
      queued = undefined;
      request(opened, next);
    },
  });
  connection = client;

  return {
    setQuery(nextQuery: string): void {
      const next = nextQuery.trim().slice(0, HISTORY_QUERY_MAX);
      if (next === query && (pending?.query === next || state.status === "ready")) return;
      query = next;
      publish({ status: "loading", page: undefined, loadingMore: false });
      requestCurrent({ query, append: false });
    },
    refresh(): void {
      requestCurrent({ query, append: false });
    },
    loadMore(): void {
      if (state.loadingMore || !state.page?.nextCursor) return;
      requestCurrent({ query, cursor: state.page.nextCursor, append: true });
    },
    remove,
    repair,
    observeLiveSessionIDs(ids: readonly string[]): void {
      const current = new Set(ids);
      const closedLiveSession = previousLiveIDs !== undefined
        && [...previousLiveIDs].some((id) => !current.has(id));
      previousLiveIDs = current;
      if (closedLiveSession) requestCurrent({ query, append: false });
    },
    close(): void {
      closed = true;
      connected = false;
      settle();
      queued = undefined;
      client.close();
    },
  };
}

export function useSessionHistory(
  query: string,
  liveSessionIDs: readonly string[],
): SessionHistoryState & {
  loadMore(): void;
  refresh(): void;
  remove(sessionId: string): void;
  repair(sessionId: string, selection: HistoryRepairSelection | null): void;
} {
  const [state, setState] = useState<SessionHistoryState>({ status: "loading", loadingMore: false });
  const controller = useRef<ReturnType<typeof createSessionHistoryController> | undefined>(undefined);
  const liveKey = liveSessionIDs.join("\0");

  useEffect(() => {
    const next = createSessionHistoryController(setState);
    controller.current = next;
    return () => {
      next.close();
      controller.current = undefined;
    };
  }, []);

  useEffect(() => {
    controller.current?.setQuery(query);
  }, [query]);

  useEffect(() => {
    controller.current?.observeLiveSessionIDs(liveSessionIDs);
  }, [liveKey]);

  const loadMore = useCallback(() => controller.current?.loadMore(), []);
  const refresh = useCallback(() => controller.current?.refresh(), []);
  const remove = useCallback((sessionId: string) => controller.current?.remove(sessionId), []);
  const repair = useCallback(
    (sessionId: string, selection: HistoryRepairSelection | null) => controller.current?.repair(sessionId, selection),
    [],
  );
  return { ...state, loadMore, refresh, remove, repair };
}

function mergeHistoryRows(
  current: SessionHistoryPage["sessions"],
  incoming: SessionHistoryPage["sessions"],
): SessionHistoryPage["sessions"] {
  const rows = new Map(current.map((session) => [session.id, session]));
  for (const session of incoming) rows.set(session.id, session);
  return [...rows.values()];
}

function parseJSON(data: string): unknown {
  try {
    return JSON.parse(data);
  } catch {
    return undefined;
  }
}
