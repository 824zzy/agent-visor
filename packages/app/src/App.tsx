import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Image,
  Pressable,
  StyleSheet,
  Text,
  TextInput,
  useColorScheme,
  useWindowDimensions,
  View,
  type ViewStyle,
} from "react-native";
import {
  defaultChatVisibility,
  sessionLifecyclePresentation,
  sessionPresencePresentation,
  type AppSettings,
  type HistoryRepairSelection,
  type SessionLifecycleTone,
  type SessionSummary,
} from "@agent-visor/protocol";
import {
  browserCommand,
  changeContentScale,
  sessionShortcutEducation,
} from "./browser-shortcuts";
import { Chat } from "./Chat";
import { chatSessionFor, reduceChatSelection, type ChatSelection } from "./chat-selection";
import { CONTENT_RAIL_INSET, contentRailStyle } from "./content-rail";
import { chatSettingMenuLayout } from "./chat-setting-menu-layout";
import { Settings } from "./Settings";
import { SessionViewport } from "./SessionViewport";
import {
  moveSessionCursor,
  reconcileSessionCursor,
  relativeSessionAge,
  sessionAction,
  sessionPresentation,
  selectSessions,
  withResumeAttemptStates,
} from "./session-groups";
import { palettes, type Palette } from "./theme";
import { useNativeServices } from "./use-native-services";
import { useSessionHistory, type SessionHistoryState } from "./use-session-history";
import {
  focusSession,
  mergeSessionHistory,
  retryDetection,
  resumeSession as requestResumeSession,
  useSessionSnapshot,
  type ResumeActionState,
} from "./use-session-snapshot";

const agentImages: Record<string, number> = {
  auggie: require("../assets/agents/auggie.png"),
  claude: require("../assets/agents/claude.png"),
  codex: require("../assets/agents/codex.png"),
  cursor: require("../assets/agents/cursor.png"),
  pi: require("../assets/agents/pi.png"),
};

type BrowserStyles = ReturnType<typeof createStyles>;
const ROW_ACTION_SLOT_WIDTH = 144;

function isKeyboardActivationEvent(event: unknown): boolean {
  const candidate = event as { key?: unknown; nativeEvent?: { type?: unknown } } | undefined;
  return candidate?.key === "Enter"
    || candidate?.key === " "
    || candidate?.nativeEvent?.type === "keydown"
    || candidate?.nativeEvent?.type === "keyup";
}

const hiddenBrowserStyle = {
  bottom: 0,
  left: 0,
  pointerEvents: "none",
  position: "absolute",
  right: 0,
  top: 0,
  visibility: "hidden",
} as unknown as ViewStyle;
const titleBarDragStyle = {
  height: 32,
  left: 0,
  position: "absolute",
  right: 0,
  top: 0,
  WebkitAppRegion: "drag",
  zIndex: 1,
} as unknown as ViewStyle;

export function App() {
  const connection = useSessionSnapshot();
  const nativeServices = useNativeServices();
  const [chatSelection, setChatSelection] = useState<ChatSelection>({});
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [contentScale, setContentScale] = useState(1);
  const [query, setQuery] = useState("");
  const liveSessions = connection.status === "connected" ? connection.snapshot.sessions : [];
  const history = useSessionHistory(query, liveSessions.map(({ id }) => id));
  const sessions = useMemo(
    () => mergeSessionHistory(liveSessions, history.page),
    [history.page, liveSessions],
  );
  const chatSession = chatSessionFor(chatSelection, sessions);
  const systemScheme = useColorScheme();
  const appearance = nativeServices.state?.settings.appearance ?? "system";
  const palette = palettes[
    appearance === "system" ? (systemScheme === "dark" ? "dark" : "light") : appearance
  ];
  const browserHidden = Boolean(chatSelection.sessionId || settingsOpen);
  const adjustContentScale = (delta: -0.1 | 0 | 0.1) => {
    setContentScale((scale) => {
      const next = changeContentScale(scale, delta);
      nativeServices.update({ contentScale: next });
      return next;
    });
  };

  useEffect(() => {
    if (nativeServices.state) setContentScale(nativeServices.state.settings.contentScale);
  }, [nativeServices.state?.settings.contentScale]);

  useEffect(() => {
    if (connection.status !== "connected" || !chatSelection.sessionId) return;
    setChatSelection((selection) => reduceChatSelection(selection, { type: "refresh", sessions }));
  }, [chatSelection.sessionId, chatSelection.lastKnownSession, connection.status, sessions]);

  useEffect(() => window.agentVisor?.onNavigate((action) => {
    if (action.page === "sessions") {
      setChatSelection((selection) => reduceChatSelection(selection, { type: "back" }));
      setSettingsOpen(false);
    } else if (action.page === "settings") {
      setChatSelection((selection) => reduceChatSelection(selection, { type: "back" }));
      setSettingsOpen(true);
      if (action.checkUpdates) nativeServices.act("check_updates");
    } else if (action.page === "chat") {
      setSettingsOpen(false);
      setChatSelection((selection) => reduceChatSelection(selection, {
        type: "navigate",
        sessionId: action.sessionId,
        sessions,
      }));
    } else {
      adjustContentScale(action.delta);
    }
  }), [nativeServices.act, nativeServices.update, sessions]);

  if (connection.status === "failed") return <CenteredMessage text="Unable to connect to Agent Visor" palette={palette} />;
  if (connection.status === "connecting") return <CenteredMessage text="Connecting to Agent Visor…" palette={palette} />;

  return (
    <View style={{ backgroundColor: palette.background, flex: 1 }}>
      <View aria-hidden importantForAccessibility="no-hide-descendants" style={titleBarDragStyle} />
      <View
        aria-hidden={browserHidden}
        accessibilityElementsHidden={browserHidden}
        importantForAccessibility={browserHidden ? "no-hide-descendants" : "auto"}
        style={browserHidden ? hiddenBrowserStyle : styles.visible}
      >
        <SessionBrowser
          active={!browserHidden}
          contentScale={contentScale}
          onContentScaleChange={adjustContentScale}
          onOpenChat={(session) => setChatSelection((selection) => reduceChatSelection(selection, { type: "open", session }))}
          onRetryDetection={async (session) => {
            const result = await retryDetection(session.id);
            if (!result.ok && result.error) window.alert(result.error);
            if (result.ok) history.refresh();
            return result;
          }}
          onRemoveHistory={history.remove}
          onRepair={history.repair}
          onResume={async (session) => {
            const result = await requestResumeSession(session.id);
            if (!result.ok && result.error) window.alert(result.error);
            return result;
          }}
          onOpenSettings={() => setSettingsOpen(true)}
          onLoadMoreHistory={history.loadMore}
          onQueryChange={setQuery}
          palette={palette}
          historyState={history}
          query={query}
          sessions={sessions}
          shortcutModifierFamily={nativeServices.state?.settings.sessionShortcutModifierFamily ?? "off"}
        />
      </View>
      {chatSession ? (
        <Chat
          contentScale={contentScale}
          onBack={() => setChatSelection((selection) => reduceChatSelection(selection, { type: "back" }))}
          onContentScaleChange={adjustContentScale}
          onOpenOwner={() => openOwner(chatSession)}
          palette={palette}
          session={chatSession}
          visibility={nativeServices.state?.settings.chatVisibility ?? defaultChatVisibility}
        />
      ) : null}
      {settingsOpen ? (
        <Settings
          act={nativeServices.act}
          error={nativeServices.error}
          onBack={() => setSettingsOpen(false)}
          palette={palette}
          state={nativeServices.state}
          setAgentConnection={nativeServices.setAgentConnection}
          update={nativeServices.update}
        />
      ) : null}
    </View>
  );
}

