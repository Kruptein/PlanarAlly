import type { GlobalPoint, Vector } from "../../core/geometry";
import type { GridType } from "../../core/grid";
import type { LocalId } from "../../core/id";
import type { Floor, FloorId, LayerName } from "../models/floor";
import type { ShapeOptions } from "../models/shapes";
import type { CompactShapeCore, CompactSubShapeCore } from "../shapes/transformations";
import type { DepShape, SHAPE_TYPE } from "../shapes/types";
import type { BoundingRect } from "../shapes/variants/simple/boundingRect";
import type { CharacterId } from "../systems/characters/models";
import type { BehindPatch } from "../vision/state";

import type { ILayer } from "./layer";

export interface SimpleShape {
    get center(): GlobalPoint;
}

export interface ShapeSize {
    x: number;
    y: number;
}

export interface IShape extends SimpleShape {
    readonly id: LocalId;
    readonly type: SHAPE_TYPE;

    character: CharacterId | undefined;

    get points(): [number, number][];
    get shadowPoints(): [number, number][];
    invalidatePoints: () => void;
    updatePoints: () => void;
    resetVisionIteration: () => void;

    getSize: (gridType: GridType) => ShapeSize;

    contains: (point: GlobalPoint, nearbyThreshold?: number) => boolean;

    snapToGrid: () => void;
    resizeToGrid: (resizePoint: number, retainAspectRatio: boolean) => void;
    resize: (resizePoint: number, point: GlobalPoint, retainAspectRatio: boolean) => number;

    onSystemsLoaded?: () => void;

    strokeWidth: number;

    globalCompositeOperation: GlobalCompositeOperation;

    showHighlight: boolean;

    ignoreZoomSize: boolean;

    preventSync: boolean;

    isSnappable: boolean;

    options: Partial<ShapeOptions>;

    __center: () => GlobalPoint;
    get center(): GlobalPoint;
    set center(centerPoint: GlobalPoint);

    get parentId(): LocalId | undefined;
    set parentId(pId: LocalId);

    get isClosed(): boolean;

    get triggersVisionRecalc(): boolean;

    onLayerAdd: () => void;

    get visionPolygon(): Path2D;
    _behindPatches: Map<LocalId, BehindPatch[]>;
    _visionBbox: BoundingRect | undefined;
    _parentId?: LocalId;

    get dependentShapes(): readonly DepShape[];

    // POSITION

    readonly floorId: FloorId | undefined;
    readonly layerName: LayerName | undefined;
    get floor(): Floor | undefined;
    get layer(): ILayer | undefined;
    get refPoint(): GlobalPoint;
    set refPoint(point: GlobalPoint);
    get angle(): number;
    set angle(angle: number);
    setLayer: (floor: FloorId, layer: LayerName) => void;
    // The shape stays loaded without being on the map (see shapes/loaded.ts)
    unsetLayer: () => void;
    getPositionRepresentation: () => { angle: number; points: [number, number][] };
    setPositionRepresentation: (position: { angle: number; points: [number, number][] }) => void;
    invalidate: (skipLightUpdate: boolean) => void;
    rotateAround: (point: GlobalPoint, angle: number) => void;
    rotateAroundAbsolute: (point: GlobalPoint, angle: number) => void;
    getPointIndex: (p: GlobalPoint, delta?: number) => number;
    getPointOrientation: (i: number) => Vector;

    // DRAWING

    draw: (
        ctx: CanvasRenderingContext2D,
        lightRevealRender: boolean,
        customScale?: { center: GlobalPoint; width: number; height: number },
    ) => void;
    drawPost: (ctx: CanvasRenderingContext2D, lightRevealRender: boolean) => void;
    drawSelection: (ctx: CanvasRenderingContext2D) => void;

    // VISION

    updateShapeVision: (alteredMovement: boolean, alteredVision: boolean) => void;

    // BOUNDING BOX

    getAABB: (delta?: number) => BoundingRect;
    getAuraAABB: () => BoundingRect;
    getBoundingBox: (delta?: number) => BoundingRect;

    // STATE

    asCompact: () => CompactSubShapeCore;
    // eslint-disable-next-line @typescript-eslint/method-signature-style
    fromCompact(core: CompactShapeCore, subShape: CompactSubShapeCore): void;

    // UTILITY

    visibleInCanvas: (max: { w: number; h: number }, options: { includeAuras: boolean }) => boolean;

    // DEPENDENT SHAPES

    addDependentShape: (depShape: DepShape) => void;
    removeDependentShape: (shapeId: LocalId, options: { dropShapeId: boolean }) => void;
    removeDependentShapes: (options: { dropShapeId: boolean }) => void;
}
