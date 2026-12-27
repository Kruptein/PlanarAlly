import { markRaw, ref } from "vue";

import type {
    ApiDevModsActiveState,
    ApiModEnabled,
    ApiModForced,
    ApiModLink,
    ApiModMeta,
    ApiRoomMod,
} from "../apiTypes";
import { baseAdjust } from "../core/http";
import { getLocalStorageObject, setLocalStorageObject } from "../localStorageHelpers";

import { modEvents } from "./events";
import { shutdownMod } from "./lifecycle";
import type { Mod } from "./models";
import { requirementProblems } from "./requirements";

export interface LoadedMod {
    id: string;
    meta: ApiModMeta;
    mod: Mod;
    gameStarted: boolean;
}

export const loadedMods = ref<LoadedMod[]>([]);
export const roomMods = ref<ApiRoomMod[]>([]);
export const devModsActive = ref(false);

let roomModsReady = false;
let pendingDevMods: { mods: ApiModMeta[]; force: boolean } | undefined;

// eslint-disable-next-line @typescript-eslint/no-invalid-void-type
const { promise: modsLoading, resolve: resolveModsLoading } = Promise.withResolvers<void>();
export { modsLoading };

const DISABLED_DEV_MODS_KEY = "devMods.disabled";
const FORCED_DEV_MODS_KEY = "devMods.forced";

function storedTags(key: string): Set<string> {
    try {
        const raw = getLocalStorageObject(key);
        if (!Array.isArray(raw)) return new Set();
        return new Set(raw.filter((tag): tag is string => typeof tag === "string"));
    } catch {
        return new Set();
    }
}

function storeTag(key: string, tag: string, included: boolean): void {
    const tags = storedTags(key);
    if (included) tags.add(tag);
    else tags.delete(tag);
    setLocalStorageObject(key, [...tags]);
}

export function disabledDevModTags(): string[] {
    return [...storedTags(DISABLED_DEV_MODS_KEY)];
}

export function forcedDevModTags(): string[] {
    return [...storedTags(FORCED_DEV_MODS_KEY)];
}

function devModEnabled(tag: string): boolean {
    return !storedTags(DISABLED_DEV_MODS_KEY).has(tag);
}

function devModForced(tag: string): boolean {
    return storedTags(FORCED_DEV_MODS_KEY).has(tag);
}

function applyDevPreference(mod: ApiRoomMod): ApiRoomMod {
    if (!mod.dev) return mod;
    return { ...mod, enabled: devModEnabled(mod.tag), forced: devModForced(mod.tag) };
}

function isLoaded(meta: ApiModMeta): boolean {
    const id = loadedModId(meta);
    return loadedMods.value.some((loaded) => loaded.id === id);
}

// What keeps the mod from loading, checked against the mods that are currently loaded
export function modProblems(meta: ApiModMeta): string[] {
    return requirementProblems(
        meta,
        loadedMods.value.map((loaded) => loaded.meta),
    );
}

function mayLoad(mod: ApiRoomMod): boolean {
    return mod.forced || modProblems(mod).length === 0;
}

// Loads the enabled mods that are not loaded yet, each after the mods it depends on.
// Forced mods with unmet requirements only load once nothing else can, so their dependencies still go first.
async function loadPending(activate: boolean): Promise<void> {
    const attempted = new Set<string>();
    let allowForced = false;
    for (;;) {
        const next = roomMods.value.find(
            (mod) =>
                mod.enabled &&
                !attempted.has(loadedModId(mod)) &&
                !isLoaded(mod) &&
                (modProblems(mod).length === 0 || (allowForced && mod.forced)),
        );
        if (next === undefined) {
            if (allowForced) return;
            allowForced = true;
            continue;
        }
        allowForced = false;
        attempted.add(loadedModId(next));
        // oxlint-disable-next-line no-await-in-loop
        const loaded = await loadMod(next);
        if (loaded && activate) {
            // oxlint-disable-next-line no-await-in-loop
            await activateMod(loaded);
        }
    }
}

// Unloads the loaded mods that no longer meet their requirements, unless they are forced.
// Repeats because unloading a mod can break the mods that depend on it in turn.
async function unloadBroken(): Promise<void> {
    for (;;) {
        const broken = loadedMods.value.find(
            (loaded) =>
                roomMods.value.find((mod) => loadedModId(mod) === loaded.id)?.forced !== true &&
                modProblems(loaded.meta).length > 0,
        );
        if (broken === undefined) return;
        console.warn(`Unloading mod ${broken.id}: ${modProblems(broken.meta).join(", ")}`);
        // oxlint-disable-next-line no-await-in-loop
        await unloadMod(broken.id);
    }
}

// Brings the loaded mods in line with the room mods after a mod was added, removed or changed.
// Loading goes first so a replaced dependency is back before its dependents are checked.
async function settleMods(): Promise<void> {
    await loadPending(true);
    await unloadBroken();
}

