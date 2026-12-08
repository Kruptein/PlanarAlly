import type { ShapeHandle, ShapesApi } from "@planarally/mod-api";
import { type MaybeRefOrGetter, type Ref, onScopeDispose, shallowRef, toValue, watch } from "vue";

import type { GlobalId, LocalId } from "../core/id";
import { getGlobalId, getShape, isPlaced, knownId } from "../game/id";
import { loadShape } from "../game/shapes/loaded";

import { trackRegistration } from "./registry";

export function buildShapesApi(modId: string): ShapesApi {
    async function load(shape: GlobalId): Promise<ShapeHandle | undefined> {
        const lease = await loadShape(shape);
        if (lease === undefined) return undefined;

        // Handles the mod still holds are released when it's unloaded
        const release = trackRegistration(modId, lease.release);
        lease.onStateChange((state) => {
            if (state === "invalid") release();
        });

        const { id } = lease;
        return {
            id,
            globalId: shape,
            get character() {
                return lease.state === "invalid" ? undefined : getShape(id)?.character;
            },
            get state() {
                return lease.state;
            },
            onStateChange: lease.onStateChange,
            release,
        };
    }

    function use(shape: MaybeRefOrGetter<GlobalId | null | undefined>): Readonly<Ref<ShapeHandle | undefined>> {
        const handle = shallowRef<ShapeHandle>();
        let disposed = false;
        // Identifies the latest request, loads that resolve after the input changed are released right away
        let request = 0;

        watch(
            () => toValue(shape) ?? undefined,
            async (globalId) => {
                const current = ++request;
                handle.value?.release();
                handle.value = undefined;
                if (globalId === undefined) return;

                const loaded = await load(globalId);
                if (loaded === undefined) return;
                if (disposed || current !== request) {
                    loaded.release();
                    return;
                }
                handle.value = loaded;
                loaded.onStateChange((state) => {
                    if (state === "invalid" && handle.value === loaded) handle.value = undefined;
                });
            },
            { immediate: true },
        );
        onScopeDispose(() => {
            disposed = true;
            handle.value?.release();
            handle.value = undefined;
        });

        return handle;
    }

    return {
        getGlobalId: (id: LocalId) => (knownId(id) ? getGlobalId(id) : undefined),
        getCharacter: (id: LocalId) => getShape(id)?.character,
        isPlaced,
        load,
        use,
    };
}
