import type { GlobalId, LocalId } from "../core/id";
import { dropFromSystems, unloadFromSystems } from "../core/systems";
import { uuidv4 } from "../core/utils";

import type { IShape } from "./interfaces/shape";

// Array of GlobalId indexed by localId
let uuids: GlobalId[] = [];
// The reverse of uuids. A GlobalId with a LocalId but without a shape instance (see idMap) is reserved.
const localIds = new Map<GlobalId, LocalId>();

const idMap = new Map<LocalId, IShape>();
// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
(window as any).idMap = idMap;

// we're not giving id 0 on purpose to prevent potential unsafe if checks against this
// Usually our explicit undefined check catches this, but because of our LocalId typing
// this can go wrong, preventing 0 from being obtainable solves a lot of future headaches.
let lastId = 0;
let freeIds: LocalId[] = [];
// Number of holders that need a shape to stay loaded, even when it's not placed (see shapes/loaded.ts)
const leases = new Map<LocalId, number>();

// The kept shapes stay loaded with their LocalId
export function clearIds(keep: ReadonlySet<LocalId> = new Set()): void {
    const kept = [...keep].flatMap((local) => {
        const uuid = uuids[local];
        const shape = idMap.get(local);
        return uuid === undefined || shape === undefined ? [] : [{ local, uuid, shape }];
    });
    uuids = [];
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
    (window as any).uuids = uuids;
    localIds.clear();
    idMap.clear();
    lastId = Math.max(0, ...kept.map(({ local }) => local));
    freeIds = [];
    for (let local = 1; local < lastId; local++) {
        if (!keep.has(local as LocalId)) freeIds.push(local as LocalId);
    }
    for (const { local, uuid, shape } of kept) {
        uuids[local] = uuid;
        localIds.set(uuid, local);
        idMap.set(local, shape);
    }
    for (const local of leases.keys()) {
        if (!keep.has(local)) leases.delete(local);
    }
}

function generateId(): LocalId {
    return freeIds.pop() ?? (++lastId as LocalId);
}

// Prepare a LocalId for a GlobalId
// This is used when a shape is not fully created yet, but already requires some LocalId knowledge
export function reserveLocalId(uuid: GlobalId): LocalId {
    // double check if there is no local id already attached
    // can happen if multiple regions reserve for the same global id
    const localId = localIds.get(uuid);
    if (localId !== undefined) return localId;

    const local = generateId();
    uuids[local] = uuid;
    localIds.set(uuid, local);
    return local;
}

export function knownId(local: LocalId): boolean {
    return idMap.has(local);
}

export function generateLocalId(shape: IShape, global?: GlobalId): LocalId {
    const existing = global === undefined ? undefined : localIds.get(global);
    // A reserved id is taken over by the new instance
    if (existing !== undefined && !idMap.has(existing)) {
        idMap.set(existing, shape);
        return existing;
    }

    const local = generateId();
    const uuid = global ?? uuidv4();
    uuids[local] = uuid;
    if (existing === undefined) {
        localIds.set(uuid, local);
    } else {
        // Lookups by GlobalId keep resolving to the existing instance
        console.error("A second shape instance was created for", uuid);
    }
    idMap.set(local, shape);
    return local;
}

export function dropId(id: LocalId): void {
    dropFromSystems(id);

    const gId = uuids[id];
    if (gId !== undefined && localIds.get(gId) === id) localIds.delete(gId);
    leases.delete(id);
    // we're leaving gaps very deliberately
    // oxlint-disable-next-line typescript/no-array-delete
    delete uuids[id];
    idMap.delete(id);
    freeIds.push(id);
}

// Drops the shape instance and its system data, but keeps the LocalId reserved for its GlobalId,
// so that a new instance of the same shape gets the same LocalId
export function unloadToReservation(id: LocalId): void {
    unloadFromSystems(id);
    idMap.delete(id);
}

export function addLease(id: LocalId): void {
    leases.set(id, (leases.get(id) ?? 0) + 1);
}

// Returns whether this was the last lease
export function removeLease(id: LocalId): boolean {
    const count = (leases.get(id) ?? 0) - 1;
    if (count > 0) {
        leases.set(id, count);
        return false;
    }
    leases.delete(id);
    return true;
}

export function clearLeases(id: LocalId): void {
    leases.delete(id);
}

export function isLeased(id: LocalId): boolean {
    return leases.has(id);
}

export function getLeasedIds(): LocalId[] {
    return [...leases.keys()];
}

export function getGlobalId(local: LocalId): GlobalId | undefined {
    const uuid = uuids[local];
    if (uuid === undefined) console.error("Failed to retrieve global ID for", local);
    return uuid;
}

// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
(window as any).getGlobalId = getGlobalId;

export function getLocalId(global: GlobalId, _warn = true): LocalId | undefined {
    const local = localIds.get(global);
    if (local === undefined && _warn) console.warn("No local ID found for global id; This is likely a bug.");
    return local;
}

// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
(window as any).getLocalId = getLocalId;

export function getShape(local: LocalId): IShape | undefined {
    return idMap.get(local);
}

// A shape instance is not necessarily on the map (e.g. while it's being created),
// use this instead of `getShape(id) !== undefined` when the shape has to be on a layer in the current location
export function isPlaced(local: LocalId): boolean {
    return idMap.get(local)?.layer !== undefined;
}

export function getPlacedId(global: GlobalId): LocalId | undefined {
    const local = getLocalId(global, false);
    return local !== undefined && isPlaced(local) ? local : undefined;
}

export function getShapeFromGlobal(global: GlobalId): IShape | undefined {
    const local = getLocalId(global);
    return local === undefined ? undefined : getShape(local);
}

export function getAllShapes(): IterableIterator<IShape> {
    return idMap.values();
}

export function getShapeCount(): number {
    return idMap.size;
}
