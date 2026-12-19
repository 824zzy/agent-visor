import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Image,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
} from "react-native";
import type {
  AppSettingsPatch,
  HistoryRepairSelection,
  NativeServicesState,
  SessionLifecycleTone,
  SessionSummary,
} from "@agent-visor/protocol";
import { withResumeAttemptStates, type LocalResumeAttemptState } from "./session-presentation";
import {
  changeContentScale,
  escapeStep,
  firstEnabledAction,
  moveMenuIndex,
  moveSessionCursor,
  reconcileSessionCursor,
  resumeAvailability,
  shouldLoadMoreSaved,
  switcherActionMenu,
  switcherCommand,
  switcherHints,
  switcherResults,
  switcherRow,
  type SwitcherAction,
} from "./switcher-model";
import { createStyles, menuContentHeight, type SwitcherStyles } from "./switcher-styles";
import type { Palette } from "./theme";
import { useSessionHistory } from "./use-session-history";
import {
  focusSession,
  mergeSessionHistory,
  resumeSession as requestResumeSession,
  useSessionSnapshot,
} from "./use-session-snapshot";

const agentImages: Record<string, number> = {
  antigravity: require("../assets/agents/antigravity.png"),
  auggie: require("../assets/agents/auggie.png"),
  claude: require("../assets/agents/claude.png"),
  codex: require("../assets/agents/codex.png"),
  cursor: require("../assets/agents/cursor.png"),
  pi: require("../assets/agents/pi.png"),
};

type NativeServices = {
  state?: NativeServicesState;
  update(patch: AppSettingsPatch): void;
};
type Styles = SwitcherStyles;
type Menu = { sessionId: string; index: number };

