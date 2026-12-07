import type { GlobalId, LocalId } from "../../core/id";
import { fetchFullShape } from "../api/emits/shape/core";
import {
    addLease,
    dropId,
    getGlobalId,
    getLeasedIds,
    getLocalId,
    isPlaced,
    knownId,
    removeLease,
    unloadToReservation,
} from "../id";

import { type CompactForm, fromSystemForm, instantiateCompactForm, loadFromServer } from "./transformations";

export interface ShapeLease {
    readonly id: LocalId;
    // Releasing more than once has no effect
    release: () => void;
}

const pending = new Map<GlobalId, Promise<LocalId | undefined>>();

/**
 * Gives access to a shape by its GlobalId, regardless of the location it's in.
 *
 * Shapes in the current location are used as they are, other shapes are fetched from the server
 * and loaded with their shape data, without being placed on a layer.
 * The LocalId stays valid while the lease is held: the shape takes it over when it's placed in the current location,
 * and keeps it when it leaves the location (including location changes), instead of being dropped.
 *
 * Changes made by other clients are not received while the shape is not placed.
 */
export async function loadShape(shape: GlobalId): Promise<ShapeLease | undefined> {
    const id = await resolve(shape);
    if (id === undefined) return undefined;

    addLease(id);
    let released = false;
    return {
        id,
        release: () => {
            if (released) return;
            released = true;
            // The id can have been dropped and reused for another shape in the meantime
            if (!knownId(id) || getGlobalId(id) !== shape) return;
            if (removeLease(id) && !isPlaced(id)) dropId(id);
        },
    };
}

function getLoadedId(shape: GlobalId): LocalId | undefined {
    const id = getLocalId(shape, false);
    return id !== undefined && knownId(id) ? id : undefined;
}

async function resolve(shape: GlobalId): Promise<LocalId | undefined> {
    const existing = getLoadedId(shape);
    if (existing !== undefined) return existing;

    let load = pending.get(shape);
    if (load === undefined) {
        load = fetchAndLoad(shape).finally(() => pending.delete(shape));
        pending.set(shape, load);
    }
    return await load;
}

async function fetchAndLoad(shape: GlobalId): Promise<LocalId | undefined> {
    const data = await fetchFullShape(shape);
    if (data === undefined) return undefined;

    const compact = await loadFromServer(data.shape, undefined);
    // The shape can have been placed in the current location in the meantime
    return getLoadedId(shape) ?? instantiateUnplaced(compact)?.id;
}

function instantiateUnplaced(compact: CompactForm): ReturnType<typeof instantiateCompactForm> {
    return instantiateCompactForm({ ...compact, placement: undefined }, "load", () => {});
}

// A leased shape that leaves the current location is rebuilt without a layer from its own (up to date) data
export function demoteShape(compact: CompactForm): void {
    unloadToReservation(compact.id);
    instantiateUnplaced(compact);
}

// Leased shapes survive clearing the game (e.g. a location change), by exporting them before and restoring them after
export function exportLeasedShapes(): CompactForm[] {
    return getLeasedIds()
        .filter((id) => knownId(id))
        .map((id) => fromSystemForm(id));
}

export function restoreLeasedShapes(shapes: CompactForm[]): void {
    for (const compact of shapes) instantiateUnplaced(compact);
}