export function loadedModId(meta: { tag: string; version: string; hash: string; dev?: boolean }): string {
    if (meta.dev === true) return `dev:${meta.tag}`;
    return `${meta.tag}-${meta.version}-${meta.hash}`;
}

export async function loadMod(meta: ApiModMeta, cacheBust?: string): Promise<LoadedMod | undefined> {
    const id = loadedModId(meta);
    try {
        const mod = markRaw((await import(/* @vite-ignore */ scriptUrl(meta, cacheBust))) as Mod);
        if (loadedMods.value.some((loaded) => loaded.id === id)) {
            console.debug(`Mod ${id} has already been loaded. Skipping.`);
            return;
        }
        if (meta.hasCss) createCss(id, meta, cacheBust);
        await mod.events?.init?.(meta);
        const entry: LoadedMod = { id, meta, mod, gameStarted: false };
        loadedMods.value.push(entry);
        return entry;
    } catch (error) {
        console.error(`Failed to load ${id} mod`, error);
    }
}

export async function loadRoomMods(mods: ApiRoomMod[]): Promise<void> {
    roomMods.value = mods.map(applyDevPreference);
    devModsActive.value = mods.some((mod) => mod.dev);
    await loadPending(false);
    roomModsReady = true;
    resolveModsLoading();
    if (pendingDevMods) {
        const pending = pendingDevMods;
        pendingDevMods = undefined;
        await syncDevMods(pending.mods, pending.force);
    }
}

export async function activateMod(entry: LoadedMod): Promise<void> {
    await modEvents.gameOpened([entry]);
    await modEvents.locationLoaded([entry]);
}

export async function syncDevMods(mods: ApiModMeta[], force: boolean): Promise<void> {
    if (!roomModsReady) {
        pendingDevMods = { mods, force };
        return;
    }
    devModsActive.value = mods.length > 0;
    roomMods.value = [
        ...roomMods.value.filter((mod) => !mod.dev),
        ...mods.map((meta) => ({ ...meta, enabled: devModEnabled(meta.tag), forced: devModForced(meta.tag) })),
    ];
    const tags = new Set(mods.map((mod) => mod.tag));
    const removed = loadedMods.value.filter((existing) => existing.meta.dev && !tags.has(existing.meta.tag));
    for (const existing of removed) {
        // oxlint-disable-next-line no-await-in-loop
        await unloadMod(existing.id);
    }
    const cacheBust = force ? String(Date.now()) : undefined;
    for (const meta of mods) {
        const existing = loadedMods.value.find((mod) => mod.meta.dev && mod.meta.tag === meta.tag);
        if (!devModEnabled(meta.tag)) {
            if (existing) {
                // oxlint-disable-next-line no-await-in-loop
                await unloadMod(existing.id);
            }
            continue;
        }
        const server = devServerUrl(meta);
        const loadedServer = existing === undefined ? undefined : devServerUrl(existing.meta);
        // The same Vite URL means that dev server owns the module. Importing it
        // again, even with a cache buster, gives the browser a second copy and
        // breaks hot reload. Reload only when the URL appears, disappears, or changes.
        if (server !== undefined && loadedServer === server) continue;
        if (
            existing &&
            loadedServer === undefined &&
            server === undefined &&
            !force &&
            existing.meta.reloadToken === meta.reloadToken
        ) {
            continue;
        }
        if (existing) {
            // oxlint-disable-next-line no-await-in-loop
            await unloadMod(existing.id);
        }
        if (!mayLoad({ ...meta, enabled: true, forced: devModForced(meta.tag) })) continue;
        // oxlint-disable-next-line no-await-in-loop
        const loaded = await loadMod(meta, server === undefined ? cacheBust : undefined);
        if (loaded) {
            // oxlint-disable-next-line no-await-in-loop
            await activateMod(loaded);
        }
    }
    await settleMods();
}

export async function replaceRoomMod(meta: ApiModMeta): Promise<void> {
    if (loadedMods.value.some((mod) => mod.meta.dev && mod.meta.tag === meta.tag)) {
        console.debug(`Dev mod ${meta.tag} is active; leaving the published upload linked for later.`);
        return;
    }
    roomMods.value = [
        ...roomMods.value.filter((mod) => mod.dev || mod.tag !== meta.tag),
        { ...meta, enabled: true, forced: false },
    ];
    const nextId = loadedModId(meta);
    const replaced = loadedMods.value.filter(
        (existing) => !existing.meta.dev && existing.meta.tag === meta.tag && existing.id !== nextId,
    );
    for (const existing of replaced) {
        // oxlint-disable-next-line no-await-in-loop
        await unloadMod(existing.id);
    }
    await settleMods();
}

export async function setRoomModEnabled(update: ApiModEnabled): Promise<void> {
    const mod = roomMods.value.find(
        (item) => item.tag === update.tag && item.version === update.version && item.hash === update.hash,
    );
    if (mod) mod.enabled = update.enabled;
    if (update.enabled && mod === undefined) {
        console.error(`Mod ${update.tag} ${update.version} ${update.hash} was not found during activation attempt.`);
        return;
    }
    if (!update.enabled) await unloadMod(loadedModId(mod ?? update));
    await settleMods();
}

