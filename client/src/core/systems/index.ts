import type { LocalId } from "../id";

import type { ShapeSystem, System, SystemClearReason } from "./models";

export const SYSTEMS: Record<string, System> = {};
// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
(window as any).systems = SYSTEMS;
const SHAPE_SYSTEMS = new Set<string>();
export const SYSTEMS_STATE: Record<string, unknown> = {};
// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
(window as any).state = SYSTEMS_STATE;

export function registerSystem(
    key: string,
    system: System,
    isShapeSystem: boolean,
    state?: Record<string, unknown>,
): void {
    SYSTEMS[key] = system;
    if (isShapeSystem) SHAPE_SYSTEMS.add(key);
    if (state !== undefined) SYSTEMS_STATE[key] = state;
}

export function dropFromSystems(id: LocalId): void {
    for (const system of Object.values(SYSTEMS)) {
        system.drop?.(id);
    }
}

export function unloadFromSystems(id: LocalId): void {
    for (const system of Object.values(SYSTEMS)) {
        if (system.unload) system.unload(id);
        else system.drop?.(id);
    }
}

export function placeInSystems(id: LocalId): void {
    for (const system of Object.values(SYSTEMS)) {
        system.place?.(id);
    }
}

export function unplaceInSystems(id: LocalId): void {
    for (const system of Object.values(SYSTEMS)) {
        system.unplace?.(id);
    }
}

export function clearSystems(reason: SystemClearReason, kept: ReadonlySet<LocalId> = new Set()): void {
    for (const system of Object.values(SYSTEMS)) {
        system.clear(reason, kept);
    }
}

export function getShapeSystems(): [string, ShapeSystem<unknown>][] {
    return Object.entries(SYSTEMS)
        .filter(([key]) => SHAPE_SYSTEMS.has(key))
        .map(([key, system]) => [key, system as ShapeSystem<unknown>]);
}