function SessionBrowser({
  active,
  contentScale,
  historyState,
  onContentScaleChange,
  onLoadMoreHistory,
  onOpenChat,
  onRetryDetection,
  onRemoveHistory,
  onRepair,
  onResume,
  onOpenSettings,
  onQueryChange,
  palette,
  query,
  sessions,
  shortcutModifierFamily,
}: {
  active: boolean;
  contentScale: number;
  historyState: SessionHistoryState;
  onContentScaleChange(delta: -0.1 | 0 | 0.1): void;
  onLoadMoreHistory(): void;
  onOpenChat(session: SessionSummary): void;
  onRetryDetection(session: SessionSummary): Promise<{ ok: boolean; error?: string }>;
  onRemoveHistory(sessionId: string): void;
  onRepair(sessionId: string, selection: HistoryRepairSelection | null): void;
  onResume(session: SessionSummary): Promise<{ ok: boolean; state: ResumeActionState; error?: string }>;
  onOpenSettings(): void;
  onQueryChange(query: string): void;
  palette: Palette;
  query: string;
  sessions: SessionSummary[];
  shortcutModifierFamily: AppSettings["sessionShortcutModifierFamily"];
}) {
  const [searchFocused, setSearchFocused] = useState(false);
  const [cursorId, setCursorId] = useState<string>();
  const [revealRequest, setRevealRequest] = useState<{ id: string; serial: number }>();
  const [resumeStates, setResumeStates] = useState<Record<string, "reopening" | "uncertain">>({});
  const [retryingDetection, setRetryingDetection] = useState<Set<string>>(() => new Set());
  const [commandHeld, setCommandHeld] = useState(false);
  const [now, setNow] = useState(() => new Date());
  const searchRef = useRef<TextInput>(null);
  const previous = useRef({ query, ids: [] as string[] });
  const { width } = useWindowDimensions();
  const compact = width < 1_000 || contentScale >= 1.4;
  const browserStyles = useMemo(
    () => createStyles(palette, contentScale, compact),
    [compact, contentScale, palette],
  );
  const selectionSessions = useMemo(
    () => withResumeAttemptStates(sessions, resumeStates),
    [resumeStates, sessions],
  );
  const selection = useMemo(
    () => selectSessions(selectionSessions, query, now),
    [now, query, selectionSessions],
  );
  const visibleIds = selection.orderedSessions.map(({ id }) => id);
  const visibleKey = visibleIds.join("\0");
  const cursorSession = selection.orderedSessions.find(({ id }) => id === cursorId);
  const primaryFooterAction = cursorSession ? sessionAction(cursorSession) : "owner";
  const alternateFooterAction = cursorSession ? sessionAction(cursorSession, true) : "chat";
  const shortcutEducation = sessionShortcutEducation(shortcutModifierFamily);
  const currentCount = selection.groups
    .filter(({ parent }) => parent === "current")
    .reduce((total, group) => total + group.sessions.length, 0);
  const retrySessionDetection = async (session: SessionSummary): Promise<void> => {
    if (retryingDetection.has(session.id)) return;
    setRetryingDetection((current) => new Set(current).add(session.id));
    try {
      await onRetryDetection(session);
    } finally {
      setRetryingDetection((current) => {
        const next = new Set(current);
        next.delete(session.id);
        return next;
      });
    }
  };
  let currentHeaderRendered = false;
  const renderedGroups = selection.groups.flatMap((group) => {
    const parentHeader = group.parent === "current" && !currentHeaderRendered
      ? [
        <View accessibilityLabel="Current" key="header:current" style={browserStyles.sectionHeader}>
          <Text style={browserStyles.sectionTitle}>Current</Text>
          <Text style={browserStyles.count}>{currentCount}</Text>
        </View>,
      ] : [];
    if (group.parent === "current") currentHeaderRendered = true;
    return [
      ...parentHeader,
      ...(group.title ? [
        <View key={`header:${group.id}`} style={browserStyles.sectionHeader}>
          <Text style={browserStyles.sectionTitle}>{group.title}</Text>
          {group.id === "history" ? <Text style={browserStyles.count}>{group.sessions.length}</Text> : null}
        </View>,
      ] : []),
      ...group.sessions.map((session) => (
        <SessionRow
          active={active}
          commandHeld={commandHeld}
          compact={compact}
          cursor={session.id === cursorId}
          hotkeyPosition={visibleIds.indexOf(session.id)}
          key={`session:${session.id}`}
          now={now}
          onActivate={(alternate) => activateSession(session, alternate, onOpenChat, () => void retrySessionDetection(session))}
          onOpenChat={() => onOpenChat(session)}
          onRetryDetection={() => retrySessionDetection(session)}
          retryingDetection={retryingDetection.has(session.id)}
          resumeState={resumeStates[session.id] ?? session.resumeState}
          onResume={session.resumeState === "eligible" || session.resumeState === "reopening"
            || session.resumeState === "uncertain"
            || resumeStates[session.id] !== undefined
            ? async () => {
              setResumeStates((current) => ({ ...current, [session.id]: "reopening" }));
              const result = await onResume(session);
              if (result.ok) {
                setResumeStates((current) => {
                  const next = { ...current };
                  delete next[session.id];
                  return next;
                });
              } else if (result.state === "unavailable") {
                setResumeStates((current) => {
                  const next = { ...current };
                  delete next[session.id];
                  return next;
                });
              } else {
                setResumeStates((current) => ({
                  ...current,
                  [session.id]: result.state === "joined" ? "reopening" : "uncertain",
                }));
              }
            }
            : undefined}
          onRemoveHistory={session.canRemoveHistory === true
            ? () => onRemoveHistory(session.id)
            : undefined}
          onRepair={session.repairKind === "provider" || session.repairKind === "working_directory"
            ? () => void beginRepair(session)
            : undefined}
          repairing={historyState.repairingSessionID === session.id}
          removing={historyState.removingSessionID === session.id}
          palette={palette}
          session={session}
          styles={browserStyles}
        />
      )),
    ];
  });

  const beginRepair = async (session: SessionSummary): Promise<void> => {
    if (session.repairKind === "working_directory") {
      const picked = await window.agentVisor?.pickRepairPath?.("workingDirectory");
      if (!picked) {
        onRepair(session.id, null);
        return;
      }
      onRepair(session.id, { kind: "working_directory", cwd: picked });
      return;
    }
    const fields = session.repairFields ?? ["executable"];
    const selection: Extract<HistoryRepairSelection, { kind: "provider" }> = { kind: "provider" };
    for (const field of fields) {
      const picked = await window.agentVisor?.pickRepairPath?.(field);
      if (!picked) {
        onRepair(session.id, null);
        return;
      }
      if (field === "executable") selection.executableRef = picked;
      else if (field === "configRoot") selection.configRootRef = picked;
      else if (field === "settingsFile") selection.settingsFileRef = picked;
      else if (session.source === "Codex") selection.profileFileRef = picked;
      else selection.profileRef = selectedProfileName(picked);
    }
    onRepair(session.id, selection);
  };

  useEffect(() => {
    const reason = previous.current.query === query ? "background" : "query";
    const decision = reconcileSessionCursor(
      cursorId,
      previous.current.ids,
      visibleIds,
      reason,
    );
    setCursorId(decision.cursorId);
    if (decision.revealId) {
      setRevealRequest((current) => ({ id: decision.revealId!, serial: (current?.serial ?? 0) + 1 }));
    }
    previous.current = { query, ids: visibleIds };
  }, [query, visibleKey]);

  useEffect(() => {
    if (!revealRequest || typeof document === "undefined") return;
    document.getElementById(rowId(revealRequest.id))?.scrollIntoView({ block: "nearest" });
  }, [revealRequest]);

  useEffect(() => {
    if (active) {
      setNow(new Date());
      requestAnimationFrame(() => searchRef.current?.focus());
    } else setCommandHeld(false);
  }, [active]);

  useEffect(() => {
    const refresh = () => setNow(new Date());
    const timer = setInterval(refresh, 60_000);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, []);

  useEffect(() => {
    if (!active || typeof window === "undefined") return;
    const keyDown = (event: KeyboardEvent) => {
      setCommandHeld(event.metaKey);
      const command = browserCommand(event);
      if (!command || (command.type === "clear_search" && !query)) return;
      event.preventDefault();
      if (command.type === "focus_search") searchRef.current?.focus();
      if (command.type === "open_settings") onOpenSettings();
      if (command.type === "clear_search") onQueryChange("");
      if (command.type === "scale") onContentScaleChange(command.delta);
      if (command.type === "move") {
        const decision = moveSessionCursor(cursorId, visibleIds, command.offset);
        setCursorId(decision.cursorId);
        if (decision.revealId) {
          setRevealRequest((current) => ({ id: decision.revealId!, serial: (current?.serial ?? 0) + 1 }));
        }
      }
      if (command.type === "activate") {
        const session = selection.orderedSessions.find(({ id }) => id === cursorId);
        if (session) activateSession(session, command.alternate, onOpenChat, () => void retrySessionDetection(session));
      }
      if (command.type === "hotkey") {
        const session = selection.orderedSessions[command.position];
        if (session) activateSession(session, false, onOpenChat, () => void retrySessionDetection(session));
      }
    };
    const keyUp = (event: KeyboardEvent) => setCommandHeld(event.metaKey);
    const blur = () => setCommandHeld(false);
    window.addEventListener("blur", blur);
    window.addEventListener("keydown", keyDown);
    window.addEventListener("keyup", keyUp);
    return () => {
      window.removeEventListener("blur", blur);
      window.removeEventListener("keydown", keyDown);
      window.removeEventListener("keyup", keyUp);
    };
  }, [active, cursorId, onContentScaleChange, onOpenChat, onOpenSettings, onQueryChange, query, visibleKey]);

  return (
    <View nativeID="sessions-canvas" style={browserStyles.app}>
      <View style={browserStyles.header}>
        <View style={browserStyles.railRow}>
          <View style={[browserStyles.searchShell, searchFocused && browserStyles.searchFocused]}>
            <Text style={browserStyles.searchIcon}>⌕</Text>
            <TextInput
              accessibilityLabel="Search sessions"
              onBlur={() => setSearchFocused(false)}
              onChangeText={onQueryChange}
              onFocus={() => setSearchFocused(true)}
              placeholder="Search all sessions"
              placeholderTextColor={palette.tertiary}
              ref={searchRef}
              style={browserStyles.search}
              value={query}
            />
            <View style={browserStyles.searchTrailing}>
              {query ? (
                <Pressable accessibilityLabel="Clear search" onPress={() => onQueryChange("")}>
                  <Text style={browserStyles.searchHint}>×</Text>
                </Pressable>
              ) : <Text style={browserStyles.searchHint}>⌘F</Text>}
            </View>
          </View>
          {historyState.loadingMore ? <Text style={browserStyles.resultCount}>Loading…</Text> : null}
          {query ? (
            <Text accessibilityLabel={`${visibleIds.length} search results`} style={browserStyles.resultCount}>
              {visibleIds.length} {visibleIds.length === 1 ? "result" : "results"}
            </Text>
          ) : null}
          <Pressable accessibilityLabel="Settings" accessibilityRole="button" onPress={onOpenSettings} style={browserStyles.settings}>
            <Text style={browserStyles.settingsText}>⚙</Text>
          </Pressable>
        </View>
      </View>

      <SessionViewport
        contentContainerStyle={browserStyles.list}
        style={browserStyles.scroller}
        query={query}
        orderKey={selection.groups.map(group => `${group.id}:${group.sessions.map(({ id }) => id).join("\0")}`).join("\n")}
      >
        <View style={browserStyles.rail}>
          {historyState.page?.historyWarning ? (
            <View accessibilityLabel="History storage warning" style={browserStyles.historyWarning}>
              <Text style={browserStyles.historyWarningText}>{historyState.page.historyWarning}</Text>
            </View>
          ) : null}
          {historyState.removeError ? (
            <View accessibilityLabel="History removal error" style={browserStyles.historyWarning}>
              <Text style={browserStyles.historyWarningText}>{historyState.removeError}</Text>
            </View>
          ) : null}
          {historyState.repairError ? (
            <View accessibilityLabel="History repair error" style={browserStyles.historyWarning}>
              <Text style={browserStyles.historyWarningText}>{historyState.repairError}</Text>
            </View>
          ) : null}
          {renderedGroups}
          {!visibleIds.length ? <EmptyState query={query} styles={browserStyles} /> : null}
          {historyState.page?.nextCursor ? (
            <Pressable
              accessibilityLabel="Load more Saved"
              accessibilityRole="button"
              onPress={onLoadMoreHistory}
              style={browserStyles.loadMore}
            >
              <Text style={browserStyles.loadMoreText}>Load more Saved</Text>
            </Pressable>
          ) : null}
        </View>
      </SessionViewport>

      <View style={browserStyles.footer}>
        <View style={[browserStyles.railRow, browserStyles.footerRail]}>
          <View style={browserStyles.footerGroup}>
            <FooterHint keys="↑↓" label="Navigate" styles={browserStyles} />
            {primaryFooterAction ? (
              <FooterHint keys="↩" label={footerLabel(primaryFooterAction)} styles={browserStyles} />
            ) : null}
            {alternateFooterAction && alternateFooterAction !== primaryFooterAction ? (
              <FooterHint keys="⇧↩" label={footerLabel(alternateFooterAction)} styles={browserStyles} />
            ) : null}
          </View>
          <View style={browserStyles.footerSpacer} />
          <View style={browserStyles.footerGroup}>
            {shortcutEducation.disabledMessage ? (
              <Text style={browserStyles.footerText}>{shortcutEducation.disabledMessage}</Text>
            ) : shortcutEducation.hints.map((hint) => (
              <FooterHint key={hint.keys} keys={hint.keys} label={hint.label} styles={browserStyles} />
            ))}
          </View>
        </View>
      </View>
    </View>
  );
}

function SessionRow({
  active,
  commandHeld,
  compact,
  cursor,
  hotkeyPosition,
  now,
  onActivate,
  onOpenChat,
  onRetryDetection,
  onResume,
  resumeState: resumeStateOverride,
  onRemoveHistory,
  onRepair,
  palette,
  repairing,
  removing,
  retryingDetection,
  session,
  styles: rowStyles,
}: {
  active: boolean;
  commandHeld: boolean;
  compact: boolean;
  cursor: boolean;
  hotkeyPosition: number;
  now: Date;
  onActivate(alternate: boolean): void;
  onOpenChat(): void;
  onRetryDetection(): void;
  onResume?: () => Promise<void>;
  resumeState?: SessionSummary["resumeState"];
  onRemoveHistory?: () => void;
  onRepair?: () => void;
  palette: Palette;
  repairing: boolean;
  removing: boolean;
  retryingDetection: boolean;
  session: SessionSummary;
  styles: BrowserStyles;
}) {
  const [primaryHovered, setPrimaryHovered] = useState(false);
  const [sourceHovered, setSourceHovered] = useState(false);
  const [chatHovered, setChatHovered] = useState(false);
  const [moreHovered, setMoreHovered] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [moreLayout, setMoreLayout] = useState<{ maxHeight: number; top: number }>();
  const moreTriggerID = `${rowId(session.id)}-more`;
  const moreMenuID = `${moreTriggerID}-menu`;
  useEffect(() => {
    if (!active) {
      setPrimaryHovered(false);
      setSourceHovered(false);
      setChatHovered(false);
      setMoreHovered(false);
      setMoreOpen(false);
    }
  }, [active]);
  const primary = sessionAction(session);
  const presence = sessionPresencePresentation(session);
  const unavailable = presence.group === "unavailable";
  const readOnlyChat = session.presence !== undefined && session.presence.state !== "open";
  const hasSeparateChat = session.canEnterChat;
  const chatLabel = readOnlyChat ? "Read chat" : "Open Chat";
  const actionLabel = primary === "owner"
    ? `Open in ${session.owner}`
    : primary === "retry"
    ? retryingDetection ? "Retrying detection…" : "Retry detection"
    : primary === "chat" ? chatLabel : undefined;
  const resumeState = resumeStateOverride === "eligible"
    || resumeStateOverride === "uncertain" || resumeStateOverride === "reopening"
    ? resumeStateOverride : undefined;
  const canResume = onResume !== undefined;
  const resumeReason = !canResume && session.resumeState === "unavailable" ? session.resumeReason : undefined;
  const resumeInSourceSlot = canResume && !session.canOpenOwner && primary !== "retry";
  const retryInSourceSlot = unavailable;
  const hasExternalSourceAction = resumeInSourceSlot || retryInSourceSlot;
  const hasMoreActions = Boolean(resumeReason || onRemoveHistory || onRepair);
  useEffect(() => {
    if (!hasMoreActions) setMoreOpen(false);
  }, [hasMoreActions]);
  useEffect(() => {
    if (!moreOpen || typeof window === "undefined") return;
    const dismiss = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        setMoreOpen(false);
      } else if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };
    window.addEventListener("keydown", dismiss, true);
    return () => window.removeEventListener("keydown", dismiss, true);
  }, [moreOpen]);
  useLayoutEffect(() => {
    if (!moreOpen || typeof document === "undefined" || typeof window === "undefined") {
      setMoreLayout(undefined);
      return;
    }
    const trigger = document.getElementById(moreTriggerID);
    if (!trigger) return;
    const menu = document.getElementById(moreMenuID);
    const anchorParent = trigger.parentElement;
    if (!menu || !anchorParent) return;
    let parent: HTMLElement | null = trigger.parentElement;
    while (parent) {
      const style = getComputedStyle(parent);
      if (style.overflowY === "auto" || style.overflowY === "scroll") break;
      parent = parent.parentElement;
    }
    if (!parent) return;
    const reposition = () => {
      const triggerRect = trigger.getBoundingClientRect();
      const viewportRect = parent.getBoundingClientRect();
      const layout = chatSettingMenuLayout(
        {
          left: triggerRect.left,
          right: triggerRect.right,
          top: triggerRect.top - viewportRect.top,
          bottom: triggerRect.bottom - viewportRect.top,
        },
        { width: window.innerWidth, height: viewportRect.height },
        "right",
      );
      const menuHeight = Math.min(menu.getBoundingClientRect().height, layout.maxHeight);
      const targetTop = layout.top !== undefined
        ? viewportRect.top + layout.top
        : viewportRect.bottom - (layout.bottom ?? 0) - menuHeight;
      const parentRect = anchorParent.getBoundingClientRect();
      setMoreLayout({
        maxHeight: layout.maxHeight,
        top: targetTop - parentRect.top,
      });
    };
    reposition();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(reposition);
    observer?.observe(trigger);
    observer?.observe(parent);
    window.addEventListener("resize", reposition);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", reposition);
    };
  }, [moreMenuID, moreOpen, moreTriggerID]);
  const presentation = sessionPresentation(session, now);
  const lifecycle = sessionLifecyclePresentation(session);
  const statusLabel = lifecycle.label;
  const statusColor = presentation.inactive ? palette.history : lifecycleColor(lifecycle.tone, palette);
  const presentationNotice = [
    ...(presentation.inactive ? ["Inactive"] : []),
    ...(presentation.pillNotice ? [presentation.pillNotice] : []),
  ].join(" · ");
  const logo = agentImage(session.source);
  const sourceLabel = session.source === "Codex" && session.owner.startsWith("Codex ·")
    ? session.owner
    : session.sourceProfile ? `${session.source} · ${session.sourceProfile}` : session.source;
  const sourceActionText = primary === "owner"
    ? `↗ ${compact ? session.owner : `Open in ${session.owner}`}`
    : primary === "retry" ? actionLabel : undefined;
  const ownerSourceText = primary === "owner" && retryInSourceSlot ? sourceActionText : undefined;
  const retrySourceAction = retryInSourceSlot ? (
    <Pressable
      accessibilityLabel={retryingDetection
        ? `Retrying detection for ${session.title}`
        : `Retry detection for ${session.title}`}
      accessibilityRole="button"
      disabled={retryingDetection}
      {...({
        onKeyDown: (event: KeyboardEvent) => {
          if (event.repeat || (event.key !== "Enter" && event.key !== " ")) return;
          event.preventDefault();
          event.stopPropagation();
          onRetryDetection();
        },
      } as unknown as { onKeyDown: (event: KeyboardEvent) => void })}
      onHoverIn={() => setSourceHovered(true)}
      onHoverOut={() => setSourceHovered(false)}
      onPress={(event) => {
        if (isKeyboardActivationEvent(event)) return;
        onRetryDetection();
      }}
      style={({ pressed }) => [
        rowStyles.sourceAction,
        !retryingDetection && sourceHovered && rowStyles.sourceHovered,
        pressed && rowStyles.pressed,
      ]}
    >
      <Text numberOfLines={compact ? 2 : 1} style={[rowStyles.actionText, rowStyles.linkText]}>
        {retryingDetection ? "Retrying detection…" : "Retry detection"}
      </Text>
    </Pressable>
  ) : null;

  return (
    <View nativeID={rowId(session.id)} style={rowStyles.row}>
      <View style={rowStyles.rowMain}>
        <Pressable
          accessibilityLabel={`${session.title}, ${statusLabel}${presentation.inactive ? ", Inactive" : ""}, ${sourceLabel}, ${session.project}, ${session.cwd}${session.managedBy ? `, Managed by ${session.managedBy}` : ""}${actionLabel ? `, ${actionLabel}` : ""}${presentationNotice ? `, ${presentationNotice}` : ""}`}
          accessibilityRole="button"
          accessibilityState={{ selected: cursor }}
          disabled={!primary || primary === "retry"}
          onHoverIn={() => setPrimaryHovered(true)}
          onHoverOut={() => setPrimaryHovered(false)}
          onPress={() => onActivate(false)}
          style={({ pressed }) => [
            rowStyles.primaryAction,
            cursor && rowStyles.primarySelected,
            primaryHovered && !cursor && rowStyles.primaryHovered,
            pressed && rowStyles.pressed,
          ]}
        >
          <View style={rowStyles.primaryContent}>
            <View style={[rowStyles.statusSlot, { backgroundColor: statusColor }]} />
            {logo ? (
              <Image accessibilityIgnoresInvertColors accessibilityLabel="" source={logo} style={rowStyles.logo} />
            ) : (
              <View style={rowStyles.logoFallback}><Text style={rowStyles.logoLetter}>{session.source[0]}</Text></View>
            )}
            <View style={rowStyles.identity}>
              <View style={rowStyles.titleLine}>
                <Text numberOfLines={1} style={rowStyles.title}>{session.title}</Text>
                <Chip label={sourceLabel} styles={rowStyles} />
                {!compact ? <Chip label={session.project} styles={rowStyles} /> : null}
              </View>
              <Text numberOfLines={1} style={rowStyles.subtitle}>
                {[presentation.subtitle || session.cwd, presentationNotice].filter(Boolean).join(" · ")}
              </Text>
            </View>
            <Text style={rowStyles.age}>{relativeSessionAge(session.updatedAt, now)}</Text>
            <View style={rowStyles.hotkeySlot}>
              {commandHeld && hotkeyPosition < 9 ? (
                <Text style={rowStyles.hotkey}>⌘{hotkeyPosition + 1}</Text>
              ) : null}
            </View>
          </View>
          {!hasExternalSourceAction ? (
            <View style={rowStyles.sourceColumn}>
              {sourceActionText ? (
                <Text numberOfLines={compact ? 2 : 1} style={[rowStyles.actionText, primary === "retry" ? rowStyles.linkText : primaryHovered && rowStyles.linkText]}>
                  {sourceActionText}
                </Text>
              ) : null}
            </View>
          ) : null}
        </Pressable>
        {hasExternalSourceAction ? (
          <View style={rowStyles.sourceColumn}>
            {ownerSourceText ? (
              <View style={rowStyles.sourceStack}>
                <Text numberOfLines={compact ? 2 : 1} style={[rowStyles.actionText, rowStyles.linkText]}>
                  {ownerSourceText}
                </Text>
                {retrySourceAction}
              </View>
            ) : retrySourceAction ? (
              retrySourceAction
            ) : (
              <Pressable
                accessibilityLabel={resumeState === "uncertain"
                  ? `Retry resume for ${session.title}`
                  : resumeState === "eligible" ? `Resume ${session.title} in Ghostty` : `Reopening ${session.title} in Ghostty`}
                accessibilityRole="button"
                disabled={resumeState === "reopening"}
                onHoverIn={() => setSourceHovered(true)}
                onHoverOut={() => setSourceHovered(false)}
                {...({
                  onKeyDown: (event: KeyboardEvent) => {
                    if (event.repeat || (event.key !== "Enter" && event.key !== " ")) return;
                    event.preventDefault();
                    event.stopPropagation();
                    void onResume?.();
                  },
                } as unknown as { onKeyDown: (event: KeyboardEvent) => void })}
                onPress={(event) => {
                  if (isKeyboardActivationEvent(event)) return;
                  void onResume?.();
                }}
                style={({ pressed }) => [
                  rowStyles.sourceAction,
                  resumeState !== "reopening" && sourceHovered && rowStyles.sourceHovered,
                  pressed && rowStyles.pressed,
                ]}
              >
                <Text numberOfLines={compact ? 2 : 1} style={[rowStyles.actionText, rowStyles.linkText]}>
                  {resumeState === "uncertain"
                    ? "Retry resume"
                    : resumeState === "reopening" ? "Reopening…" : compact ? "Resume Ghostty" : "Resume in Ghostty"}
                </Text>
              </Pressable>
            )}
          </View>
        ) : null}
        <View style={rowStyles.chatColumn}>
          {hasSeparateChat ? (
            <Pressable
              accessibilityLabel={`${chatLabel} for ${session.title}${readOnlyChat ? " (read-only transcript; sending and agent control are unavailable)" : ""}`}
              accessibilityRole="button"
              onHoverIn={() => setChatHovered(true)}
              onHoverOut={() => setChatHovered(false)}
              onPress={onOpenChat}
              style={({ pressed }) => [
                rowStyles.chatAction,
                chatHovered && rowStyles.chatHovered,
                pressed && rowStyles.pressed,
              ]}
            >
              <Text style={[rowStyles.chatText, chatHovered && rowStyles.linkText]}>
                {compact && !readOnlyChat ? "Chat" : chatLabel}
              </Text>
            </Pressable>
          ) : null}
        </View>
        <View style={rowStyles.moreColumn}>
          {hasMoreActions ? (
            <Pressable
              accessibilityLabel={`More actions for ${session.title}`}
              accessibilityRole="button"
              aria-expanded={moreOpen}
              nativeID={moreTriggerID}
              {...({
                onKeyDown: (event: KeyboardEvent) => {
                  if (event.repeat || (event.key !== "Enter" && event.key !== " ")) return;
                  event.preventDefault();
                  setMoreOpen((open) => !open);
                },
              } as unknown as { onKeyDown: (event: KeyboardEvent) => void })}
              onHoverIn={() => setMoreHovered(true)}
              onHoverOut={() => setMoreHovered(false)}
              onPress={(event) => {
                if (isKeyboardActivationEvent(event)) return;
                setMoreOpen((open) => !open);
              }}
              style={({ pressed }) => [
                rowStyles.moreButton,
                moreHovered && rowStyles.moreHovered,
                moreOpen && rowStyles.moreOpen,
                pressed && rowStyles.pressed,
              ]}
            >
              <Text style={rowStyles.moreButtonText}>⋯</Text>
            </Pressable>
          ) : null}
          {moreOpen ? (
            <View
              accessibilityLabel={`More actions for ${session.title} menu`}
              accessibilityRole="menu"
              nativeID={moreMenuID}
              style={[
                rowStyles.moreMenu,
                moreLayout
                  ? moreLayout as unknown as ViewStyle
                  : { top: 36 },
              ]}
            >
              {resumeReason ? (
                <View style={rowStyles.moreExplanation}>
                  <Text style={rowStyles.moreHeading}>Automatic resume unavailable</Text>
                  <Text style={rowStyles.moreReason}>{resumeReason}</Text>
                </View>
              ) : null}
              {onRemoveHistory ? (
                <MoreMenuItem
                  accessibilityLabel={removing
                    ? `Removing ${session.title} from Agent Visor`
                    : `Remove ${session.title} from Agent Visor`}
                  disabled={removing}
                  label={removing ? "Removing from Agent Visor…" : "Remove from Agent Visor"}
                  onActivate={() => {
                    setMoreOpen(false);
                    onRemoveHistory();
                  }}
                  styles={rowStyles}
                />
              ) : null}
              {onRepair ? (
                <MoreMenuItem
                  accessibilityLabel={repairing
                    ? "Repairing " + session.title
                    : session.repairKind === "working_directory"
                      ? "Locate folder for " + session.title
                      : "Repair provider references for " + session.title}
                  disabled={repairing}
                  label={repairing
                    ? "Repairing…"
                    : session.repairKind === "working_directory" ? "Locate folder" : "Repair provider references"}
                  onActivate={() => {
                    setMoreOpen(false);
                    onRepair();
                  }}
                  styles={rowStyles}
                />
              ) : null}
            </View>
          ) : null}
        </View>
      </View>
    </View>
  );
}