export async function setDevModEnabled(tag: string, enabled: boolean): Promise<void> {
    storeTag(DISABLED_DEV_MODS_KEY, tag, !enabled);
    const mod = roomMods.value.find((item) => item.dev && item.tag === tag);
    if (mod === undefined) return;
    await setRoomModEnabled({ tag: mod.tag, version: mod.version, hash: mod.hash, enabled });
}

export async function setRoomModForced(update: ApiModForced): Promise<void> {
    const mod = roomMods.value.find(
        (item) => item.tag === update.tag && item.version === update.version && item.hash === update.hash,
    );
    if (mod === undefined) return;
    mod.forced = update.forced;
    await settleMods();
}

export async function setDevModForced(tag: string, forced: boolean): Promise<void> {
    storeTag(FORCED_DEV_MODS_KEY, tag, forced);
    const mod = roomMods.value.find((item) => item.dev && item.tag === tag);
    if (mod === undefined) return;
    await setRoomModForced({ tag: mod.tag, version: mod.version, hash: mod.hash, forced });
}

export async function applyDevModActiveState(state: ApiDevModsActiveState): Promise<void> {
    const disabled = new Set(state.disabled);
    const forced = new Set(state.forced);
    setLocalStorageObject(DISABLED_DEV_MODS_KEY, [...disabled]);
    setLocalStorageObject(FORCED_DEV_MODS_KEY, [...forced]);
    for (const mod of roomMods.value) {
        if (!mod.dev) continue;
        if (mod.forced !== forced.has(mod.tag)) {
            // oxlint-disable-next-line no-await-in-loop
            await setRoomModForced({ tag: mod.tag, version: mod.version, hash: mod.hash, forced: forced.has(mod.tag) });
        }
        if (mod.enabled !== !disabled.has(mod.tag)) {
            // oxlint-disable-next-line no-await-in-loop
            await setRoomModEnabled({
                tag: mod.tag,
                version: mod.version,
                hash: mod.hash,
                enabled: !disabled.has(mod.tag),
            });
        }
    }
}

export async function forgetRoomMod(link: ApiModLink): Promise<void> {
    roomMods.value = roomMods.value.filter(
        (mod) => mod.tag !== link.tag || mod.version !== link.version || mod.hash !== link.hash,
    );
    await unloadMod(loadedModId(link));
    await unloadBroken();
}

export async function unloadMod(id: string): Promise<void> {
    const entry = loadedMods.value.find((mod) => mod.id === id);
    loadedMods.value = loadedMods.value.filter((mod) => mod.id !== id);
    removeStyles(id);
    if (entry) await shutdownMod(entry.mod, entry.id);
}

export function unloadRoomMods(): void {
    roomModsReady = false;
    pendingDevMods = undefined;
    devModsActive.value = false;
    roomMods.value = [];
    const current = [...loadedMods.value];
    loadedMods.value = [];
    for (const entry of current) {
        removeStyles(entry.id);
        void shutdownMod(entry.mod, entry.id);
    }
    for (const link of document.querySelectorAll("[data-room-mod]")) link.remove();
}

function devServerUrl(meta: ApiModMeta): string | undefined {
    const url = meta.devServer;
    if (url === undefined || url === null || url === "") return undefined;
    return url;
}

function scriptUrl(meta: ApiModMeta, cacheBust?: string): string {
    const devServer = devServerUrl(meta);
    if (devServer !== undefined) return devServer;
    if (meta.dev) {
        const params = new URLSearchParams({ t: meta.reloadToken ?? "" });
        if (cacheBust !== undefined) params.set("r", cacheBust);
        return baseAdjust(`/static/mods-dev/${encodeURIComponent(meta.tag)}/index.js?${params}`);
    }
    return baseAdjust(`/static/mods/${loadedModId(meta)}/index.js`);
}

function createCss(modId: string, meta: ApiModMeta, cacheBust?: string): void {
    if (devServerUrl(meta) !== undefined) return;
    const link = document.createElement("link");
    if (meta.dev) {
        const params = new URLSearchParams({ t: meta.reloadToken ?? "" });
        if (cacheBust !== undefined) params.set("r", cacheBust);
        link.href = baseAdjust(`/static/mods-dev/${encodeURIComponent(meta.tag)}/index.css?${params}`);
    } else {
        link.href = baseAdjust(`/static/mods/${modId}/index.css`);
    }
    link.rel = "stylesheet";
    link.type = "text/css";
    link.dataset.roomMod = "true";
    link.dataset.modId = modId;
    document.head.appendChild(link);
}

function removeStyles(modId: string): void {
    for (const link of document.querySelectorAll(`[data-mod-id="${CSS.escape(modId)}"]`)) link.remove();
}
