import { describe, expect, it, vi } from "vitest";

// temporary mock fix until activeshape is less circular import-y
vi.mock("../../../src/store/activeShape", () => ({
    activeShapeStore: {
        state: {},
    },
}));

import type { AssetId } from "../../../src/assets/models";
import type { LocalId } from "../../../src/core/id";
import { getShapeSystems } from "../../../src/core/systems";
import type { ShapeSystem } from "../../../src/core/systems/models";
import { DEFAULT_ACCESS_SYMBOL } from "../../../src/game/systems/access/models";
import type { AccessMap } from "../../../src/game/systems/access/models";
import type { ElementId } from "../../../src/game/systems/customData/types";
import { groupSystem } from "../../../src/game/systems/groups";
import { groupState } from "../../../src/game/systems/groups/state";
import type { NoteId } from "../../../src/game/systems/notes/types";
import type { TrackerId } from "../../../src/game/systems/trackers/models";
import { generateTestLocalId } from "../../helpers";

import { generateTestAura } from "./auras/helpers";

// All systems register themselves on import, new systems are picked up automatically
import.meta.glob("../../../src/game/systems/**/index.ts", { eager: true });

const GROUP = "kept-group";

// Data that differs from the defaults, every shape system with data needs an entry
const SAMPLES: Record<string, () => unknown> = {
    access: (): AccessMap =>
        new Map([[DEFAULT_ACCESS_SYMBOL, { edit: true, movement: true, vision: false }]]) as AccessMap,
    auras: () => [generateTestAura()],
    customData: () => [
        {
            id: 1 as ElementId,
            source: "test",
            prefix: "/",
            name: "hp",
            kind: "number",
            value: 5,
            reference: null,
            description: null,
        },
    ],
    door: () => ({ enabled: true }),
    groups: () => ({ groupId: GROUP, badge: 3 }),
    notes: () => ["note" as NoteId],
    properties: () => ({ name: "kept", isToken: true }),
    tp: () => ({ enabled: true }),
    trackers: () => [
        {
            uuid: "tracker" as TrackerId,
            visible: true,
            name: "hp",
            value: 3,
            maxvalue: 10,
            draw: false,
            primaryColor: "red",
            secondaryColor: "blue",
        },
    ],
    variants: () => [{ id: 1, name: "variant", assetId: 1 as AssetId, assetHash: "hash", width: 1, height: 1 }],
};

// Location state that is not kept for shapes that leave the location
const LOCATION_SYSTEMS = new Set(["initiative"]);

// Some systems throw for shapes they have no data for
function exportData(system: ShapeSystem<unknown>, id: LocalId): unknown {
    try {
        return system.export!(id);
    } catch {
        return undefined;
    }
}

describe("Clearing shape systems", () => {
    it("should keep the data of kept shapes and only of those", async () => {
        groupSystem.addNewGroup({ uuid: GROUP, characterSet: [], creationOrder: "incrementing" }, false);
        const kept = await generateTestLocalId();
        const dropped = await generateTestLocalId();
        const fresh = await generateTestLocalId();

        const systems = getShapeSystems().filter(
            ([name, system]) => system.export !== undefined && !LOCATION_SYSTEMS.has(name),
        );
        expect(systems.length).toBeGreaterThan(0);

        const before = new Map<string, unknown>();
        for (const [name, system] of systems) {
            const sample = SAMPLES[name];
            expect(sample, `missing sample data for the ${name} system`).toBeDefined();
            for (const id of [kept, dropped]) {
                system.import?.(id, sample!(), "load");
                system.importLate?.(id, sample!(), "load");
            }
            const exported = exportData(system, kept);
            expect(exported, `the ${name} sample is the default data`).not.toEqual(exportData(system, fresh));
            before.set(name, exported);
        }

        for (const [, system] of getShapeSystems()) system.clear("full-loading", new Set<LocalId>([kept]));

        for (const [name, system] of systems) {
            expect(exportData(system, kept), `the ${name} system lost kept data`).toEqual(before.get(name));
            expect(exportData(system, dropped), `the ${name} system kept dropped data`).toEqual(
                exportData(system, fresh),
            );
        }
        expect(groupState.readonly.groups.has(GROUP)).toBe(true);
        expect([...(groupState.readonly.groupMembers.get(GROUP) ?? [])]).toEqual([kept]);
    });
});
