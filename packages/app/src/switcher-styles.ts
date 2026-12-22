import { StyleSheet, type ViewStyle } from "react-native";
import { SWITCHER_VISIBLE_ROWS } from "./switcher-model";
import type { Palette } from "./theme";

export type SwitcherStyles = ReturnType<typeof createStyles>;

/** Height the ⌘K menu needs, so the result area can make room for it. */
export function menuContentHeight(actions: number, note: boolean, scale: number): number {
  return Math.round((44 + actions * 32 + (note ? 52 : 0)) * scale) + 24;
}

export function createStyles(palette: Palette, scale: number, vibrancy: boolean) {
  const size = (value: number) => Math.round(value * scale);
  const rowHeight = size(46);
  return StyleSheet.create({
    root: {
      // The page container is a row flexbox; without this the root would
      // stretch to the window and report the window's height back as content.
      alignSelf: "flex-start",
      backgroundColor: vibrancy ? palette.translucent : palette.background,
      overflow: "hidden",
      position: "relative",
      width: "100%",
    },
    searchBar: { alignItems: "center", flexDirection: "row", gap: size(10), height: size(54), paddingHorizontal: size(18) },
    searchIcon: { color: palette.tertiary, fontSize: size(20), fontWeight: "600", lineHeight: size(24) },
    search: {
      backgroundColor: "transparent", borderWidth: 0, color: palette.foreground, flex: 1, fontSize: size(18),
      height: size(30), outlineStyle: "none", padding: 0,
    } as unknown as ViewStyle,
    searchCount: { color: palette.tertiary, fontSize: size(11) },
    separator: { backgroundColor: palette.separator, height: 1 },
    notice: {
      backgroundColor: palette.accentWash, borderLeftColor: palette.attention, borderLeftWidth: 3,
      marginHorizontal: size(10), marginTop: size(8), paddingHorizontal: size(10), paddingVertical: size(6),
      borderRadius: 6,
    },
    noticeText: { color: palette.foreground, fontSize: size(12), lineHeight: size(16) },
    list: { maxHeight: rowHeight * SWITCHER_VISIBLE_ROWS + size(12) },
    listContent: { paddingHorizontal: size(6), paddingVertical: size(6) },
    row: {
      alignItems: "center", borderRadius: size(8), flexDirection: "row", gap: size(10), height: rowHeight,
      paddingHorizontal: size(10),
    },
    rowSelected: { backgroundColor: palette.selection },
    statusDots: { alignItems: "center", flexDirection: "row", flexShrink: 0, gap: 2, width: 15 },
    statusDot: { borderRadius: 4, height: 8, width: 8 },
    statusSatelliteDot: { borderRadius: 2.5, height: 5, width: 5 },
    logoSlot: { height: size(22), width: size(22) },
    logo: { borderRadius: size(5), height: size(22), width: size(22) },
    logoFallback: {
      alignItems: "center", backgroundColor: palette.card, borderRadius: size(5), height: size(22),
      justifyContent: "center", width: size(22),
    },
    logoLetter: { color: palette.muted, fontSize: size(12), fontWeight: "700" },
    identity: { flex: 1, gap: size(1), minWidth: 0 },
    dimmed: { opacity: 0.5 },
    title: { color: palette.foreground, fontSize: size(14), fontWeight: "600", lineHeight: size(18) },
    meta: { color: palette.muted, fontSize: size(12), lineHeight: size(16) },
    hotkey: {
      backgroundColor: palette.border, borderRadius: 6, color: palette.muted, fontSize: size(10),
      fontWeight: "600", overflow: "hidden", paddingHorizontal: size(5), paddingVertical: size(2),
    },
    moreRow: { alignItems: "center", height: size(34), justifyContent: "center" },
    moreText: { color: palette.accent, fontSize: size(12), fontWeight: "600" },
    empty: { alignItems: "center", gap: size(6), justifyContent: "center", paddingHorizontal: size(24), paddingVertical: size(30) },
    emptyTitle: { color: palette.foreground, fontSize: size(15), fontWeight: "600" },
    emptyDetail: { color: palette.muted, fontSize: size(12), textAlign: "center" },
    footer: { alignItems: "center", flexDirection: "row", gap: size(12), height: size(38), paddingLeft: size(16), paddingRight: size(8) },
    hints: { alignItems: "center", flex: 1, flexDirection: "row", gap: size(16), minWidth: 0, overflow: "hidden" },
    hint: { alignItems: "center", flexDirection: "row", flexShrink: 1, gap: size(6), minWidth: 0 },
    hintKeys: {
      backgroundColor: palette.accentWash, borderRadius: 4, color: palette.muted, fontSize: size(11),
      fontWeight: "700", overflow: "hidden", paddingHorizontal: size(5), paddingVertical: size(1),
    },
    hintLabel: { color: palette.muted, flexShrink: 1, fontSize: size(12) },
    gear: { alignItems: "center", borderRadius: 6, height: size(28), justifyContent: "center", width: size(30) },
    gearHovered: { backgroundColor: palette.accentWash },
    gearText: { color: palette.muted, fontSize: size(16), lineHeight: size(18) },
    menu: {
      backgroundColor: palette.background, borderColor: palette.border, borderRadius: size(10), borderWidth: 1,
      bottom: size(38) + 6, maxWidth: "94%", padding: size(6), position: "absolute", right: size(10), width: size(300),
      boxShadow: "0 8px 28px rgba(0, 0, 0, 0.22)",
    } as unknown as ViewStyle,
    menuTitle: {
      color: palette.tertiary, fontSize: size(11), fontWeight: "600", paddingBottom: size(6),
      paddingHorizontal: size(8), paddingTop: size(4),
    },
    menuNote: { color: palette.muted, fontSize: size(11), lineHeight: size(15), paddingBottom: size(6), paddingHorizontal: size(8) },
    menuItem: {
      alignItems: "center", borderRadius: size(6), flexDirection: "row", height: size(32),
      justifyContent: "space-between", paddingHorizontal: size(8),
    },
    menuItemSelected: { backgroundColor: palette.selection },
    menuItemText: { color: palette.foreground, fontSize: size(13) },
    menuKeys: { color: palette.tertiary, fontSize: size(11), fontWeight: "600" },
    disabledText: { color: palette.tertiary },
  });
}
