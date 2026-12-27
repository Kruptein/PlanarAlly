import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ApiShape } from "../../../src/apiTypes";
import { toGP } from "../../../src/core/geometry";
import type { GlobalId, LocalId } from "../../../src/core/id";
import { placeInSystems } from "../../../src/core/systems";
import { fetchFullShape, sendShapeSubscribe, sendShapeUnsubscribe } from "../../../src/game/api/emits/shape/core";
import { socket } from "../../../src/game/api/socket";
import { getLocalId, getShape, isLeased, knownId } from "../../../src/game/id";
import { type LeaseState, loadShape } from "../../../src/game/shapes/loaded";
import { type CompactForm, instantiateCompactForm } from "../../../src/game/shapes/transformations";

const placed = vi.hoisted(() => new Set<number>());

// The test shapes are not on a layer, placement is controlled by the tests
vi.mock(import("../../../src/game/id"), async (importOriginal) => ({
    ...(await importOriginal()),
    isPlaced: (id: LocalId) => placed.has(id),
}));

vi.mock(import("../../../src/game/api/emits/shape/core"), async (importOriginal) => ({
    ...(await importOriginal()),
    fetchFullShape: vi.fn(),
    sendShapeSubscribe: vi.fn(),
    sendShapeUnsubscribe: vi.fn(),
}));

// Instantiating real shape data needs assets and floors, a plain rect with the right GlobalId is enough here
vi.mock(import("../../../src/game/shapes/transformations"), async (importOriginal) => {
    const { reserveLocalId } = await import("../../../src/game/id");
    const { Rect } = await import("../../../src/game/shapes/variants/rect");
    return {
        ...(await importOriginal()),
        loadFromServer: vi.fn(
            (data: ApiShape) =>
                Promise.resolve({ id: reserveLocalId(data.uuid), core: { uuid: data.uuid } }) as Promise<CompactForm>,
        ),
        instantiateCompactForm: vi.fn(
            (compact: CompactForm) => getShape(compact.id) ?? new Rect(toGP(0, 0), 1, 1, { uuid: compact.core.uuid }),
        ),
    };
});

const subscribeMock = vi.mocked(sendShapeSubscribe);
const unsubscribeMock = vi.mocked(sendShapeUnsubscribe);
const fetchMock = vi.mocked(fetchFullShape);
const instantiateMock = vi.mocked(instantiateCompactForm);

// oxlint-disable-next-line typescript/unbound-method
const socketOnMock = vi.mocked(socket.on);
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters
function socketHandler<T extends (...args: never[]) => unknown>(event: string): T {
    const call = socketOnMock.mock.calls.find(([name]) => name === event);
    if (call === undefined) throw new Error(`No handler for ${event}`);
    return call[1] as unknown as T;
}
const onUnavailable = socketHandler<(shape: GlobalId) => void>("Shape.Unavailable");
const onRefresh = socketHandler<(data: ApiShape) => Promise<void>>("Shape.Refresh");
const onConnect = socketHandler<() => Promise<void>>("connect");

let counter = 0;
function newGlobalId(): GlobalId {
    return `00000000-0000-0000-0000-${(++counter).toString().padStart(12, "0")}` as GlobalId;
}

function serverData(shape: GlobalId): { shape: ApiShape } {
    return { shape: { uuid: shape } as ApiShape };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => (resolve = r));
    return { promise, resolve };
}

function isLoaded(shape: GlobalId): boolean {
    const id = getLocalId(shape, false);
    return id !== undefined && knownId(id);
}

// A shape that is already on the map in the current location
function placeShape(shape: GlobalId): LocalId {
    const id = instantiateMock(
        { id: getLocalId(shape, false), core: { uuid: shape } } as CompactForm,
        "load",
        () => {},
    )!.id;
    placed.add(id);
    return id;
}