function MoreMenuItem({
  accessibilityLabel,
  disabled,
  label,
  onActivate,
  styles,
}: {
  accessibilityLabel: string;
  disabled: boolean;
  label: string;
  onActivate(): void;
  styles: BrowserStyles;
}) {
  return (
    <Pressable
      accessibilityLabel={accessibilityLabel}
      accessibilityRole="button"
      disabled={disabled}
      {...({
        onKeyDown: (event: KeyboardEvent) => {
          if (disabled || event.repeat || (event.key !== "Enter" && event.key !== " ")) return;
          event.preventDefault();
          event.stopPropagation();
          onActivate();
        },
      } as unknown as { onKeyDown: (event: KeyboardEvent) => void })}
      onPress={(event) => {
        if (isKeyboardActivationEvent(event)) return;
        onActivate();
      }}
      style={({ pressed }) => [
        styles.moreItem,
        pressed && styles.pressed,
      ]}
    >
      <Text style={styles.moreItemText}>{label}</Text>
    </Pressable>
  );
}

function Chip({ label, styles }: { label: string; styles: BrowserStyles }) {
  return <Text numberOfLines={1} style={styles.chip}>{label}</Text>;
}

function selectedProfileName(value: string): string {
  const basename = value.replaceAll("\\", "/").split("/").pop() ?? value;
  return basename.replace(/\.(?:toml|json|jsonl|yaml|yml)$/i, "");
}

