import { clearSystems } from "../core/systems";
import type { SystemClearReason } from "../core/systems/models";
import { locationStore } from "../store/location";

import { clearIds } from "./id";
import { stopDrawLoop } from "./rendering/core";
import { unplaceLeasedShapes } from "./shapes/loaded";
import { visionState } from "./vision/state";

export function clearGame(reason: SystemClearReason): void {
    const kept = unplaceLeasedShapes();
    stopDrawLoop();
    visionState.clear();
    locationStore.setLocations([], false);
    const layers = document.getElementById("layers");
    if (layers) layers.innerHTML = "";
    clearSystems(reason, kept);
    clearIds(kept);
}
