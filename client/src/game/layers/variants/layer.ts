import { toRaw } from "vue";

import type { ApiShape } from "../../../apiTypes";
import { g2l, l2g, l2gz } from "../../../core/conversions";
import { Ray, cloneP, toLP } from "../../../core/geometry";
import type { LocalId } from "../../../core/id";
import { InvalidationMode, SyncMode, UI_SYNC } from "../../../core/models/types";
import { placeInSystems } from "../../../core/systems";
import { callbackProvider } from "../../../core/utils";
import { debugLayers } from "../../../localStorageHelpers";
import { activeShapeStore } from "../../../store/activeShape";
import { sendRemoveShapes, sendShapeOrder } from "../../api/emits/shape/core";
import { dropId, getGlobalId, getShape, isLeased } from "../../id";
import type { ILayer } from "../../interfaces/layer";
import type { IShape } from "../../interfaces/shape";
import { LayerName } from "../../models/floor";
import type { FloorId } from "../../models/floor";
import { addOperation } from "../../operations/undo";
import { drawAuras } from "../../rendering/auras";
import { drawTear } from "../../rendering/basic";
import { drawCells } from "../../rendering/grid";
import { demoteShape } from "../../shapes/loaded";
import { createOnServer, fromSystemForm, instantiateCompactForm, loadFromServer } from "../../shapes/transformations";
import { BoundingRect } from "../../shapes/variants/simple/boundingRect";
import { accessSystem } from "../../systems/access";
import { accessState } from "../../systems/access/state";
import { floorSystem } from "../../systems/floors";
import { floorState } from "../../systems/floors/state";
import { gameState } from "../../systems/game/state";
import { groupSystem } from "../../systems/groups";
import { markerSystem } from "../../systems/markers";
import { positionSystem } from "../../systems/position";
import { propertiesSystem } from "../../systems/properties";
import { getProperties } from "../../systems/properties/state";
import { selectedSystem } from "../../systems/selected";
import { locationSettingsSystem } from "../../systems/settings/location";
import { locationSettingsState } from "../../systems/settings/location/state";
import { playerSettingsState } from "../../systems/settings/players/state";
import { TriangulationTarget, VisibilityMode, visionState } from "../../vision/state";
import { updateCanvasDimensions, updateCanvasPixelRatio } from "../canvas";

const SECTOR_SIZE = 200;

// js does negative modulo different than expected
function mod(n: number, m: number): number {
    return ((n % m) + m) % m;
}

function getSector(val: number): number {
    const round = Math.floor(val);
    return round - mod(round, SECTOR_SIZE);
}

export class Layer implements ILayer {
    ctx: CanvasRenderingContext2D;

    // When set to false, the layer will be redrawn on the next tick
    protected valid = true;

    playerEditable = false;
    selectable = false;

    isVisionLayer = false;

    // The collection of shapes that this layer contains.
    // These are ordered on a depth basis.
    protected shapes: IShape[] = [];
    shapesInSector: IShape[] = [];
    protected xSectors = new Map<number, Set<LocalId>>();
    protected ySectors = new Map<number, Set<LocalId>>();
    private shapeSectorKeys = new Map<LocalId, { x: number[]; y: number[] }>();

    private viewSectorLeft = 0;
    private viewSectorRight = 0;
    private viewSectorTop = 0;
    private viewSectorBot = 0;
    private viewComputed = false;

    shapeIdsInSector = new Set<LocalId>();

    points = new Map<string, Set<LocalId>>();

    // Extra selection highlighting settings
    protected selectionColor = "#CC0000";
    protected selectionWidth = 2;

    // This is used to handle extra work after the layer has been drawn
    // Usually done for some rare extra manual shape draws
    // These are one-shot callbacks
    postDrawCallback = callbackProvider();
    // Somewhat similar, but these are persistent callbacks
    // You have to specifically remove yourself again from this array
    private drawCallbacks: Array<(ctx: CanvasRenderingContext2D) => void> = [];

    constructor(
        public canvas: HTMLCanvasElement,
        public name: LayerName,
        public floor: FloorId,
        protected index: number,
    ) {
        this.ctx = canvas.getContext("2d")!;
    }

    isValid(): boolean {
        return this.valid;
    }