function FooterHint({ keys, label, styles }: { keys: string; label: string; styles: BrowserStyles }) {
  return <View style={styles.footerHint}><Text style={styles.footerKeys}>{keys}</Text><Text style={styles.footerText}>{label}</Text></View>;
}

function EmptyState({ query, styles }: { query: string; styles: BrowserStyles }) {
  return (
    <View style={styles.empty}>
      <Text style={styles.emptyIcon}>{query ? "⌕" : "▤"}</Text>
      <Text style={styles.emptyTitle}>{query ? "No matching sessions" : "No sessions available"}</Text>
      <Text style={styles.emptyDetail}>
        {query ? "Try a title, project, source, or path." : "Start a session in Codex, Claude Code, Cursor, or a terminal."}
      </Text>
    </View>
  );
}

function CenteredMessage({ text, palette }: { text: string; palette: Palette }) {
  return <View style={[styles.centered, { backgroundColor: palette.background }]}><Text style={{ color: palette.muted }}>{text}</Text></View>;
}

function activateSession(
  session: SessionSummary,
  alternate: boolean,
  onOpenChat: (session: SessionSummary) => void,
  onRetryDetection: () => void,
): void {
  const action = sessionAction(session, alternate);
  if (action === "owner") void openOwner(session);
  if (action === "chat") onOpenChat(session);
  if (action === "retry") onRetryDetection();
}

