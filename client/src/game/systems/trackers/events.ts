import type {
    ApiOptionalTracker,
    ApiTracker,
    ShapeSetTrackerValue,
    TrackerMove,
    TrackerSwapOrdering,
} from "../../../apiTypes";
import { UI_SYNC } from "../../../core/models/types";
import { socket } from "../../api/socket";
import { getLocalId, knownId } from "../../id";

import { partialTrackerFromServer, trackersFromServer } from "./conversion";

import { trackerSystem } from ".";

socket.on("Shape.Options.Tracker.Remove", (data: ShapeSetTrackerValue): void => {
    const shape = getLocalId(data.shape);
    if (shape === undefined) return;
    trackerSystem.remove(shape, data.value, UI_SYNC);
});

socket.on("Shape.Options.Tracker.Create", (data: ApiTracker): void => {
    const shape = getLocalId(data.shape);
    if (shape === undefined) return;
    trackerSystem.add(shape, trackersFromServer(data)[0]!, UI_SYNC);
});

socket.on("Shape.Options.Tracker.Update", (data: ApiOptionalTracker): void => {
    const shape = getLocalId(data.shape);
    if (shape === undefined) return;
    trackerSystem.update(shape, data.uuid, partialTrackerFromServer(data), UI_SYNC);
});

socket.on("Shape.Options.Tracker.Move", (data: TrackerMove): void => {
    // Either shape can be unknown, the server sends the tracker as a new one if only the new shape is known
    const shape = getLocalId(data.shape, false);
    const newShape = getLocalId(data.new_shape, false);
    const tracker = shape === undefined ? undefined : trackerSystem.get(shape, data.tracker);
    if (shape === undefined || tracker === undefined) return;

    trackerSystem.remove(shape, data.tracker, UI_SYNC);
    if (newShape !== undefined && knownId(newShape)) trackerSystem.add(newShape, tracker, UI_SYNC);
});

socket.on("Shape.Options.Tracker.SwapOrdering", (data: TrackerSwapOrdering): void => {
    const shape = getLocalId(data.shape);
    if (shape === undefined) return;
    trackerSystem.swapTrackerPositions(shape, data.tracker, data.other_tracker, UI_SYNC);
});
