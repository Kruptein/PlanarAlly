import type { ApiShape } from "../../apiTypes";
import type { GlobalId, LocalId } from "../../core/id";
import { registerSystem, unplaceInSystems } from "../../core/systems";
import { fetchFullShape, sendShapeSubscribe, sendShapeUnsubscribe } from "../api/emits/shape/core";
import { socket } from "../api/socket";
import {
    addLease,
    clearLeases,
    dropId,
    getGlobalId,
    getLeasedIds,
    getLocalId,
    getShape,
    isLeased,
    isPlaced,
    knownId,
    removeLease,
} from "../id";
import type { IShape } from "../interfaces/shape";

import { type CompactForm, instantiateCompactForm, loadFromServer } from "./transformations";

// Invalid once the shape is deleted or no longer accessible, or the lease is released, the id should no longer be used then
export type LeaseState = "placed" | "unplaced" | "invalid";

export interface ShapeLease {
    readonly id: LocalId;
    readonly state: LeaseState;
    // Called with the new state whenever it changes, invalid is always the last state (it's not reported for a release).
    // Registering on an invalidated lease calls the callback right away. Returns a function that removes the callback again.
    onStateChange: (callback: (state: LeaseState) => void) => () => void;
    // Releasing more than once (or after invalidation) has no effect.
    // The shape stays loaded for a while after the release, so that loading it again soon after (e.g. reopening a sheet) is instant.
    release: () => void;
}

const RELEASE_DELAY_MS = 60_000;

interface LeaseHolder {
    // Reports the current placement, if it changed
    update: () => void;
    invalidate: () => void;
}

const holders = new Map<GlobalId, Set<LeaseHolder>>();
// The server sends the updates of subscribed shapes regardless of the active location
const subscriptions = new Map<GlobalId, Promise<boolean>>();
// Loads that are (being) subscribed, but don't hold a lease yet
const loading = new Map<GlobalId, number>();
const pending = new Map<GlobalId, Promise<LocalId | undefined>>();

/**
 * Gives access to a shape by its GlobalId, regardless of the location it's in.
 *
 * Shapes in the current location are used as they are, other shapes are fetched from the server
 * and loaded with their shape data, without being placed on a layer.
 * The LocalId stays valid while the lease is held: the shape takes it over when it's placed in the current location,
 * and keeps it when it leaves the location (including location changes), instead of being dropped.
 *
 * While a lease is held, changes made by other clients are received wherever the shape is.
 * Resolves to undefined if the shape is unknown or not accessible.
 */
export async function loadShape(shape: GlobalId): Promise<ShapeLease | undefined> {
    loading.set(shape, (loading.get(shape) ?? 0) + 1);
    let id: LocalId | undefined;
    try {
        // Subscribe before fetching, so that no update gets lost in between
        if (await subscribe(shape)) id = await resolve(shape);
    } finally {
        const count = loading.get(shape)! - 1;
        if (count > 0) loading.set(shape, count);
        else loading.delete(shape);
    }

    // The shape can have become unavailable while it was loading
    if (id === undefined || !subscriptions.has(shape)) {
        if (id !== undefined && knownId(id) && !isPlaced(id) && !holders.has(shape)) dropId(id);
        unsubscribeIfUnused(shape);
        return undefined;
    }

    addLease(id);
    return createLease(shape, id);
}

function createLease(shape: GlobalId, id: LocalId): ShapeLease {
    let status: "active" | "released" | "invalid" = "active";
    const callbacks = new Set<(state: LeaseState) => void>();

    const getState = (): LeaseState => {
        if (status !== "active") return "invalid";
        return isPlaced(id) ? "placed" : "unplaced";
    };
    let reported = getState();
    const report = (): void => {
        const state = getState();
        if (state === reported) return;
        reported = state;
        for (const callback of callbacks) callback(state);
    };

    const holder: LeaseHolder = {
        update: () => {
            if (status === "active") report();
        },
        invalidate: () => {
            if (status !== "active") return;
            status = "invalid";
            report();
            callbacks.clear();
        },
    };
    if (!holders.has(shape)) holders.set(shape, new Set());
    holders.get(shape)!.add(holder);

    return {
        id,
        get state() {
            return getState();
        },
        onStateChange: (callback) => {
            if (status === "invalid") callback("invalid");
            else if (status === "active") callbacks.add(callback);
            return () => {
                callbacks.delete(callback);
            };
        },
        release: () => {
            if (status !== "active") return;
            status = "released";
            callbacks.clear();
            const shapeHolders = holders.get(shape);
            shapeHolders?.delete(holder);
            if (shapeHolders?.size === 0) holders.delete(shape);
            setTimeout(() => releaseLease(shape, id), RELEASE_DELAY_MS);
        },
    };
}

