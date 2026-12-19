import { randomUUID } from "node:crypto";

type OpenSessionURL = { type: "native_action"; action: "open_session_url"; url: string; requestId: string };
type OpenApplication = { type: "native_action"; action: "open_application"; application: string; requestId: string };
type DesktopNavigationMessage = OpenSessionURL | OpenApplication;
type ResultType = "session_url_result" | "session_application_result";
type PendingRequest = { expectedType: ResultType; finish: (ok: boolean) => void };

/** An IPC write is not a successful launch. Wait for the host's result. */
export class DesktopSessionNavigation {
  private readonly pending = new Map<string, PendingRequest>();
  private closed = false;
  constructor(private readonly send: (message: DesktopNavigationMessage) => void, private readonly deadlineMs = 5_000) {}

  open(url: string): Promise<void> {
    return this.request(
      "session_url_result",
      (requestId) => ({ type: "native_action", action: "open_session_url", url, requestId }),
      "The original session could not be opened.",
    );
  }

  openApplication(application: string): Promise<void> {
    return this.request(
      "session_application_result",
      (requestId) => ({ type: "native_action", action: "open_application", application, requestId }),
      `${application} could not be opened.`,
    );
  }

  receive(value: unknown): void {
    if (typeof value !== "object" || value === null) return;
    const message = value as Record<string, unknown>;
    if ((message.type === "session_url_result" || message.type === "session_application_result")
      && typeof message.requestId === "string"
      && typeof message.ok === "boolean") {
      const pending = this.pending.get(message.requestId);
      if (pending?.expectedType === message.type) pending.finish(message.ok);
    }
  }

  close(): void {
    this.closed = true;
    for (const { finish } of this.pending.values()) finish(false);
  }

  private request(
    expectedType: ResultType,
    buildMessage: (requestId: string) => DesktopNavigationMessage,
    failureMessage: string,
  ): Promise<void> {
    if (this.closed || this.pending.size >= 16) return Promise.reject(new Error("The desktop is unavailable for session navigation."));
    return new Promise((resolve, reject) => {
      const requestId = randomUUID();
      const finish = (ok: boolean) => {
        if (!this.pending.delete(requestId)) return;
        clearTimeout(timer);
        if (ok) resolve(); else reject(new Error(failureMessage));
      };
      const timer = setTimeout(() => finish(false), this.deadlineMs);
      this.pending.set(requestId, { expectedType, finish });
      try { this.send(buildMessage(requestId)); }
      catch { finish(false); }
    });
  }
}
