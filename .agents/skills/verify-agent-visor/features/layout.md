# Menu layout and displays

Use [Launch and Doctor](../SKILL.md#launch) first. Attach to the development build with the existing profile. Allow about a minute without keyboard or pointer input. Close popovers, leave the pointer below the menu bar and make the selected display active. Use two independent displays, an existing specific pill display selection, and enough real sessions for overflow under a short foreground menu. Never change preferences, inject pills or open extra conversations to force a pass.

```sh
.agents/skills/verify-agent-visor/scripts/verify.mjs doctor layout
.agents/skills/verify-agent-visor/scripts/verify.mjs layout
```

Doctor only reads the desktop. The second command compiles temporary AppKit windows in separate processes. Each window provides a known menu and focus target. The real Agent Visor helper remains responsible for placement, visibility and overflow. Stop on interference and retain every report. Only repeat when the desktop is idle.

## Read the report

- **Menu.** Compare visible WindowServer panels with accessible helper controls. Measure the end of the foreground menu before, during and after expanding it. Check for panel intersections, placement off the selected menu bar, and menu overlap. Coordinates are points from the display's left edge.
- **Switching.** Alternate apps on different displays for three round trips plus a fourth around remote fullscreen. Confirm the focused window on each destination. Include the samples taken during remote fullscreen entry and exit. Check the entire sampled interval for missing panels or a jump entirely to the right even if it recovers. A final screenshot alone misses that regression.
- **Tray.** Inspect status items via `AXExtrasMenuBar`, including accessory apps and the helper itself. A negative gap means overlap. If panels cross the last observed tray boundary in motion, the probe brackets a fresh reading of the leading icon with two panel samples. Missing live evidence leaves that crossing inconclusive. Report the minimum observed gap and the number of stages with icons. macOS may withhold the dimmed display's tray. Never substitute the other display's tray. The older packing guide describes 16 points of clearance. The native controller uses the measured boundary directly.
- **Fullscreen.** Require the focused test window to cover the intended screen and report `AXFullScreen`. On the other monitor pills must remain visible. On the selected monitor check rest, top-edge reveal, retreat and exit. With Show on demand expect hidden, visible, hidden, visible. Always show stays visible. Always hide stays hidden until exit. Only the configured policy is exercised.
- **Overflow.** Press the real `+N` control through Accessibility. Compare its announced count to the default session rows, check the search field and unchanged panel frames, then dismiss without choosing a session. The search catalogue may be larger than N.

Inspect `checks` separately. Missing evidence, unconfirmed focus, or incomplete cleanup cannot pass. A confirmed failure takes precedence. Allow the temporary windows to exit. Check the original foreground app and pointer restoration in `observation.cleanup`. Leave the running app and settings unchanged.

This samples focus changes and steady-state tray geometry. It does not disconnect hardware, inject Accessibility failures, verify the contents of individual overflow conversations or test every frame between samples.