describe("Loaded shapes", () => {
    beforeEach(() => {
        subscribeMock.mockReset().mockResolvedValue(true);
        unsubscribeMock.mockReset();
        fetchMock.mockReset().mockImplementation((shape) => Promise.resolve(serverData(shape)));
        instantiateMock.mockClear();
    });

    describe("loadShape", () => {
        it("should load a shape outside the current location without placing it", async () => {
            const shape = newGlobalId();
            const lease = await loadShape(shape);

            expect(lease).toBeDefined();
            expect(lease!.state).toBe("unplaced");
            expect(getLocalId(shape, false)).toBe(lease!.id);
            expect(isLeased(lease!.id)).toBe(true);
            expect(subscribeMock).toHaveBeenCalledExactlyOnceWith(shape);
            expect(fetchMock).toHaveBeenCalledExactlyOnceWith(shape);
        });

        it("should subscribe before fetching the shape", async () => {
            const shape = newGlobalId();
            const order: string[] = [];
            subscribeMock.mockImplementation(() => {
                order.push("subscribe");
                return Promise.resolve(true);
            });
            fetchMock.mockImplementation((s) => {
                order.push("fetch");
                return Promise.resolve(serverData(s));
            });

            await loadShape(shape);
            expect(order).toEqual(["subscribe", "fetch"]);
        });

        it("should resolve to undefined if the subscription is refused", async () => {
            const shape = newGlobalId();
            subscribeMock.mockResolvedValue(false);

            expect(await loadShape(shape)).toBeUndefined();
            expect(fetchMock).not.toHaveBeenCalled();
            expect(isLoaded(shape)).toBe(false);
        });

        it("should resolve to undefined if the shape can not be fetched", async () => {
            const shape = newGlobalId();
            fetchMock.mockResolvedValue(undefined);

            expect(await loadShape(shape)).toBeUndefined();
            expect(unsubscribeMock).toHaveBeenCalledExactlyOnceWith(shape);
        });

        it("should share the subscription and the fetch between loads of the same shape", async () => {
            const shape = newGlobalId();
            const [a, b] = await Promise.all([loadShape(shape), loadShape(shape)]);

            expect(a!.id).toBe(b!.id);
            expect(subscribeMock).toHaveBeenCalledOnce();
            expect(fetchMock).toHaveBeenCalledOnce();
        });

        it("should use a placed shape as is", async () => {
            const shape = newGlobalId();
            const id = placeShape(shape);

            const lease = await loadShape(shape);
            expect(lease!.id).toBe(id);
            expect(lease!.state).toBe("placed");
            expect(fetchMock).not.toHaveBeenCalled();
            // Updates of placed shapes are received through the location, the subscription keeps the lease in sync
            expect(subscribeMock).toHaveBeenCalledExactlyOnceWith(shape);
        });

        it("should not keep a shape that became unavailable while loading", async () => {
            const shape = newGlobalId();
            const fetch = deferred<{ shape: ApiShape } | undefined>();
            fetchMock.mockReturnValue(fetch.promise);

            const loading = loadShape(shape);
            await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
            onUnavailable(shape);
            fetch.resolve(serverData(shape));

            expect(await loading).toBeUndefined();
            expect(isLoaded(shape)).toBe(false);
            // The server already dropped the subscription
            expect(unsubscribeMock).not.toHaveBeenCalled();
        });
    });

    describe("release", () => {
        beforeEach(() => {
            vi.useFakeTimers();
        });

        afterEach(() => {
            vi.useRealTimers();
        });

        it("should drop an unplaced shape and unsubscribe a while after the last lease is released", async () => {
            const shape = newGlobalId();
            const a = await loadShape(shape);
            const b = await loadShape(shape);

            a!.release();
            b!.release();
            expect(isLoaded(shape)).toBe(true);
            expect(unsubscribeMock).not.toHaveBeenCalled();

            vi.runAllTimers();
            expect(isLoaded(shape)).toBe(false);
            expect(unsubscribeMock).toHaveBeenCalledExactlyOnceWith(shape);
        });

        it("should reuse a released shape that is loaded again in the meantime", async () => {
            const shape = newGlobalId();
            const first = await loadShape(shape);
            first!.release();

            const second = await loadShape(shape);
            vi.runAllTimers();
            expect(second!.id).toBe(first!.id);
            expect(second!.state).toBe("unplaced");
            expect(isLeased(second!.id)).toBe(true);
            expect(subscribeMock).toHaveBeenCalledOnce();
            expect(fetchMock).toHaveBeenCalledOnce();
            expect(unsubscribeMock).not.toHaveBeenCalled();

            second!.release();
            vi.runAllTimers();
            expect(isLoaded(shape)).toBe(false);
            expect(unsubscribeMock).toHaveBeenCalledExactlyOnceWith(shape);
        });

        it("should drop a released shape that becomes unavailable in the meantime", async () => {
            const shape = newGlobalId();
            const lease = await loadShape(shape);
            lease!.release();

            onUnavailable(shape);
            expect(isLoaded(shape)).toBe(false);
            vi.runAllTimers();
            // The server already dropped the subscription
            expect(unsubscribeMock).not.toHaveBeenCalled();
        });

        it("should keep a placed shape", async () => {
            const shape = newGlobalId();
            const id = placeShape(shape);
            const lease = await loadShape(shape);

            lease!.release();
            vi.runAllTimers();
            expect(knownId(id)).toBe(true);
            expect(isLeased(id)).toBe(false);
            expect(unsubscribeMock).toHaveBeenCalledExactlyOnceWith(shape);
        });

        it("should have no effect when releasing more than once", async () => {
            const shape = newGlobalId();
            const a = await loadShape(shape);
            const b = await loadShape(shape);

            a!.release();
            a!.release();
            expect(isLoaded(shape)).toBe(true);
            expect(b!.state).toBe("unplaced");
        });

        it("should not report a release as a state change", async () => {
            const lease = await loadShape(newGlobalId());
            const states: LeaseState[] = [];
            lease!.onStateChange((state) => states.push(state));

            lease!.release();
            expect(lease!.state).toBe("invalid");
            expect(states).toEqual([]);
        });
    });

    describe("invalidation", () => {
        it("should invalidate all leases and drop an unplaced shape when it becomes unavailable", async () => {
            const shape = newGlobalId();
            const a = await loadShape(shape);
            const b = await loadShape(shape);
            const states: LeaseState[] = [];
            a!.onStateChange((state) => states.push(state));

            onUnavailable(shape);

            expect(a!.state).toBe("invalid");
            expect(b!.state).toBe("invalid");
            expect(states).toEqual(["invalid"]);
            expect(isLoaded(shape)).toBe(false);

            // Releasing afterwards has no effect, the server already dropped the subscription
            a!.release();
            b!.release();
            expect(unsubscribeMock).not.toHaveBeenCalled();
        });

        it("should keep a placed shape on the map", async () => {
            const shape = newGlobalId();
            const id = placeShape(shape);
            const lease = await loadShape(shape);

            onUnavailable(shape);
            expect(lease!.state).toBe("invalid");
            expect(knownId(id)).toBe(true);
            expect(isLeased(id)).toBe(false);
        });

        it("should report invalidation right away to callbacks registered afterwards", async () => {
            const shape = newGlobalId();
            const lease = await loadShape(shape);
            onUnavailable(shape);

            const callback = vi.fn();
            lease!.onStateChange(callback);
            expect(callback).toHaveBeenCalledExactlyOnceWith("invalid");
        });

        it("should not call removed callbacks", async () => {
            const shape = newGlobalId();
            const lease = await loadShape(shape);
            const callback = vi.fn();
            const remove = lease!.onStateChange(callback);

            remove();
            onUnavailable(shape);
            expect(callback).not.toHaveBeenCalled();
        });
    });

    describe("placement", () => {
        it("should report placement changes once they're done", async () => {
            const shape = newGlobalId();
            const lease = await loadShape(shape);
            const states: LeaseState[] = [];
            lease!.onStateChange((state) => states.push(state));

            placed.add(lease!.id);
            placeInSystems(lease!.id);
            expect(states).toEqual([]);
            await Promise.resolve();
            expect(states).toEqual(["placed"]);
            expect(lease!.state).toBe("placed");
        });

        it("should not report a placement that didn't change the state", async () => {
            const shape = newGlobalId();
            const id = placeShape(shape);
            const lease = await loadShape(shape);
            const states: LeaseState[] = [];
            lease!.onStateChange((state) => states.push(state));

            // e.g. a layer move removes the shape and adds it again
            placeInSystems(id);
            await Promise.resolve();
            expect(states).toEqual([]);
        });
    });

    describe("server updates", () => {
        it("should rebuild an unplaced shape from refreshed data", async () => {
            const shape = newGlobalId();
            await loadShape(shape);
            instantiateMock.mockClear();

            await onRefresh(serverData(shape).shape);
            expect(instantiateMock).toHaveBeenCalledOnce();
        });

        it("should leave refreshing placed shapes to the location", async () => {
            const shape = newGlobalId();
            placeShape(shape);
            await loadShape(shape);
            instantiateMock.mockClear();

            await onRefresh(serverData(shape).shape);
            expect(instantiateMock).not.toHaveBeenCalled();
        });

        it("should renew subscriptions after a reconnect and invalidate refused ones", async () => {
            const kept = newGlobalId();
            const refused = newGlobalId();
            const keptLease = await loadShape(kept);
            const refusedLease = await loadShape(refused);
            subscribeMock.mockClear();
            fetchMock.mockClear();
            subscribeMock.mockImplementation((shape) => Promise.resolve(shape === kept));

            await onConnect();

            expect(subscribeMock).toHaveBeenCalledWith(kept);
            expect(subscribeMock).toHaveBeenCalledWith(refused);
            expect(keptLease!.state).toBe("unplaced");
            expect(refusedLease!.state).toBe("invalid");
            expect(isLoaded(refused)).toBe(false);
            // Updates can have been missed while disconnected
            expect(fetchMock).toHaveBeenCalledExactlyOnceWith(kept);

            keptLease!.release();
        });
    });
});
