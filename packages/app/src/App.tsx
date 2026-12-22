import { useEffect, useMemo } from "react";
import { useColorScheme } from "react-native";
import { QuickSwitcher } from "./QuickSwitcher";
import { Settings } from "./Settings";
import { palettes, type Palette } from "./theme";
import { useNativeServices } from "./use-native-services";

/** One renderer bundle; the preload tells it which window it fills. */
export function App() {
  return window.agentVisor?.view === "settings" ? <SettingsWindow /> : <SwitcherWindow />;
}

function SwitcherWindow() {
  const nativeServices = useNativeServices();
  const palette = useAppearance(nativeServices.state?.settings.appearance);
  return <QuickSwitcher nativeServices={nativeServices} palette={palette} />;
}

function SettingsWindow() {
  const nativeServices = useNativeServices();
  const palette = useAppearance(nativeServices.state?.settings.appearance);
  const { act } = nativeServices;
  useEffect(() => window.agentVisor?.onNavigate((action) => {
    if (action.page === "settings" && action.checkUpdates) act("check_updates");
  }), [act]);
  return (
    <Settings
      act={nativeServices.act}
      error={nativeServices.error}
      palette={palette}
      state={nativeServices.state}
      setAgentConnection={nativeServices.setAgentConnection}
      update={nativeServices.update}
    />
  );
}

/** Resolve the palette and keep the native window material on the same appearance. */
function useAppearance(appearance: "system" | "light" | "dark" | undefined): Palette {
  const systemScheme = useColorScheme();
  useEffect(() => {
    if (appearance) window.agentVisor?.setAppearance?.(appearance);
  }, [appearance]);
  return useMemo(() => palettes[
    !appearance || appearance === "system" ? (systemScheme === "dark" ? "dark" : "light") : appearance
  ], [appearance, systemScheme]);
}