    /**
     * Recomputes which shapes are in the view sectors.
     * This is skipped if the view sectors did not change, use `force` when the shapes themselves changed.
     */
    updateView(options?: { force?: boolean }): void {
        // Also applies when bailing below, so the next call after board initialization still recomputes
        if (options?.force === true) {
            this.viewComputed = false;
            this.shapeIdsInSector.clear();
            this.shapesInSector = [];
        }
        if (!gameState.raw.boardInitialized) return;

        const topLeft = l2g(toLP(0, 0));
        const botRight = l2g(toLP(this.width, this.height));
        const newLeft = getSector(topLeft.x);
        const newRight = getSector(botRight.x);
        const newTop = getSector(topLeft.y);
        const newBot = getSector(botRight.y);

        if (
            this.viewComputed &&
            newLeft === this.viewSectorLeft &&
            newRight === this.viewSectorRight &&
            newTop === this.viewSectorTop &&
            newBot === this.viewSectorBot
        ) {
            return;
        }

        this.viewComputed = true;
        this.viewSectorLeft = newLeft;
        this.viewSectorRight = newRight;
        this.viewSectorTop = newTop;
        this.viewSectorBot = newBot;

        this.shapeIdsInSector.clear();

        const xVisible = new Set<LocalId>();
        for (let i = this.viewSectorLeft; i <= this.viewSectorRight; i += SECTOR_SIZE) {
            const xShapes = this.xSectors.get(i);
            if (xShapes !== undefined) {
                for (const id of xShapes) xVisible.add(id);
            }
        }

        for (let j = this.viewSectorTop; j <= this.viewSectorBot; j += SECTOR_SIZE) {
            const yShapes = this.ySectors.get(j);
            if (yShapes !== undefined) {
                for (const id of yShapes) {
                    if (xVisible.has(id)) this.shapeIdsInSector.add(id);
                }
            }
        }

        this.rebuildShapesInSector();
        visionState.updateSourcesInSector(this.floor, this.name, this.shapeIdsInSector);
    }

    private rebuildShapesInSector(): void {
        this.shapesInSector = [];
        for (const shape of this.shapes) {
            if (this.shapeIdsInSector.has(shape.id)) this.shapesInSector.push(shape);
        }
    }

    private isShapeInViewSectors(shapeId: LocalId): boolean {
        if (!gameState.raw.boardInitialized) return false;
        const keys = this.shapeSectorKeys.get(shapeId);
        if (keys === undefined) return false;
        if (!keys.x.some((k) => k >= this.viewSectorLeft && k <= this.viewSectorRight)) return false;
        return keys.y.some((k) => k >= this.viewSectorTop && k <= this.viewSectorBot);
    }

    updateSectors(shapeId: LocalId, aabb: BoundingRect): void {
        const wasInView = this.shapeIdsInSector.has(shapeId);
        this.removeShapeFromSectors(shapeId);
        this.addShapeToSectors(shapeId, aabb);

        if (wasInView !== this.isShapeInViewSectors(shapeId)) {
            this.updateView({ force: true });
        }
    }

    invalidate(skipLightUpdate: boolean): void {
        if (debugLayers) {
            console.groupCollapsed(`🗑 [${this.floor}] ${this.name}`);
            console.trace();
            console.groupEnd();
        }
        this.valid = false;
        if (!skipLightUpdate) {
            floorSystem.invalidateLight(this.floor);
        }
    }

    get isActiveLayer(): boolean {
        return toRaw(floorState.currentLayer.value) === this;
    }

    // Not derived from the canvas size, which lags behind pixelRatio changes until the canvas is resized
    get width(): number {
        return window.innerWidth;
    }

    get height(): number {
        return window.innerHeight;
    }

    resize(): void {
        updateCanvasDimensions(this.canvas);
    }

    updatePixelRatio(): void {
        updateCanvasPixelRatio(this.canvas);
    }

    // SHAPES

    /**
     * Returns the number of shapes on this layer
     */
    size(options: { onlyInView: boolean }): number {
        return this.getShapes(options).length;
    }

