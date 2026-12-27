import { satisfies, validRange } from "semver";

import type { ApiModMeta } from "../apiTypes";

export const HOST_MOD_API_VERSION = __MOD_API_VERSION__;

// A pre-release host or dependency still satisfies plain ranges such as ">=0.7.0"
const RANGE_OPTIONS = { includePrerelease: true };

// What keeps a mod from loading, given the mods that are loaded
export function requirementProblems(meta: ApiModMeta, loaded: readonly ApiModMeta[]): string[] {
    const problems: string[] = [];
    if (meta.modApi !== undefined && meta.modApi !== null) {
        if (validRange(meta.modApi) === null) {
            problems.push(`Invalid mod API range "${meta.modApi}"`);
        } else if (!satisfies(HOST_MOD_API_VERSION, meta.modApi, RANGE_OPTIONS)) {
            problems.push(`Needs mod API ${meta.modApi}, this PlanarAlly provides ${HOST_MOD_API_VERSION}`);
        }
    }
    for (const [tag, range] of Object.entries(meta.dependencies)) {
        if (validRange(range) === null) {
            problems.push(`Invalid version range "${range}" for ${tag}`);
            continue;
        }
        const dependency = loaded.find((mod) => mod.tag === tag);
        if (dependency === undefined) {
            problems.push(`Needs ${tag} ${range}, which is not loaded`);
        } else if (!satisfies(dependency.version, range, RANGE_OPTIONS)) {
            problems.push(`Needs ${tag} ${range}, found ${dependency.version}`);
        }
    }
    return problems;
}
