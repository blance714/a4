import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { useEffect } from "react";
import { create } from "zustand";

import { fetchA4ActivePanels } from "../a4Plugins/client";
import type { A4ActivePluginPanelInfo } from "../a4Plugins/types";

const EMPTY_PANELS: ReadonlyArray<A4ActivePluginPanelInfo> = [];

interface A4PanelRegistryState {
  readonly panelsByEnvironment: Readonly<Record<string, ReadonlyArray<A4ActivePluginPanelInfo>>>;
  readonly loadedEnvironments: Readonly<Record<string, boolean>>;
  readonly setPanels: (
    environmentId: string,
    panels: ReadonlyArray<A4ActivePluginPanelInfo>,
  ) => void;
}

export const useA4PanelRegistryStore = create<A4PanelRegistryState>((set) => ({
  panelsByEnvironment: {},
  loadedEnvironments: {},
  setPanels: (environmentId, panels) =>
    set((state) => ({
      panelsByEnvironment: {
        ...state.panelsByEnvironment,
        [environmentId]: panels,
      },
      loadedEnvironments: {
        ...state.loadedEnvironments,
        [environmentId]: true,
      },
    })),
}));

export function syncA4PanelsFromOverview(
  environmentId: EnvironmentId,
  activePanels: ReadonlyArray<A4ActivePluginPanelInfo> | undefined,
): void {
  if (!activePanels) return;
  useA4PanelRegistryStore.getState().setPanels(environmentId, activePanels);
}

export function useA4ActivePanels(
  environmentId: EnvironmentId | null | undefined,
): ReadonlyArray<A4ActivePluginPanelInfo> {
  const panels = useA4PanelRegistryStore((state) =>
    environmentId ? (state.panelsByEnvironment[environmentId] ?? EMPTY_PANELS) : EMPTY_PANELS,
  );
  const loaded = useA4PanelRegistryStore((state) =>
    environmentId ? Boolean(state.loadedEnvironments[environmentId]) : false,
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads active A4 plugin panel descriptors from server HTTP registry once per connected environment
  useEffect(() => {
    if (!environmentId || loaded) return;
    let cancelled = false;
    void fetchA4ActivePanels(environmentId).then((res) => {
      if (cancelled || !res.ok) return;
      useA4PanelRegistryStore.getState().setPanels(environmentId, res.data.panels);
    });
    return () => {
      cancelled = true;
    };
  }, [environmentId, loaded]);

  return panels;
}
