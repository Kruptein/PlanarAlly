import { beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, nextTick, ref } from "vue";

import type { GlobalId, LocalId } from "../../src/core/id";
import { type LeaseState, type ShapeLease, loadShape } from "../../src/game/shapes/loaded";
import { clearRegistrations } from "../../src/mods/registry";
import { buildShapesApi } from "../../src/mods/shapes";

vi.mock(import("../../src/game/shapes/loaded"), () => ({ loadShape: vi.fn() }));

const loadMock = vi.mocked(loadShape);

interface FakeLease extends ShapeLease {
    invalidate: () => void;
    released: boolean;
}

function fakeLease(id: number): FakeLease {
    let state: LeaseState = "unplaced";
    const callbacks = new Set<(state: LeaseState) => void>();
    const lease = {
        id: id as LocalId,
        released: false,
        get state() {
            return state;
        },
        onStateChange: (callback: (state: LeaseState) => void) => {
            callbacks.add(callback);
            return () => callbacks.delete(callback);
        },
        release: () => {
            if (state === "invalid") return;
            state = "invalid";
            lease.released = true;
        },
        invalidate: () => {
            state = "invalid";
            for (const callback of callbacks) callback(state);
        },
    };
    return lease as FakeLease;
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => (resolve = r));
    return { promise, resolve };
}

async function flush(): Promise<void> {
    await nextTick();
    await new Promise((resolve) => setTimeout(resolve));
}

const A = "a" as GlobalId;
const B = "b" as GlobalId;

describe("Mod shapes api", () => {
    const api = buildShapesApi("test-mod");

    beforeEach(() => {
        loadMock.mockReset();
        clearRegistrations("test-mod");
    });

    describe("load", () => {
        it("should release handles that are still held when the mod is unloaded", async () => {
            const lease = fakeLease(1);
            loadMock.mockResolvedValue(lease);

            const handle = await api.load(A);
            expect(handle!.state).toBe("unplaced");

            clearRegistrations("test-mod");
            expect(lease.released).toBe(true);
            expect(handle!.state).toBe("invalid");
        });

        it("should resolve to undefined when the shape can't be loaded", async () => {
            loadMock.mockResolvedValue(undefined);
            expect(await api.load(A)).toBeUndefined();
        });
    });

    describe("use", () => {
        it("should follow the shape and release the previous handle", async () => {
            const leaseA = fakeLease(1);
            const leaseB = fakeLease(2);
            loadMock.mockImplementation((shape) => Promise.resolve(shape === A ? leaseA : leaseB));

            const scope = effectScope();
            const shape = ref<GlobalId | undefined>(A);
            const handle = scope.run(() => api.use(shape))!;
            await flush();
            expect(handle.value?.id).toBe(1);

            shape.value = B;
            await flush();
            expect(leaseA.released).toBe(true);
            expect(handle.value?.id).toBe(2);

            shape.value = undefined;
            await flush();
            expect(leaseB.released).toBe(true);
            expect(handle.value).toBeUndefined();

            scope.stop();
        });

        it("should release a handle that finishes loading after the shape changed", async () => {
            const slow = deferred<ShapeLease | undefined>();
            const leaseA = fakeLease(1);
            const leaseB = fakeLease(2);
            loadMock.mockImplementation((shape) => (shape === A ? slow.promise : Promise.resolve(leaseB)));

            const scope = effectScope();
            const shape = ref<GlobalId>(A);
            const handle = scope.run(() => api.use(shape))!;
            await flush();
            shape.value = B;
            await flush();
            slow.resolve(leaseA);
            await flush();

            expect(leaseA.released).toBe(true);
            expect(handle.value?.id).toBe(2);

            scope.stop();
        });

        it("should become undefined when the handle is invalidated", async () => {
            const lease = fakeLease(1);
            loadMock.mockResolvedValue(lease);

            const scope = effectScope();
            const handle = scope.run(() => api.use(A))!;
            await flush();

            lease.invalidate();
            expect(handle.value).toBeUndefined();

            scope.stop();
        });

        it("should release the handle when the scope is disposed, also while loading", async () => {
            const lease = fakeLease(1);
            loadMock.mockResolvedValue(lease);
            const scope = effectScope();
            scope.run(() => api.use(A));
            await flush();
            scope.stop();
            expect(lease.released).toBe(true);

            const slow = deferred<ShapeLease | undefined>();
            const late = fakeLease(2);
            loadMock.mockReturnValue(slow.promise);
            const loadingScope = effectScope();
            loadingScope.run(() => api.use(B));
            await flush();
            loadingScope.stop();
            slow.resolve(late);
            await flush();
            expect(late.released).toBe(true);
        });
    });
});
