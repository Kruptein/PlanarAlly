import type { LocalId } from "../../../core/id";
import { getShape } from "../../id";
import { TriangulationTarget, visionState } from "../../vision/state";

export function checkMovementSources(id: LocalId, blocksMovement: boolean, recalculate = true): boolean {
    // Shapes that are not placed get their blockers when they're added to a layer
    const floor = getShape(id)?.floorId;
    if (floor === undefined) return false;

    let alteredMovement = false;
    const movementBlockers = visionState.getBlockers(TriangulationTarget.MOVEMENT, floor);
    const obstructionIndex = movementBlockers.indexOf(id);
    if (blocksMovement && obstructionIndex === -1) {
        visionState.addBlocker(TriangulationTarget.MOVEMENT, id, floor, recalculate);
        alteredMovement = true;
    } else if (!blocksMovement && obstructionIndex >= 0) {
        visionState.sliceBlockers(TriangulationTarget.MOVEMENT, obstructionIndex, floor, recalculate);
        alteredMovement = true;
    }
    return alteredMovement;
}