async function openOwner(session: SessionSummary): Promise<void> {
  if (!session.canOpenOwner) return;
  const result = await focusSession(session.id);
  if (result.ok) return;
  window.alert(result.error ?? `Could not open this session in ${session.owner}.`);
}

function footerLabel(action: "owner" | "chat" | "retry"): string {
  if (action === "retry") return "Retry detection";
  return action === "owner" ? "Open source app" : "Open Chat";
}

function rowId(sessionId: string): string {
  return `session-row-${encodeURIComponent(sessionId)}`;
}

function agentImage(source: string): number | undefined {
  const key = source.toLocaleLowerCase().split(" ")[0] ?? "";
  return agentImages[key];
}

function lifecycleColor(tone: SessionLifecycleTone, palette: Palette): string {
  return {
    attention: palette.attention,
    ready: palette.ready,
    working: palette.working,
    neutral: palette.history,
  }[tone];
}

function createStyles(palette: Palette, scale: number, compact: boolean) {
  const font = (size: number) => size * scale;
  return StyleSheet.create({
    app: { backgroundColor: palette.background, flex: 1 },
    header: { borderBottomColor: palette.border, borderBottomWidth: 1, paddingBottom: 12, paddingHorizontal: CONTENT_RAIL_INSET, paddingTop: 32 },
    rail: contentRailStyle(),
    railRow: { ...contentRailStyle(), alignItems: "center", flexDirection: "row", gap: 10 },
    searchShell: { alignItems: "center", backgroundColor: palette.card, borderColor: palette.border, borderRadius: 10, borderWidth: 1, flex: 1, flexDirection: "row", minHeight: Math.max(40, 28 + font(12)), paddingHorizontal: 13 },
    searchFocused: { borderColor: palette.accent, borderWidth: 1.2 },
    searchIcon: { color: palette.tertiary, fontSize: font(18), fontWeight: "600" },
    search: { backgroundColor: "transparent", borderWidth: 0, color: palette.foreground, flex: 1, fontSize: font(14), outlineColor: "transparent", outlineStyle: "solid", outlineWidth: 0, paddingHorizontal: 10, paddingVertical: 8 },
    searchTrailing: { alignItems: "center", justifyContent: "center", width: 34 },
    searchHint: { color: palette.tertiary, fontSize: font(10), fontWeight: "600" },
    resultCount: { color: palette.tertiary, fontSize: font(11) },
    historyWarning: { backgroundColor: palette.card, borderColor: palette.attention, borderRadius: 8, borderWidth: 1, marginHorizontal: 10, marginTop: 8, paddingHorizontal: 10, paddingVertical: 8 },
    historyWarningText: { color: palette.attention, fontSize: font(11) },
    settings: { alignItems: "center", backgroundColor: palette.card, borderRadius: 8, height: 34, justifyContent: "center", width: 34 },
    settingsText: { color: palette.muted, fontSize: font(18) },
    scroller: { flex: 1 },
    list: { paddingBottom: 24, paddingHorizontal: CONTENT_RAIL_INSET, paddingTop: 10 },
    sectionHeader: { alignItems: "center", flexDirection: "row", gap: 7, paddingBottom: 5, paddingHorizontal: 10, paddingTop: 11 },
    sectionTitle: { color: palette.muted, fontSize: font(12), fontWeight: "600" },
    count: { backgroundColor: palette.border, borderRadius: 10, color: palette.tertiary, fontSize: font(10), fontWeight: "600", overflow: "hidden", paddingHorizontal: 6, paddingVertical: 2 },
    row: { alignItems: "stretch", flexDirection: "column", position: "relative" },
    rowMain: { alignItems: "stretch", flexDirection: "row", minHeight: Math.max(58, 40 + font(18)) },
    primaryAction: { alignItems: "center", borderColor: "transparent", borderRadius: 10, borderWidth: 1, flex: 1, flexDirection: "row", minWidth: 0, paddingLeft: 12, paddingRight: 8 },
    primaryContent: { alignItems: "center", flex: 1, flexDirection: "row", gap: 13, minWidth: 0 },
    primarySelected: { backgroundColor: palette.card, borderColor: palette.accent },
    primaryHovered: { backgroundColor: palette.card },
    pressed: { opacity: 0.72 },
    statusSlot: { borderRadius: 4, height: 8, width: 8 },
    logo: { borderRadius: 6, height: 28, width: 28 },
    logoFallback: { alignItems: "center", backgroundColor: palette.card, borderRadius: 6, height: 28, justifyContent: "center", width: 28 },
    logoLetter: { color: palette.muted, fontSize: 13, fontWeight: "700" },
    identity: { flex: 1, gap: 5, minWidth: compact ? 120 : 180 },
    titleLine: { alignItems: "center", flexDirection: "row", gap: 7, minWidth: 0 },
    title: { color: palette.foreground, flexShrink: 1, fontSize: font(14), fontWeight: "600" },
    subtitle: { color: palette.muted, fontSize: font(12) },
    chip: { backgroundColor: palette.card, borderRadius: 9, color: palette.muted, flexShrink: 0, fontSize: font(10), fontWeight: "600", overflow: "hidden", paddingHorizontal: 6, paddingVertical: 2 },
    age: { color: palette.tertiary, fontSize: font(11), fontWeight: "500", minWidth: 28, textAlign: "right" },
    hotkeySlot: { alignItems: "center", justifyContent: "center", minHeight: 24, width: 35 },
    hotkey: { backgroundColor: palette.border, borderRadius: 10, color: palette.muted, fontSize: font(10), fontWeight: "600", overflow: "hidden", paddingHorizontal: 5, paddingVertical: 3 },
    sourceColumn: { alignItems: "flex-start", justifyContent: "center", minHeight: 32, paddingHorizontal: 6, width: ROW_ACTION_SLOT_WIDTH },
    sourceStack: { alignSelf: "stretch", gap: 1, justifyContent: "center" },
    sourceAction: { borderRadius: 8, minHeight: 32, justifyContent: "center", maxWidth: "100%", paddingHorizontal: 6, paddingVertical: 8, width: "100%" },
    sourceHovered: { backgroundColor: palette.accentWash },
    actionText: { color: palette.muted, fontSize: font(11), fontWeight: "600" },
    linkText: { color: palette.accent },
    chatColumn: { alignItems: "flex-start", justifyContent: "center", paddingRight: 8, width: ROW_ACTION_SLOT_WIDTH },
    chatAction: { borderRadius: 8, minHeight: 32, paddingHorizontal: 6, paddingVertical: 8, width: "100%" },
    chatHovered: { backgroundColor: palette.accentWash },
    chatText: { color: palette.tertiary, fontSize: font(11), fontWeight: "600" },
    moreColumn: { alignItems: "center", justifyContent: "center", minHeight: 32, paddingHorizontal: 2, position: "relative", width: 44 },
    moreButton: { alignItems: "center", borderRadius: 8, height: 32, justifyContent: "center", width: 36 },
    moreHovered: { backgroundColor: palette.accentWash },
    moreOpen: { backgroundColor: palette.card },
    moreButtonText: { color: palette.muted, fontSize: font(18), fontWeight: "700", lineHeight: font(18) },
    moreMenu: { backgroundColor: palette.card, borderColor: palette.border, borderRadius: 10, borderWidth: 1, gap: 3, minWidth: 280, overflowY: "auto", padding: 8, position: "absolute", right: 0, zIndex: 20 } as unknown as ViewStyle,
    moreExplanation: { gap: 4, paddingHorizontal: 7, paddingVertical: 5 },
    moreHeading: { color: palette.muted, fontSize: font(11), fontWeight: "600" },
    moreReason: { color: palette.muted, fontSize: font(11), lineHeight: font(16), maxWidth: 320 },
    moreItem: { borderRadius: 8, minHeight: 32, justifyContent: "center", paddingHorizontal: 7, paddingVertical: 8, width: "100%" },
    moreItemText: { color: palette.accent, fontSize: font(11), fontWeight: "600" },
    loadMore: { alignItems: "center", alignSelf: "stretch", backgroundColor: palette.card, borderRadius: 8, marginHorizontal: 12, marginTop: 8, paddingVertical: 10 },
    loadMoreText: { color: palette.accent, fontSize: font(11), fontWeight: "600" },
    empty: { alignItems: "center", justifyContent: "center", minHeight: 330, padding: 24 },
    emptyIcon: { color: palette.tertiary, fontSize: 30 },
    emptyTitle: { color: palette.foreground, fontSize: font(16), fontWeight: "600", marginTop: 12 },
    emptyDetail: { color: palette.muted, fontSize: font(12), marginTop: 8, textAlign: "center" },
    footer: { borderTopColor: palette.border, borderTopWidth: 1, minHeight: 42, paddingHorizontal: CONTENT_RAIL_INSET, paddingVertical: 9 },
    footerRail: { alignItems: scale > 1.6 ? "flex-start" : "center", flexDirection: scale > 1.6 ? "column" : "row" },
    footerGroup: { alignItems: "center", flexDirection: "row", flexWrap: scale > 1.6 ? "wrap" : "nowrap", gap: 16 },
    footerSpacer: { display: scale > 1.6 ? "none" : "flex", flex: 1, minWidth: 8 },
    footerHint: { alignItems: "center", flexDirection: "row", gap: 5 },
    footerKeys: { color: palette.muted, fontSize: font(10), fontWeight: "600" },
    footerText: { color: palette.tertiary, fontSize: font(10) },
  });
}

const styles = StyleSheet.create({
  visible: { flex: 1 },
  centered: { alignItems: "center", flex: 1, justifyContent: "center" },
});
