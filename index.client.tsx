import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { ConsoleScreen } from "./client/screens/ConsoleScreen";
import { CpaSettingsScreen } from "./client/settings/CpaSettingsScreen";

function ConsoleItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Network"
      label="CLIProxyAPI"
      active={currentScreen?.screenId === "console"}
      onPress={() => openScreen({ screenId: "console" })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  client.addScreen({ id: "console", title: "CLIProxyAPI", Component: ConsoleScreen });
  client.addSidebarHeaderItem({ id: "console", title: "CLIProxyAPI", Component: ConsoleItem });
  client.addSettingsScreen({ id: "cpa", title: "CLIProxyAPI", icon: "Network", Component: CpaSettingsScreen });
  return () => {};
}
