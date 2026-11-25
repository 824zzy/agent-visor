declare global {
  interface Window {
    agentVisor?: Readonly<{
      daemonUrl: string;
      openOwner(owner: string): void;
      pickRepairPath?(kind: "executable" | "configRoot" | "profile" | "settingsFile" | "workingDirectory"):
        Promise<string | undefined>;
      onNavigate(listener: (action:
        | { page: "sessions" }
        | { page: "settings"; checkUpdates: boolean }
        | { page: "scale"; delta: -0.1 | 0 | 0.1 }
      ) => void): () => void;
    }>;
  }
}

export {};