export function QuickSwitcher({ nativeServices, palette }: { nativeServices: NativeServices; palette: Palette }) {
  const connection = useSessionSnapshot();
  const [query, setQuery] = useState("");
  const liveSessions = connection.status === "connected" ? connection.snapshot.sessions : noSessions;
  const liveIds = useMemo(() => liveSessions.map(({ id }) => id), [liveSessions]);
  const history = useSessionHistory(query, liveIds);
  const [resumeStates, setResumeStates] = useState<Record<string, LocalResumeAttemptState>>({});
  const sessions = useMemo(
    () => withResumeAttemptStates(mergeSessionHistory(liveSessions, history.page), resumeStates),
    [history.page, liveSessions, resumeStates],
  );
  const [now, setNow] = useState(() => new Date());
  const results = useMemo(() => switcherResults(sessions, query, now), [now, query, sessions]);
  const visibleIds = useMemo(() => results.map(({ id }) => id), [results]);
  const visibleKey = visibleIds.join("\0");
  const [cursorId, setCursorId] = useState<string>();
  const [menu, setMenu] = useState<Menu>();
  const [notices, setNotices] = useState<string[]>([]);
  const [commandHeld, setCommandHeld] = useState(false);
  const [contentScale, setContentScale] = useState(1);
  const [showSerial, setShowSerial] = useState(0);
  const searchRef = useRef<TextInput>(null);
  const previous = useRef({ query, ids: [] as string[], showSerial });
  const pointerMoved = useRef(false);
  const opening = useRef<string | undefined>(undefined);
  const styles = useMemo(() => createStyles(palette, contentScale, window.agentVisor?.vibrancy === true),
    [contentScale, palette]);
  const cursorIndex = cursorId ? visibleIds.indexOf(cursorId) : -1;
  const cursorSession = cursorIndex >= 0 ? results[cursorIndex] : undefined;
  const menuSession = menu ? results.find(({ id }) => id === menu.sessionId) : undefined;
  const menuContent = menuSession ? switcherActionMenu(menuSession, {
    removing: history.removingSessionID === menuSession.id,
    repairing: history.repairingSessionID === menuSession.id,
  }) : undefined;
  const persistedScale = nativeServices.state?.settings.contentScale;
  const { update } = nativeServices;

  useEffect(() => {
    if (persistedScale !== undefined) setContentScale(persistedScale);
  }, [persistedScale]);

  const adjustScale = useCallback((delta: -0.1 | 0 | 0.1) => {
    setContentScale((scale) => {
      const next = changeContentScale(scale, delta);
      update({ contentScale: next });
      return next;
    });
  }, [update]);

  const addNotice = useCallback((text: string | undefined) => {
    if (text) setNotices((current) => current.includes(text) ? current : [...current, text].slice(-3));
  }, []);
  useEffect(() => addNotice(history.removeError), [addNotice, history.removeError]);
  useEffect(() => addNotice(history.repairError), [addNotice, history.repairError]);

  const reveal = (id: string | undefined) => {
    if (!id || typeof document === "undefined") return;
    requestAnimationFrame(() => document.getElementById(rowId(id))?.scrollIntoView({ block: "nearest" }));
  };

  // Keep the cursor on its session across background updates; reset it to the
  // first result when the query changes or the switcher is shown again.
  useEffect(() => {
    const reset = previous.current.query !== query || previous.current.showSerial !== showSerial;
    const decision = reconcileSessionCursor(cursorId, previous.current.ids, visibleIds, reset ? "reset" : "background");
    setCursorId(decision.cursorId);
    reveal(decision.revealId);
    previous.current = { query, ids: visibleIds, showSerial };
  }, [query, showSerial, visibleKey]);

  useEffect(() => setMenu(undefined), [query]);
  useEffect(() => {
    if (menu && !menuSession) setMenu(undefined);
  }, [menu, menuSession]);

  useEffect(() => {
    if (shouldLoadMoreSaved({
      cursorIndex,
      count: visibleIds.length,
      hasMore: Boolean(history.page?.nextCursor),
      loading: history.loadingMore,
    })) history.loadMore();
  }, [cursorIndex, history.loadingMore, history.page?.nextCursor, visibleIds.length]);

  useEffect(() => window.agentVisor?.onNavigate((action) => {
    if (action.page === "scale") {
      adjustScale(action.delta);
      return;
    }
    if (action.page !== "sessions") return;
    setNow(new Date());
    setMenu(undefined);
    setNotices(action.notice ? [action.notice] : []);
    setShowSerial((serial) => serial + 1);
    focusSearch(true);
  }), [adjustScale]);

  useEffect(() => {
    focusSearch(false);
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

  function focusSearch(selectAll: boolean): void {
    requestAnimationFrame(() => {
      const input = searchRef.current as unknown as HTMLInputElement | null;
      input?.focus();
      if (selectAll) input?.select?.();
    });
  }

  const hide = (reason: "dismiss" | "opened") => {
    setMenu(undefined);
    window.agentVisor?.hideSwitcher?.(reason);
  };

  const open = async (session: SessionSummary | undefined): Promise<void> => {
    if (!session?.canOpenOwner || opening.current) return;
    opening.current = session.id;
    setNotices([]);
    try {
      const result = await focusSession(session.id);
      if (result.ok) {
        hide("opened");
        return;
      }
      addNotice(result.error ?? `Could not open this session in ${session.owner}.`);
      window.agentVisor?.revealSwitcher?.();
    } finally {
      opening.current = undefined;
    }
  };

  const resume = async (session: SessionSummary | undefined): Promise<void> => {
    if (!session || resumeAvailability(session) !== "ready") return;
    const id = session.id;
    const clearState = () => setResumeStates((current) => {
      const next = { ...current };
      delete next[id];
      return next;
    });
    setMenu(undefined);
    setNotices([]);
    setResumeStates((current) => ({ ...current, [id]: "reopening" }));
    const result = await requestResumeSession(id);
    if (result.ok) {
      clearState();
      hide("opened");
      return;
    }
    addNotice(result.error ?? (result.state === "unavailable"
      ? "Resume is unavailable for this session."
      : "Agent Visor could not confirm that the session reopened."));
    if (result.state === "unavailable") clearState();
    else setResumeStates((current) => ({ ...current, [id]: result.state === "joined" ? "reopening" : "uncertain" }));
    window.agentVisor?.revealSwitcher?.();
  };

  const beginRepair = async (session: SessionSummary): Promise<void> => {
    if (session.repairKind === "working_directory") {
      const picked = await window.agentVisor?.pickRepairPath?.("workingDirectory");
      history.repair(session.id, picked ? { kind: "working_directory", cwd: picked } : null);
      return;
    }
    const selection: Extract<HistoryRepairSelection, { kind: "provider" }> = { kind: "provider" };
    for (const field of session.repairFields ?? ["executable"]) {
      const picked = await window.agentVisor?.pickRepairPath?.(field);
      if (!picked) {
        history.repair(session.id, null);
        return;
      }
      if (field === "executable") selection.executableRef = picked;
      else if (field === "configRoot") selection.configRootRef = picked;
      else if (field === "settingsFile") selection.settingsFileRef = picked;
      else if (session.source === "Codex") selection.profileFileRef = picked;
      else selection.profileRef = selectedProfileName(picked);
    }
    history.repair(session.id, selection);
  };

  const runAction = (session: SessionSummary, action: SwitcherAction | undefined) => {
    if (!action || action.disabled) return;
    setMenu(undefined);
    setNotices([]);
    if (action.id === "resume") void resume(session);
    else if (action.id === "remove") history.remove(session.id);
    else void beginRepair(session);
  };

  const toggleMenu = () => {
    if (menu) {
      setMenu(undefined);
      return;
    }
    if (!cursorSession) return;
    const content = switcherActionMenu(cursorSession);
    if (!content.actions.length && !content.note) return;
    setMenu({ sessionId: cursorSession.id, index: firstEnabledAction(content.actions) });
  };

  const moveCursor = (offset: -1 | 1) => {
    if (menu && menuContent) {
      setMenu({ ...menu, index: moveMenuIndex(menu.index, menuContent.actions, offset) });
      return;
    }
    const decision = moveSessionCursor(cursorId, visibleIds, offset);
    setCursorId(decision.cursorId);
    reveal(decision.revealId);
  };

  const keyHandler = useRef<(event: KeyboardEvent) => void>(() => {});
  keyHandler.current = (event: KeyboardEvent) => {
    setCommandHeld(event.metaKey);
    if (event.isComposing) return;
    pointerMoved.current = false;
    const command = switcherCommand(event);
    if (!command) return;
    event.preventDefault();
    if (command.type === "move") moveCursor(command.offset);
    else if (command.type === "open") {
      if (menu && menuSession && menuContent) runAction(menuSession, menuContent.actions[menu.index]);
      else void open(cursorSession);
    } else if (command.type === "resume") void resume(menuSession ?? cursorSession);
    else if (command.type === "actions") toggleMenu();
    else if (command.type === "escape") {
      const step = escapeStep({ menuOpen: Boolean(menu), query });
      if (step === "close_menu") setMenu(undefined);
      else if (step === "clear_query") setQuery("");
      else hide("dismiss");
    } else if (command.type === "hotkey") void open(results[command.position]);
    else if (command.type === "focus_search") focusSearch(true);
    else if (command.type === "settings") {
      setMenu(undefined);
      window.agentVisor?.openSettings?.();
    } else adjustScale(command.delta);
  };

  useEffect(() => {
    const keyDown = (event: KeyboardEvent) => keyHandler.current(event);
    const keyUp = (event: KeyboardEvent) => setCommandHeld(event.metaKey);
    const blur = () => setCommandHeld(false);
    const pointer = () => { pointerMoved.current = true; };
    // Capture: React Native Web's TextInput stops key events from bubbling.
    window.addEventListener("keydown", keyDown, true);
    window.addEventListener("keyup", keyUp, true);
    window.addEventListener("blur", blur);
    window.addEventListener("mousemove", pointer);
    return () => {
      window.removeEventListener("keydown", keyDown, true);
      window.removeEventListener("keyup", keyUp, true);
      window.removeEventListener("blur", blur);
      window.removeEventListener("mousemove", pointer);
    };
  }, []);

  const hints = switcherHints(cursorSession);
  const warning = history.page?.historyWarning;
  const hasMoreSaved = Boolean(history.page?.nextCursor);
  const menuHeight = menuContent ? menuContentHeight(menuContent.actions.length, Boolean(menuContent.note), contentScale) : 0;

  return (
    <View
      nativeID="switcher-root"
      onLayout={(event) => window.agentVisor?.resizeSwitcher?.(Math.ceil(event.nativeEvent.layout.height))}
      style={styles.root}
    >
      <View style={styles.searchBar}>
        <Text aria-hidden style={styles.searchIcon}>⌕</Text>
        <TextInput
          accessibilityLabel="Search sessions"
          autoCapitalize="none"
          autoCorrect={false}
          onChangeText={setQuery}
          placeholder="Search sessions…"
          placeholderTextColor={palette.tertiary}
          ref={searchRef}
          spellCheck={false}
          style={styles.search}
          value={query}
          {...webProps({
            "aria-activedescendant": cursorId ? rowId(cursorId) : undefined,
            "aria-controls": "switcher-results",
            "aria-expanded": true,
            role: "combobox",
          })}
        />
        {query ? (
          <Text accessibilityLabel={`${visibleIds.length} search results`} style={styles.searchCount}>
            {history.status === "loading" ? "Searching…" : `${visibleIds.length} ${visibleIds.length === 1 ? "result" : "results"}`}
          </Text>
        ) : null}
      </View>
      <View style={styles.separator} />
      {[...(warning ? [warning] : []), ...notices].map((text) => (
        <View key={text} role="alert" style={styles.notice}>
          <Text numberOfLines={2} style={styles.noticeText}>{text}</Text>
        </View>
      ))}
      <View style={menuHeight ? { minHeight: menuHeight } : undefined}>
        {connection.status !== "connected" ? (
          <EmptyState
            detail={connection.status === "failed" ? "Agent Visor will keep trying." : ""}
            styles={styles}
            title={connection.status === "failed" ? "Unable to connect to Agent Visor" : "Connecting to Agent Visor…"}
          />
        ) : results.length ? (
          <ScrollView
            nativeID="switcher-results"
            onScroll={(event) => {
              const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
              if (hasMoreSaved && !history.loadingMore
                && contentOffset.y + layoutMeasurement.height >= contentSize.height - styles.row.height * 2) {
                history.loadMore();
              }
            }}
            scrollEventThrottle={100}
            style={styles.list}
            contentContainerStyle={styles.listContent}
            {...webProps({ role: "listbox", "aria-label": "Sessions" })}
          >
            {results.map((session, index) => (
              <SwitcherRowView
                commandHeld={commandHeld}
                index={index}
                key={session.id}
                now={now}
                onHover={() => {
                  if (pointerMoved.current) setCursorId(session.id);
                }}
                onPress={() => {
                  setCursorId(session.id);
                  focusSearch(false);
                  void open(session);
                }}
                palette={palette}
                selected={session.id === cursorId}
                session={session}
                styles={styles}
              />
            ))}
            {hasMoreSaved || history.loadingMore ? (
              <Pressable
                accessibilityLabel={history.loadingMore ? "Loading more Saved" : "Show more Saved"}
                accessibilityRole="button"
                disabled={history.loadingMore}
                tabIndex={-1}
                onPress={history.loadMore}
                style={styles.moreRow}
              >
                <Text style={styles.moreText}>{history.loadingMore ? "Loading more Saved…" : "Show more Saved"}</Text>
              </Pressable>
            ) : null}
          </ScrollView>
        ) : (
          <EmptyState
            detail={query ? "Try a title, project, agent, or folder." : "Start a session in Codex, Claude Code, Cursor, Pi, or a terminal."}
            styles={styles}
            title={query ? "No matching sessions" : "No agent sessions yet"}
          />
        )}
      </View>
      <View style={styles.separator} />
      <View style={styles.footer}>
        <View style={styles.hints}>
          {hints.map((hint) => (
            <View key={hint.keys} style={styles.hint}>
              <Text style={styles.hintKeys}>{hint.keys}</Text>
              <Text numberOfLines={1} style={styles.hintLabel}>{hint.label}</Text>
            </View>
          ))}
        </View>
        <GearButton styles={styles} />
      </View>
      {menu && menuSession && menuContent ? (
        <View
          accessibilityLabel={`Actions for ${menuSession.title}`}
          role="menu"
          style={styles.menu}
        >
          <Text numberOfLines={1} style={styles.menuTitle}>{menuSession.title}</Text>
          {menuContent.note ? (
            <Text style={styles.menuNote}>Automatic resume unavailable. {menuContent.note}</Text>
          ) : null}
          {menuContent.actions.map((action, index) => (
            <Pressable
              accessibilityLabel={action.label}
              disabled={action.disabled}
              tabIndex={-1}
              key={action.id}
              onHoverIn={() => setMenu({ ...menu, index })}
              onPress={() => runAction(menuSession, action)}
              role="menuitem"
              style={[styles.menuItem, index === menu.index && !action.disabled && styles.menuItemSelected]}
            >
              <Text style={[styles.menuItemText, action.disabled && styles.disabledText]}>{action.label}</Text>
              {action.id === "resume" && !action.disabled ? <Text style={styles.menuKeys}>⇧↩</Text> : null}
            </Pressable>
          ))}
        </View>
      ) : null}
    </View>
  );
}

function SwitcherRowView({
  commandHeld,
  index,
  now,
  onHover,
  onPress,
  palette,
  selected,
  session,
  styles,
}: {
  commandHeld: boolean;
  index: number;
  now: Date;
  onHover(): void;
  onPress(): void;
  palette: Palette;
  selected: boolean;
  session: SessionSummary;
  styles: Styles;
}) {
  const row = switcherRow(session, now);
  const logo = agentImage(session.source);
  const statusColor = row.inactive ? palette.history : lifecycleColor(row.tone, palette);
  return (
    <Pressable
      accessibilityLabel={row.accessibilityLabel}
      aria-selected={selected}
      tabIndex={-1}
      nativeID={rowId(session.id)}
      onHoverIn={onHover}
      onPress={onPress}
      role="option"
      style={[styles.row, selected && styles.rowSelected]}
      // Pressable owns aria-disabled for its own disabled state; a dimmed row
      // stays hoverable and selectable, so mark it through the fallback prop.
      {...webProps({ accessibilityDisabled: row.dimmed || undefined })}
    >
      <View style={[styles.statusDot, { backgroundColor: statusColor }]} />
      <View style={[styles.logoSlot, row.dimmed && styles.dimmed]}>
        {logo ? (
          <Image accessibilityIgnoresInvertColors aria-hidden source={logo} style={styles.logo} />
        ) : (
          <View style={styles.logoFallback}><Text style={styles.logoLetter}>{session.source[0]}</Text></View>
        )}
      </View>
      <View style={[styles.identity, row.dimmed && styles.dimmed]}>
        <Text numberOfLines={1} style={styles.title}>{row.title}</Text>
        <Text numberOfLines={1} style={styles.meta}>{row.meta}</Text>
      </View>
      {commandHeld && index < 9 ? <Text style={styles.hotkey}>⌘{index + 1}</Text> : null}
    </Pressable>
  );
}

function GearButton({ styles }: { styles: Styles }) {
  const [hovered, setHovered] = useState(false);
  return (
    <Pressable
      accessibilityLabel="Settings"
      accessibilityRole="button"
      tabIndex={-1}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      onPress={() => window.agentVisor?.openSettings?.()}
      style={[styles.gear, hovered && styles.gearHovered]}
    >
      <Text style={styles.gearText}>⚙</Text>
    </Pressable>
  );
}

function EmptyState({ title, detail, styles }: { title: string; detail: string; styles: Styles }) {
  return (
    <View style={styles.empty}>
      <Text style={styles.emptyTitle}>{title}</Text>
      {detail ? <Text style={styles.emptyDetail}>{detail}</Text> : null}
    </View>
  );
}

const noSessions: SessionSummary[] = [];

/** Pass web-only ARIA attributes that React Native's types do not model. */
function webProps(props: Record<string, unknown>): object {
  return props;
}

function selectedProfileName(value: string): string {
  const basename = value.replaceAll("\\", "/").split("/").pop() ?? value;
  return basename.replace(/\.(?:toml|json|jsonl|yaml|yml)$/i, "");
}

export function rowId(sessionId: string): string {
  return `session-row-${encodeURIComponent(sessionId)}`;
}

function agentImage(source: string): number | undefined {
  return agentImages[source.toLocaleLowerCase().split(" ")[0] ?? ""];
}

function lifecycleColor(tone: SessionLifecycleTone, palette: Palette): string {
  return {
    attention: palette.dotAttention,
    ready: palette.dotReady,
    working: palette.dotWorking,
    neutral: palette.dotNeutral,
  }[tone];
}