    private addShapeToSectors(shapeId: LocalId, aabb: BoundingRect): void {
        const xKeys: number[] = [];
        const yKeys: number[] = [];
        for (let i = getSector(aabb.topLeft.x); i <= getSector(aabb.topRight.x); i += SECTOR_SIZE) {
            let set = this.xSectors.get(i);
            if (set === undefined) {
                set = new Set();
                this.xSectors.set(i, set);
            }
            set.add(shapeId);
            xKeys.push(i);
        }
        for (let i = getSector(aabb.topLeft.y); i <= getSector(aabb.botLeft.y); i += SECTOR_SIZE) {
            let set = this.ySectors.get(i);
            if (set === undefined) {
                set = new Set();
                this.ySectors.set(i, set);
            }
            set.add(shapeId);
            yKeys.push(i);
        }
        this.shapeSectorKeys.set(shapeId, { x: xKeys, y: yKeys });
    }

    private removeShapeFromSectors(shapeId: LocalId): void {
        const keys = this.shapeSectorKeys.get(shapeId);
        if (keys !== undefined) {
            for (const k of keys.x) this.xSectors.get(k)?.delete(shapeId);
            for (const k of keys.y) this.ySectors.get(k)?.delete(shapeId);
            this.shapeSectorKeys.delete(shapeId);
        }
    }

    // Utility functions to do cleanup in case of layer move
    enterLayer(_shape: IShape): void {}
    exitLayer(_shape: IShape): void {}

    addShape(shape: IShape, sync: SyncMode, invalidate: InvalidationMode): void {
        shape.setLayer(this.floor, this.name);
        placeInSystems(shape.id);

        this.shapes.push(shape);
        this.addShapeToSectors(shape.id, shape.getAuraAABB());
        if (this.isShapeInViewSectors(shape.id)) {
            this.shapeIdsInSector.add(shape.id);
            this.shapesInSector.push(shape);
            visionState.addShapeToSourcesInView(this.floor, shape.id);
        }

        const props = getProperties(shape.id);
        if (props === undefined) return console.error("Missing shape properties");

        propertiesSystem.setBlocksVision(shape.id, props.blocksVision, UI_SYNC, invalidate !== InvalidationMode.NO);
        propertiesSystem.setBlocksMovement(shape.id, props.blocksMovement, UI_SYNC, invalidate !== InvalidationMode.NO);

        shape.invalidatePoints();

        // We delay compact generation as we don't want to do it for no_sync shapes
        let compact;
        if (sync !== SyncMode.NO_SYNC && !shape.preventSync) {
            compact = fromSystemForm(shape.id);
            createOnServer(compact, sync);
        }
        if (invalidate !== InvalidationMode.NO) this.invalidate(invalidate !== InvalidationMode.WITH_LIGHT);

        if (
            this.isActiveLayer &&
            activeShapeStore.state.id === undefined &&
            activeShapeStore.state.lastUuid === shape.id
        ) {
            selectedSystem.push(shape.id);
        }

        if (sync === SyncMode.FULL_SYNC && compact !== undefined) {
            addOperation({
                type: "shapeadd",
                shapes: [compact],
                floor: shape.floor!.name,
                layerName: shape.layer!.name,
            });
        }
        shape.onLayerAdd();
    }

    getShapes(options: { onlyInView: boolean }): readonly IShape[] {
        return options.onlyInView ? this.shapesInSector : this.shapes;
    }

    pushShapes(...shapes: IShape[]): void {
        this.shapes.push(...shapes);
        for (const shape of shapes) {
            shape.resetVisionIteration();
            this.addShapeToSectors(shape.id, shape.getAuraAABB());
        }
        this.updateView({ force: true });
    }

    setShapes(...shapes: IShape[]): void {
        this.shapes = shapes;
        this.xSectors.clear();
        this.ySectors.clear();
        this.shapeSectorKeys.clear();
        for (const shape of shapes) {
            shape.resetVisionIteration();
            this.addShapeToSectors(shape.id, shape.getAuraAABB());
        }
        this.updateView({ force: true });
    }

    async setServerShapes(shapes: ApiShape[]): Promise<void> {
        if (this.isActiveLayer) selectedSystem.clear(); // TODO: Fix keeping selection on those items that are not moved.
        for (const serverShape of shapes) {
            // oxlint-disable-next-line no-await-in-loop
            await this.setServerShape(serverShape);
        }
    }

    private async setServerShape(serverShape: ApiShape): Promise<void> {
        const compact = await loadFromServer(serverShape, { floor: this.floor, layer: this.name });
        instantiateCompactForm(compact, "load", (shape) => {
            let invalidate = InvalidationMode.NO;
            if (visionState.state.mode === VisibilityMode.TRIANGLE_ITERATIVE) {
                invalidate = InvalidationMode.WITH_LIGHT;
            }
            this.addShape(shape, SyncMode.NO_SYNC, invalidate);
        });
    }

