import { WebSocket, WebSocketServer } from "ws";
import {
  PROTOCOL_VERSION,
  DAEMON_MAX_WIRE_BYTES,
  clientMessageSchema,
  sessionSnapshotSchema,
  type ClientMessage,
  type NativeServicesState,
  type SessionSnapshot,
  type SessionHistoryPage,
} from "@agent-visor/protocol";
import type { SessionSnapshotSource } from "./sessions.js";
import { sendDaemonMessage } from "./outbound.js";
import { navigationStep, type NavigationDiagnostics } from "./navigation-diagnostics.js";

export interface NativeServicesSource {
  current(): NativeServicesState;
  subscribe(listener: (state: NativeServicesState) => void): () => void;
  action(message: Extract<ClientMessage, {
    type: "update_settings" | "native_service_action" | "set_agent_connection";
  }>): Promise<string | undefined>;
}

export type RunningServer = {
  url: string;
  close: () => Promise<void>;
};

export async function startServer(options: {
  port: number;
  token: string;
  /** Tests may lower the production bound to exercise disconnect handling. */
  maxPayload?: number;
  nativeServices?: NativeServicesSource;
  navigationDiagnostics?: NavigationDiagnostics;
} & (
  | { snapshot: SessionSnapshot; source?: never }
  | { source: SessionSnapshotSource; snapshot?: never }
)): Promise<RunningServer> {
  if (options.token.length < 32) {
    throw new Error("The Agent Visor daemon token must contain at least 32 characters.");
  }
  const maxPayload = options.maxPayload ?? DAEMON_MAX_WIRE_BYTES;
  if (!Number.isInteger(maxPayload) || maxPayload <= 0 || maxPayload > DAEMON_MAX_WIRE_BYTES) {
    throw new Error("The Agent Visor daemon maxPayload must be a positive value within the protocol bound.");
  }
  const source = options.source ?? fixedSource(sessionSnapshotSchema.parse(options.snapshot));
  const subscribers = new Set<WebSocket>();
  const nativeSubscribers = new Set<WebSocket>();
  const server = new WebSocketServer({
    host: "127.0.0.1",
    port: options.port,
    maxPayload,
    verifyClient: ({ req }, done) => {
      const request = new URL(req.url ?? "/", "ws://127.0.0.1");
      done(request.searchParams.get("token") === options.token, 401, "Unauthorized");
    },
  });

  const unsubscribe = source.subscribe((snapshot) => {
    for (const socket of subscribers) {
      if (socket.readyState === WebSocket.OPEN) {
        sendDaemonMessage(socket, snapshot, { requestType: "session_snapshot" });
      }
    }
  });

  const unsubscribeNative = options.nativeServices?.subscribe((state) => {
    for (const socket of nativeSubscribers) {
      if (socket.readyState === WebSocket.OPEN) {
        sendDaemonMessage(socket, state, { requestType: "native_services_state" });
      }
    }
  });

  server.on("connection", (socket) => {
    sendDaemonMessage(socket, { type: "hello", protocolVersion: PROTOCOL_VERSION });
    socket.on("error", (error) => handleSocketError(socket, error));
    socket.once("close", () => {
      subscribers.delete(socket);
      nativeSubscribers.delete(socket);
    });

    socket.on("message", (data) => {
      void (async () => {
      let value: unknown;
      try {
        value = JSON.parse(data.toString());
      } catch {
        return;
      }

      const parsed = clientMessageSchema.safeParse(value);
      if (!parsed.success) return;

      if (parsed.data.type === "health") {
        sendDaemonMessage(socket, { type: "health", status: "ok" }, { requestType: parsed.data.type });
      } else if (parsed.data.type === "subscribe_sessions") {
        subscribers.add(socket);
        sendDaemonMessage(socket, source.current(), { requestType: parsed.data.type });
      } else if (parsed.data.type === "get_session_history") {
        const page: SessionHistoryPage = source.historyPage
          ? source.historyPage(parsed.data.query, parsed.data.cursor, parsed.data.limit)
          : { type: "session_history_page", sessions: [], total: 0 };
        sendDaemonMessage(socket, page, {
          requestType: parsed.data.type,
          requestId: parsed.data.id,
        });
      } else if (parsed.data.type === "remove_history_session") {
        const error = source.removeHistorySession
          ? await source.removeHistorySession(parsed.data.sessionId)
          : "History removal is unavailable.";
        sendDaemonMessage(socket, {
          type: "history_action_result",
          id: parsed.data.id,
          action: "remove",
          sessionId: parsed.data.sessionId,
          ok: !error,
          ...(error ? { error } : {}),
        }, {
          requestType: parsed.data.type,
          requestId: parsed.data.id,
          sessionId: parsed.data.sessionId,
        });
      } else if (parsed.data.type === "repair_history_session") {
        try {
          const result = source.repairHistorySession
            ? await source.repairHistorySession(parsed.data.sessionId, parsed.data.selection)
            : { state: "rejected" as const, reason: "History repair is unavailable." };
          const ok = result.state === "accepted" || result.state === "cancelled";
          sendDaemonMessage(socket, {
            type: "history_action_result",
            id: parsed.data.id,
            action: "repair",
            sessionId: parsed.data.sessionId,
            state: result.state,
            ok,
            ...(result.state === "rejected" ? { error: result.reason } : {}),
          }, {
            requestType: parsed.data.type,
            requestId: parsed.data.id,
            sessionId: parsed.data.sessionId,
          });
        } catch (error) {
          reportRequestFailure(error);
          sendDaemonMessage(socket, {
            type: "history_action_result",
            id: parsed.data.id,
            action: "repair",
            sessionId: parsed.data.sessionId,
            state: "rejected",
            ok: false,
            error: requestFailureMessage(error),
          }, {
            requestType: parsed.data.type,
            requestId: parsed.data.id,
            sessionId: parsed.data.sessionId,
          });
        }
      } else if (parsed.data.type === "get_native_services") {
        if (options.nativeServices) {
          nativeSubscribers.add(socket);
          sendDaemonMessage(socket, options.nativeServices.current(), { requestType: parsed.data.type });
        }
      } else if (parsed.data.type === "focus_session") {
        const sessionId = parsed.data.sessionId;
        const focus = async () => {
          const error = source.focusSession
            ? await source.focusSession(sessionId)
            : "Exact session focus is unavailable.";
          navigationStep(error ? "failed" : "completed");
          return error;
        };
        const error = options.navigationDiagnostics
          ? await options.navigationDiagnostics.run(sessionId, "standard", focus, "sessions")
          : await focus();
        sendDaemonMessage(socket, {
          type: "native_action_result",
          id: parsed.data.id,
          ok: !error,
          ...(error ? { error } : {}),
        }, {
          requestType: parsed.data.type,
          requestId: parsed.data.id,
          sessionId: parsed.data.sessionId,
        });
      } else if (parsed.data.type === "retry_detection") {
        try {
          const error = source.retryDetection
            ? await source.retryDetection(parsed.data.sessionId)
            : "Session detection retry is unavailable.";
          sendDaemonMessage(socket, {
            type: "native_action_result",
            id: parsed.data.id,
            ok: !error,
            ...(error ? { error } : {}),
          }, {
            requestType: parsed.data.type,
            requestId: parsed.data.id,
            sessionId: parsed.data.sessionId,
          });
        } catch (error) {
          reportRequestFailure(error);
          sendDaemonMessage(socket, {
            type: "native_action_result",
            id: parsed.data.id,
            ok: false,
            error: requestFailureMessage(error),
          }, {
            requestType: parsed.data.type,
            requestId: parsed.data.id,
            sessionId: parsed.data.sessionId,
          });
        }
      } else if (parsed.data.type === "resume_session") {
        try {
          const result = source.resumeSession
            ? await source.resumeSession(parsed.data.sessionId)
            : { state: "unavailable" as const, sessionId: parsed.data.sessionId,
              reason: "Closed terminal resume is unavailable." };
          const ok = result.state === "focused" || result.state === "matched";
          sendDaemonMessage(socket, {
            type: "resume_action_result",
            id: parsed.data.id,
            action: "resume",
            sessionId: parsed.data.sessionId,
            state: result.state === "uncertain" ? "uncertain" : result.state,
            ok,
            ...(!ok && "reason" in result ? { error: result.reason } : {}),
          }, {
            requestType: parsed.data.type,
            requestId: parsed.data.id,
            sessionId: parsed.data.sessionId,
          });
        } catch (error) {
          reportRequestFailure(error);
          sendDaemonMessage(socket, {
            type: "resume_action_result",
            id: parsed.data.id,
            action: "resume",
            sessionId: parsed.data.sessionId,
            state: "uncertain",
            ok: false,
            error: requestFailureMessage(error),
          }, {
            requestType: parsed.data.type,
            requestId: parsed.data.id,
            sessionId: parsed.data.sessionId,
          });
        }
      } else if (parsed.data.type === "update_settings"
        || parsed.data.type === "native_service_action"
        || parsed.data.type === "set_agent_connection") {
        const error = options.nativeServices
          ? await options.nativeServices.action(parsed.data)
          : "Native services are unavailable.";
        sendDaemonMessage(socket, {
          type: "native_action_result",
          id: parsed.data.id,
          ok: !error,
          ...(error ? { error } : {}),
        }, { requestType: parsed.data.type, requestId: parsed.data.id });
      }
      })().catch(reportRequestFailure);
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });

  const address = server.address();
  if (typeof address === "string" || address === null) {
    await closeServer(server);
    throw new Error("The Agent Visor daemon did not receive a TCP port.");
  }

  return {
    url: `ws://127.0.0.1:${address.port}?token=${encodeURIComponent(options.token)}`,
    close: async () => {
      unsubscribe();
      unsubscribeNative?.();
      await closeServer(server);
    },
  };
}

function fixedSource(snapshot: SessionSnapshot): SessionSnapshotSource {
  return {
    current: () => structuredClone(snapshot),
    subscribe: () => () => undefined,
  };
}

function requestFailureMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const trimmed = message.trim();
  return (trimmed || "Unable to load this conversation record.").slice(0, 512);
}

function reportRequestFailure(error: unknown): void {
  console.error(`Agent Visor request failed: ${String(error)}`);
}

function handleSocketError(socket: WebSocket, error: unknown): void {
  if (isPayloadTooLarge(error)) {
    // ws normally sends 1009 itself. This explicit close keeps oversized-frame
    // errors handled when receiver timing differs across Electron/Node builds.
    try { socket.close(1009, "Message too large"); } catch { socket.terminate(); }
    return;
  }
  reportRequestFailure(error);
  socket.terminate();
}

function isPayloadTooLarge(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as { code?: unknown; message?: unknown };
  return candidate.code === "WS_ERR_UNSUPPORTED_MESSAGE_LENGTH"
    || (typeof candidate.message === "string" && /max payload size exceeded/i.test(candidate.message));
}

async function closeServer(server: WebSocketServer): Promise<void> {
  for (const client of server.clients) client.terminate();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}