// Loading the shape again in the meantime added a lease of its own, which keeps the shape loaded and subscribed
function releaseLease(shape: GlobalId, id: LocalId): void {
    // The shape can have been invalidated, or its id dropped and reused for another shape in the meantime
    if (knownId(id) && getGlobalId(id) === shape && removeLease(id) && !isPlaced(id)) dropId(id);
    unsubscribeIfUnused(shape);
}

async function subscribe(shape: GlobalId): Promise<boolean> {
    let subscription = subscriptions.get(shape);
    if (subscription === undefined) {
        subscription = sendShapeSubscribe(shape);
        subscriptions.set(shape, subscription);
    }
    const subscribed = await subscription;
    if (!subscribed && subscriptions.get(shape) === subscription) subscriptions.delete(shape);
    return subscribed;
}

function unsubscribeIfUnused(shape: GlobalId): void {
    if (holders.has(shape) || loading.has(shape) || !subscriptions.has(shape)) return;
    subscriptions.delete(shape);
    sendShapeUnsubscribe(shape);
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

// Updates a shape that is loaded without being placed with (more recent) server data
async function refreshUnplaced(data: ApiShape): Promise<void> {
    const id = getLoadedId(data.uuid);
    if (id === undefined || isPlaced(id)) return;
    const compact = await loadFromServer(data, undefined);
    // The shape can have been placed or dropped in the meantime
    if (!knownId(id) || isPlaced(id)) return;
    instantiateUnplaced(compact);
}

// The shape is deleted or no longer accessible
function invalidate(shape: GlobalId): void {
    subscriptions.delete(shape);
    const shapeHolders = holders.get(shape) ?? new Set();
    holders.delete(shape);

    const id = getLocalId(shape, false);
    if (id !== undefined) {
        clearLeases(id);
        // A placed shape is still on the map, it's dropped as usual when it's removed from its layer
        if (knownId(id) && !isPlaced(id)) dropId(id);
    }
    for (const holder of shapeHolders) holder.invalidate();
}

// Reported once the current operation is done, so that holders see the shape fully placed (or not),
// and a shape that is removed and added again (e.g. a layer move) is not reported at all
function notifyPlacementChanged(shape: GlobalId): void {
    if (!holders.has(shape)) return;
    queueMicrotask(() => {
        for (const holder of holders.get(shape) ?? []) holder.update();
    });
}

// A leased shape that leaves the current location keeps its instance and data, it's only taken off the map
export function unplaceShape(shape: IShape): void {
    shape.unsetLayer();
    unplaceInSystems(shape.id);
}

// Leased shapes survive clearing the game (e.g. a location change) as they are, the returned ids have to be kept.
// The placed ones are taken off the map first, as the map is cleared.
export function unplaceLeasedShapes(): ReadonlySet<LocalId> {
    const kept = new Set(getLeasedIds().filter((id) => knownId(id)));
    for (const id of kept) {
        const shape = getShape(id)!;
        if (!isPlaced(id)) continue;
        // E.g. note icons, which are not kept
        shape.removeDependentShapes({ dropShapeId: true });
        unplaceShape(shape);
    }
    return kept;
}

function notifyLeasedPlacementChanged(id: LocalId): void {
    if (!isLeased(id)) return;
    const shape = getGlobalId(id);
    if (shape !== undefined) notifyPlacementChanged(shape);
}

registerSystem(
    "shapeLeases",
    {
        // Leases survive clearing the game, see unplaceLeasedShapes
        clear: () => {},
        place: notifyLeasedPlacementChanged,
        unplace: notifyLeasedPlacementChanged,
    },
    false,
);

socket.on("Shape.Refresh", refreshUnplaced);
socket.on("Shape.Unavailable", invalidate);

// Subscriptions are tied to the connection, after a reconnect they have to be renewed
// and loaded shapes can have missed updates in the meantime
socket.on("connect", async () => {
    // A copy, as renewing a subscription adds the shape again
    for (const shape of Array.from(subscriptions.keys())) {
        subscriptions.delete(shape);
        // oxlint-disable-next-line no-await-in-loop
        if (!(await subscribe(shape))) {
            invalidate(shape);
            continue;
        }
        const id = getLoadedId(shape);
        if (id === undefined || isPlaced(id)) continue;
        // oxlint-disable-next-line no-await-in-loop
        const data = await fetchFullShape(shape);
        // oxlint-disable-next-line no-await-in-loop
        if (data !== undefined) await refreshUnplaced(data.shape);
    }
});
