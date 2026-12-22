import { describe, expect, it } from "vitest";
import {
  appearanceFromRenderer,
  rendererArguments,
  switcherBounds,
  switcherContentHeight,
  switcherDismissFocus,
  switcherHideReason,
  switcherOpenerAction,
} from "./windows.js";

describe("switcher placement", () => {
  it("centers on the work area with its top at 20% of the height", () => {
    expect(switcherBounds({ x: 0, y: 25, width: 1440, height: 875 }, 400)).toEqual({
      x: 360, y: 200, width: 720, height: 400,
    });
  });

  it("places on a secondary display with negative origins", () => {
    expect(switcherBounds({ x: -1920, y: -200, width: 1920, height: 1080 }, 300)).toEqual({
      x: -1320, y: 16, width: 720, height: 300,
    });
  });

  it("keeps a tall switcher and a narrow display on screen", () => {
    expect(switcherBounds({ x: 0, y: 0, width: 1000, height: 600 }, 900)).toEqual({
      x: 140, y: 120, width: 720, height: 464,
    });
    expect(switcherBounds({ x: 0, y: 0, width: 600, height: 800 }, 200)).toEqual({
      x: 16, y: 160, width: 568, height: 200,
    });
  });

  it("accepts only finite content heights within bounds", () => {
    expect(switcherContentHeight(412.2)).toBe(413);
    expect(switcherContentHeight(10)).toBe(96);
    expect(switcherContentHeight(1e9)).toBe(2_000);
    for (const value of [Number.NaN, Infinity, "300", undefined, null]) {
      expect(switcherContentHeight(value)).toBeUndefined();
    }
  });
});

describe("renderer view routing", () => {
  it("selects the view and material through preload arguments, not the URL", () => {
    const url = "ws://127.0.0.1:1234/?token=fixture";
    expect(rendererArguments("switcher", url, true)).toEqual([
      `--agent-visor-daemon=${url}`, "--agent-visor-view=switcher", "--agent-visor-vibrancy",
    ]);
    expect(rendererArguments("settings", url, false)).toEqual([
      `--agent-visor-daemon=${url}`, "--agent-visor-view=settings",
    ]);
  });

  it("validates renderer requests", () => {
    expect(switcherHideReason("dismiss")).toBe("dismiss");
    expect(switcherHideReason("opened")).toBe("opened");
    expect(switcherHideReason("close")).toBeUndefined();
    expect(appearanceFromRenderer("dark")).toBe("dark");
    expect(appearanceFromRenderer("sepia")).toBeUndefined();
  });
});

describe("switcher openers", () => {
  it("shows for every opener and hides only a visible, focused switcher on toggle", () => {
    for (const visible of [false, true]) {
      for (const focused of [false, true]) {
        expect(switcherOpenerAction("open_sessions", { visible, focused })).toBe("show");
        expect(switcherOpenerAction("toggle_sessions", { visible, focused }))
          .toBe(visible && focused ? "hide" : "show");
      }
    }
  });

  it("returns focus to Settings or to the previous app after a dismissal", () => {
    expect(switcherDismissFocus({ platform: "darwin", previousFocus: "settings" })).toBe("focus_settings");
    expect(switcherDismissFocus({ platform: "darwin", previousFocus: "other_app" })).toBe("hide_app");
    expect(switcherDismissFocus({ platform: "darwin", previousFocus: "other_window" })).toBe("none");
    expect(switcherDismissFocus({ platform: "linux", previousFocus: "other_app" })).toBe("none");
  });
});
