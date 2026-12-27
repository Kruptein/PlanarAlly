import { beforeEach, describe, expect, it, vi } from "vitest";

import type { GlobalId } from "../../src/core/id";
import {
    clearIds,
    dropId,
    generateLocalId,
    getGlobalId,
    getLocalId,
    getShape,
    knownId,
    reserveLocalId,
    unloadToReservation,
} from "../../src/game/id";
import type { IShape } from "../../src/game/interfaces/shape";

let counter = 0;
function newGlobalId(): GlobalId {
    return `00000000-0000-0000-0000-${(++counter).toString().padStart(12, "0")}` as GlobalId;
}

// Only the id bookkeeping is tested, the shape instance itself is never used
function fakeShape(): IShape {
    return {} as IShape;
}

describe("Shape ids", () => {
    beforeEach(() => {
        clearIds();
    });

    it("should resolve both directions for a new shape", () => {
        const global = newGlobalId();
        const shape = fakeShape();
        const local = generateLocalId(shape, global);

        expect(getLocalId(global)).toBe(local);
        expect(getGlobalId(local)).toBe(global);
        expect(getShape(local)).toBe(shape);
    });

    it("should map a generated GlobalId", () => {
        const local = generateLocalId(fakeShape());
        const global = getGlobalId(local)!;

        expect(global).toBeDefined();
        expect(getLocalId(global)).toBe(local);
    });

    it("should hand a reserved id to the instance created for it", () => {
        const global = newGlobalId();
        const reserved = reserveLocalId(global);
        expect(reserveLocalId(global)).toBe(reserved);
        expect(knownId(reserved)).toBe(false);
        expect(getLocalId(global)).toBe(reserved);

        expect(generateLocalId(fakeShape(), global)).toBe(reserved);
        expect(knownId(reserved)).toBe(true);
    });

    it("should return the existing id when reserving a known shape", () => {
        const global = newGlobalId();
        const local = generateLocalId(fakeShape(), global);
        expect(reserveLocalId(global)).toBe(local);
    });

    it("should forget both directions when an id is dropped", () => {
        const global = newGlobalId();
        const local = generateLocalId(fakeShape(), global);

        dropId(local);
        expect(getLocalId(global, false)).toBeUndefined();
        expect(knownId(local)).toBe(false);

        // The freed id is reused without leaving the old GlobalId behind
        const other = newGlobalId();
        expect(generateLocalId(fakeShape(), other)).toBe(local);
        expect(getGlobalId(local)).toBe(other);
        expect(getLocalId(global, false)).toBeUndefined();
    });

    it("should keep the id reserved when a shape is unloaded to a reservation", () => {
        const global = newGlobalId();
        const local = generateLocalId(fakeShape(), global);

        unloadToReservation(local);
        expect(knownId(local)).toBe(false);
        expect(getLocalId(global)).toBe(local);

        expect(generateLocalId(fakeShape(), global)).toBe(local);
    });

    it("should only keep the requested ids when clearing", () => {
        const kept = newGlobalId();
        const dropped = newGlobalId();
        const keptShape = fakeShape();
        const keptLocal = generateLocalId(keptShape, kept);
        const droppedLocal = generateLocalId(fakeShape(), dropped);

        clearIds(new Set([keptLocal]));
        expect(getLocalId(kept)).toBe(keptLocal);
        expect(getShape(keptLocal)).toBe(keptShape);
        expect(knownId(droppedLocal)).toBe(false);
        expect(getLocalId(dropped, false)).toBeUndefined();

        // Ids that were not kept are free again
        expect(generateLocalId(fakeShape(), newGlobalId())).toBe(droppedLocal);
    });

    it("should keep resolving to the first instance when a second one is created for the same GlobalId", () => {
        const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
        const global = newGlobalId();
        const first = generateLocalId(fakeShape(), global);
        const second = generateLocalId(fakeShape(), global);

        expect(second).not.toBe(first);
        expect(errorSpy).toHaveBeenCalledOnce();
        expect(getLocalId(global)).toBe(first);

        // Dropping the second instance doesn't affect the first
        dropId(second);
        expect(getLocalId(global)).toBe(first);
        errorSpy.mockRestore();
    });

    it("should not resolve unknown GlobalIds", () => {
        expect(getLocalId(newGlobalId(), false)).toBeUndefined();
    });
});
