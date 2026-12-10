import { describe, expect, it } from "vitest";

import type { ApiModMeta } from "../../src/apiTypes";
import { HOST_MOD_API_VERSION, requirementProblems } from "../../src/mods/requirements";

function meta(tag: string, version: string, extra: Partial<ApiModMeta> = {}): ApiModMeta {
    return {
        tag,
        name: tag,
        version,
        author: "",
        shortDescription: "",
        description: "",
        dependencies: {},
        hash: "hash",
        hasCss: false,
        dev: false,
        ...extra,
    };
}

describe("requirementProblems", () => {
    it("accepts a mod without requirements", () => {
        expect(requirementProblems(meta("pa.sheet", "1.0.0"), [])).toEqual([]);
    });

    it("checks the host mod API range", () => {
        expect(requirementProblems(meta("pa.sheet", "1.0.0", { modApi: `^${HOST_MOD_API_VERSION}` }), [])).toEqual([]);
        expect(requirementProblems(meta("pa.sheet", "1.0.0", { modApi: ">=999.0.0" }), [])).toHaveLength(1);
        expect(requirementProblems(meta("pa.sheet", "1.0.0", { modApi: "not a range" }), [])).toHaveLength(1);
    });

    it("checks dependencies against the loaded mods", () => {
        const sheet = meta("pa.sheet", "1.0.0", { dependencies: { "pa.srd": "^0.2.0" } });
        expect(requirementProblems(sheet, [])).toEqual(["Needs pa.srd ^0.2.0, which is not loaded"]);
        expect(requirementProblems(sheet, [meta("pa.srd", "0.1.0")])).toEqual(["Needs pa.srd ^0.2.0, found 0.1.0"]);
        expect(requirementProblems(sheet, [meta("pa.srd", "0.2.3")])).toEqual([]);
    });

    it("accepts pre-release dependencies for plain ranges", () => {
        const sheet = meta("pa.sheet", "1.0.0", { dependencies: { "pa.srd": ">=0.2.0" } });
        expect(requirementProblems(sheet, [meta("pa.srd", "0.3.0-rc.1")])).toEqual([]);
    });
});