    removeShape(shape: IShape, options: { sync: SyncMode; recalculate: boolean; dropShapeId: boolean }): boolean {
        const idx = this.shapes.indexOf(shape);
        if (idx < 0) {
            console.error("attempted to remove shape not in layer.");
            return false;
        }
        const gId = getGlobalId(shape.id);
        if (gId === undefined) {
            console.error("Removing shape without global id");
            return false;
        }

        // A leased shape is kept (without a layer) instead of dropped, its data has to be exported before it's removed
        const demoteFrom = options.dropShapeId && isLeased(shape.id) ? fromSystemForm(shape.id) : undefined;

        if (locationSettingsState.raw.spawnLocations.value.includes(gId)) {
            locationSettingsSystem.setSpawnLocations(
                locationSettingsState.raw.spawnLocations.value.filter((s) => s !== gId),
                locationSettingsState.raw.activeLocation,
                true,
            );
        }
        shape.removeDependentShapes({ dropShapeId: true });
        this.shapes.splice(idx, 1);
        this.removeShapeFromSectors(shape.id);
        if (this.shapeIdsInSector.delete(shape.id)) {
            const sectorIdx = this.shapesInSector.indexOf(shape);
            if (sectorIdx >= 0) this.shapesInSector.splice(sectorIdx, 1);
            visionState.removeShapeFromSourcesInView(this.floor, shape.id);
        }

        groupSystem.removeGroupMember(shape.id, false);

        if (options.sync !== SyncMode.NO_SYNC && !shape.preventSync)
            sendRemoveShapes({ uuids: [gId], temporary: options.sync === SyncMode.TEMP_SYNC });

        visionState.removeBlocker(TriangulationTarget.VISION, this.floor, shape, options.recalculate);
        visionState.removeBlocker(TriangulationTarget.MOVEMENT, this.floor, shape, options.recalculate);
        visionState.removeVisionSources(this.floor, shape.id);

        // Needs to be retrieved before dropping the ID
        const triggersVisionRecalc = shape.triggersVisionRecalc;

        if (demoteFrom !== undefined) demoteShape(demoteFrom);
        else if (options.dropShapeId) dropId(shape.id);
        markerSystem.removeMarker(shape.id, true);

        if (this.isActiveLayer) selectedSystem.remove(shape.id);

        this.invalidate(!triggersVisionRecalc);
        return true;
    }

    // TODO: This does not take into account shapes that the server does not know about
    moveShapeOrder(shape: IShape, destinationIndex: number, sync: SyncMode): void {
        const oldIdx = this.shapes.indexOf(shape);
        if (oldIdx === destinationIndex) return;
        this.shapes.splice(oldIdx, 1);
        this.shapes.splice(destinationIndex, 0, shape);
        if (sync !== SyncMode.NO_SYNC && !shape.preventSync) {
            const uuid = getGlobalId(shape.id);
            if (uuid)
                sendShapeOrder({
                    uuid,
                    index: destinationIndex,
                    temporary: sync === SyncMode.TEMP_SYNC,
                });
        }
        this.rebuildShapesInSector();
        this.invalidate(true);
    }

    // DRAW

    registerDrawCallback(cb: (ctx: CanvasRenderingContext2D) => void): void {
        this.drawCallbacks.push(cb);
    }

    unregisterDrawCallback(cb: (ctx: CanvasRenderingContext2D) => void): void {
        const idx = this.drawCallbacks.indexOf(cb);
        if (idx >= 0) this.drawCallbacks.splice(idx, 1);
    }

    hide(): void {
        this.canvas.style.display = "none";
    }

    show(): void {
        this.canvas.style.removeProperty("display");
    }

    clear(): void {
        this.ctx.clearRect(0, 0, this.width, this.height);
    }

