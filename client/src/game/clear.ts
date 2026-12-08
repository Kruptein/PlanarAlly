import { clearSystems } from "../core/systems";
import type { SystemClearReason } from "../core/systems/models";
import { locationStore } from "../store/location";

import { clearIds } from "./id";
import { stopDrawLoop } from "./rendering/core";
import { exportLeasedShapes, restoreLeasedShapes } from "./shapes/loaded";
import { visionState } from "./vision/state";

export function clearGame(reason: SystemClearReason): void {
    const leased = exportLeasedShapes();
    stopDrawLoop();
    visionState.clear();
    locationStore.setLocations([], false);
    const layers = document.getElementById("layers");
    if (layers) layers.innerHTML = "";
    clearSystems(reason, new Set(leased.map((compact) => compact.id)));
    clearIds(new Map(leased.map((compact) => [compact.id, compact.core.uuid])));
    restoreLeasedShapes(leased);
}
