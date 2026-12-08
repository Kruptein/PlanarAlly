import { beforeEach, describe, expect, it } from "vitest";

import type { LocalId } from "../../../../src/core/id";
import { customDataSystem } from "../../../../src/game/systems/customData";
import { customDataState } from "../../../../src/game/systems/customData/state";
import type { ElementId, UiShapeCustomData } from "../../../../src/game/systems/customData/types";

const shape = 1 as LocalId;
const other = 2 as LocalId;

function element(value: number): UiShapeCustomData {
    return {
        id: value as ElementId,
        source: "test",
        prefix: "/",
        name: "hp",
        kind: "number",
        value,
        reference: null,
        description: null,
    } as UiShapeCustomData;
}

describe("Custom data state of rebuilt shapes", () => {
    beforeEach(() => {
        customDataSystem.clear("full-loading", new Set());
    });

    it("should keep loaded state when the shape is unloaded and imported again", () => {
        customDataSystem.importLate(shape, [element(1)], "load");
        customDataSystem.loadState(shape, "sheet");

        customDataSystem.unload(shape);
        customDataSystem.importLate(shape, [element(2)], "load");

        expect(customDataState.raw.data.get(shape)?.[0]?.value).toBe(2);
        expect(customDataState.raw.leases.get(shape)?.has("sheet")).toBe(true);
    });

    it("should not load state for a shape nobody uses", () => {
        customDataSystem.importLate(shape, [element(1)], "load");

        expect(customDataState.raw.data.has(shape)).toBe(false);
    });

    it("should drop loaded state when the shape is dropped", () => {
        customDataSystem.importLate(shape, [element(1)], "load");
        customDataSystem.loadState(shape, "sheet");

        customDataSystem.drop(shape);
        customDataSystem.importLate(shape, [element(2)], "load");

        expect(customDataState.raw.data.has(shape)).toBe(false);
        expect(customDataState.raw.leases.has(shape)).toBe(false);
    });

    it("should only keep the loaded state of kept shapes on clear", () => {
        for (const id of [shape, other]) {
            customDataSystem.importLate(id, [element(1)], "load");
            customDataSystem.loadState(id, "sheet");
        }

        customDataSystem.clear("partial-loading", new Set([shape]));
        customDataSystem.importLate(shape, [element(2)], "load");
        customDataSystem.importLate(other, [element(2)], "load");

        expect(customDataState.raw.data.get(shape)?.[0]?.value).toBe(2);
        expect(customDataState.raw.data.has(other)).toBe(false);
        expect(customDataState.raw.leases.has(other)).toBe(false);
    });
});