    draw(doClear = true): void {
        if (!this.valid) {
            if (debugLayers) {
                console.groupCollapsed(`🖌 [${this.floor}] ${this.name}`);
                console.trace();
                console.groupEnd();
            }
            const ctx = this.ctx;
            const ogOP = ctx.globalCompositeOperation;

            if (doClear) this.clear();

            if (this.name !== LayerName.Lighting && this.selectable) {
                if (floorState.raw.layerIndex < this.index) ctx.globalAlpha = 0.3;
                else ctx.globalAlpha = 1.0;
            }

            // We iterate twice over all shapes
            // First to draw the auras and a second time to draw the shapes themselves
            // Otherwise auras from one shape could overlap another shape.

            const isActiveLayer = this.isActiveLayer;
            const gridType = locationSettingsState.raw.gridType.value;

            if (this.name !== LayerName.Lighting || isActiveLayer) {
                // Aura draw loop
                for (const shape of this.shapesInSector) {
                    if (shape.options.skipDraw ?? false) {
                        if (shape.options.lightShape === true) drawAuras(shape, ctx);
                        continue;
                    }

                    const props = getProperties(shape.id);
                    if (props?.showCells === true) {
                        drawCells(
                            ctx,
                            cloneP(shape.center),
                            shape.getSize(gridType),
                            { type: gridType, oddHexOrientation: props.oddHexOrientation },
                            {
                                fill: props.cellFillColour,
                                stroke: props.cellStrokeColour,
                                strokeWidth: props.cellStrokeWidth,
                            },
                        );
                    }

                    drawAuras(shape, ctx);
                }

                // Normal shape draw loop
                for (const shape of this.shapesInSector) {
                    if (shape.options.skipDraw ?? false) continue;
                    const props = getProperties(shape.id)!;
                    if (props.isInvisible && !accessSystem.hasAccessTo(shape.id, "vision", true)) continue;

                    shape.draw(ctx, false);
                }
            }

            if (isActiveLayer && selectedSystem.hasSelection) {
                ctx.fillStyle = this.selectionColor;
                ctx.strokeStyle = this.selectionColor;
                ctx.lineWidth = this.selectionWidth;
                for (const shape of selectedSystem.get()) {
                    shape.drawSelection(ctx);
                }
            }

            // If this is the last layer of the floor below, render some shadow
            if (floorState.raw.floorIndex > 0) {
                const lowerFloor = floorState.raw.floors[floorState.raw.floorIndex - 1];
                if (lowerFloor?.id === this.floor) {
                    const layers = floorSystem.getLayers(lowerFloor);
                    if (layers.at(-1)?.name === this.name) {
                        ctx.fillStyle = "rgba(0, 0, 0, 0.3)";
                        ctx.fillRect(0, 0, this.width, this.height);
                    }
                }
            }

            // show nearby tokens
            if (playerSettingsState.raw.showTokenDirections.value) {
                if (this.floor === floorState.currentFloor.value?.id && this.name === LayerName.Draw) {
                    const bbox = new BoundingRect(positionSystem.screenTopLeft, l2gz(this.width), l2gz(this.height));
                    const bboxCenter = bbox.center;
                    for (const token of accessState.activeTokens.value.get("vision") ?? []) {
                        let found = false;
                        const shape = getShape(token);
                        if (shape !== undefined && shape.floorId === this.floor && shape.type === "assetrect") {
                            if (!shape.visibleInCanvas({ w: this.width, h: this.height }, { includeAuras: false })) {
                                const ray = Ray.fromPoints(shape.center, bboxCenter);
                                const { hit, min } = bbox.containsRay(ray);
                                if (hit) {
                                    const drawSize = 60;
                                    let target = ray.get(min);
                                    const modifiedRay = new Ray(g2l(ray.get(min)), ray.direction);
                                    drawTear(modifiedRay, { fillColour: playerSettingsState.raw.rulerColour.value });
                                    target = ray.getPointAtDistance(l2gz(68), min);
                                    const localTarget = g2l(target);
                                    ctx.save();
                                    ctx.beginPath();
                                    ctx.arc(localTarget.x, localTarget.y, drawSize / 2, 0, Math.PI * 2, true);
                                    ctx.closePath();
                                    ctx.clip();
                                    shape.draw(ctx, false, { center: target, width: drawSize, height: drawSize });
                                    ctx.restore();
                                    positionSystem.setTokenDirection(token, localTarget);
                                    found = true;
                                }
                            }
                        }
                        if (!found) positionSystem.setTokenDirection(token, undefined);
                    }
                }
            }

            for (const cb of this.drawCallbacks) cb(ctx);

            ctx.globalCompositeOperation = ogOP;
            this.valid = true;
            this.postDrawCallback.resolveAll();
        } else {
            this.ctx.clearRect(0, 0, 1, 1);
        }
    }
}
