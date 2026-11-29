import AsyncStorage from "@react-native-async-storage/async-storage";
import { z } from "zod";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";

const PersonalSpacePersistedStateSchema = z.object({
  pinnedServerId: z.string().nullable(),
});

interface PersonalSpaceStoreState {
  /** The host whose personal space the sidebar's one Personal row opens, on this device. */
  pinnedServerId: string | null;
  pinServer: (serverId: string) => void;
}

export const usePersonalSpaceStore = create<PersonalSpaceStoreState>()(
  persist(
    (set) => ({
      pinnedServerId: null,
      pinServer: (serverId) => set({ pinnedServerId: serverId }),
    }),
    {
      name: "personal-space",
      storage: createValidatedPersistStorage(AsyncStorage, PersonalSpacePersistedStateSchema),
      partialize: (state) => ({ pinnedServerId: state.pinnedServerId }),
      version: 1,
    },
  ),
);

/**
 * The pinned host while it still supports a personal space; otherwise the host of the open
 * workspace, then the first supporting host.
 */
export function resolvePersonalServerId(input: {
  pinnedServerId: string | null;
  activeServerId: string | null;
  supportedServerIds: readonly string[];
}): string | null {
  const { pinnedServerId, activeServerId, supportedServerIds } = input;
  if (pinnedServerId && supportedServerIds.includes(pinnedServerId)) return pinnedServerId;
  if (activeServerId && supportedServerIds.includes(activeServerId)) return activeServerId;
  return supportedServerIds[0] ?? null;
}
