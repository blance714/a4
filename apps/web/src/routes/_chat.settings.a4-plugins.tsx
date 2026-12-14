import { createFileRoute } from "@tanstack/react-router";
import { A4PluginsSettingsPanel } from "../a4Plugins/A4PluginsSettingsPanel";

export const Route = createFileRoute("/_chat/settings/a4-plugins")({
  component: A4PluginsSettingsPanel,
});
