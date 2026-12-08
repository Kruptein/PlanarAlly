import type { ApiShape } from "../../apiTypes";
import type { GlobalId, LocalId } from "../../core/id";
import { fetchFullShape, sendShapeSubscribe, sendShapeUnsubscribe } from "../api/emits/shape/core";
import { socket } from "../api/socket";
import {
    addLease,
    clearLeases,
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
    // False once the shape is deleted or no longer accessible, the id should no longer be used then
    readonly valid: boolean;
    onInvalidated: (callback: () => void) => void;
    // Releasing more than once (or after invalidation) has no effect
    release: () => void;
}

interface LeaseHolder {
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
    let state: "active" | "released" | "invalid" = "active";
    const callbacks: (() => void)[] = [];

    const holder: LeaseHolder = {
        invalidate: () => {
            if (state !== "active") return;
            state = "invalid";
            for (const callback of callbacks) callback();
        },
    };
    if (!holders.has(shape)) holders.set(shape, new Set());
    holders.get(shape)!.add(holder);

    return {
        id,
        get valid() {
            return state === "active";
        },
        onInvalidated: (callback) => {
            if (state === "invalid") callback();
            else if (state === "active") callbacks.push(callback);
        },
        release: () => {
            if (state !== "active") return;
            state = "released";
            const shapeHolders = holders.get(shape);
            shapeHolders?.delete(holder);
            if (shapeHolders?.size === 0) holders.delete(shape);
            // The id can have been dropped and reused for another shape in the meantime
            if (knownId(id) && getGlobalId(id) === shape && removeLease(id) && !isPlaced(id)) dropId(id);
            unsubscribeIfUnused(shape);
        },
    };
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

// Rebuilds a shape that is loaded without being placed from (more recent) server data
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
