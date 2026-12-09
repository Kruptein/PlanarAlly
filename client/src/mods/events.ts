import { buildModApi } from "./hostApi";

import type { LoadedMod } from ".";
import { loadedMods, modsLoading } from ".";

async function gameOpened(mods?: LoadedMod[]): Promise<void> {
    // Game.vue and the room mod list race each other, so wait until the list has been applied.
    await modsLoading;

    const pending = (mods ?? loadedMods.value).filter((entry) => !entry.gameStarted);
    for (const entry of pending) entry.gameStarted = true;
    // One at a time in load order, so the mods a mod depends on have provided their api before its initGame runs
    for (const entry of pending) {
        try {
            // oxlint-disable-next-line no-await-in-loop
            const api = await buildModApi(entry.id, entry.meta.tag);
            // oxlint-disable-next-line no-await-in-loop
            await entry.mod.events?.initGame?.(api);
        } catch (error) {
            console.error("Failed to call initGame on mod", entry.id, "\n", error);
        }
    }
}

async function locationLoaded(mods?: LoadedMod[]): Promise<void> {
    await Promise.allSettled(
        (mods ?? loadedMods.value).map(({ mod }) => Promise.resolve(mod.events?.loadLocation?.())),
    );
}

export const modEvents = {
    gameOpened,
    locationLoaded,
};
