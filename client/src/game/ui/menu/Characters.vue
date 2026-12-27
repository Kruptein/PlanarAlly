<script setup lang="ts">
import { computed, type DeepReadonly, onUnmounted, reactive, ref, toRaw, unref } from "vue";
import { useI18n } from "vue-i18n";

import type { ApiCharacter } from "../../../apiTypes";
import { getImageSrcFromHash } from "../../../assets/utils";
import ContextMenu from "../../../core/components/contextMenu/ContextMenu.vue";
import type { Section } from "../../../core/components/contextMenu/types";
import { g2lz } from "../../../core/conversions";
import { useModal } from "../../../core/plugins/modals/plugin";
import { locationStore } from "../../../store/location";
import { sendLocationChange } from "../../api/emits/location";
import type { DropAssetInfo } from "../../dropAsset";
import { isPlaced } from "../../id";
import type { IShape } from "../../interfaces/shape";
import type { IAsset } from "../../interfaces/shapes/asset";
import { setCenterPosition } from "../../position";
import { characterSystem } from "../../systems/characters";
import { sendRemoveCharacter } from "../../systems/characters/emits";
import type { CharacterId } from "../../systems/characters/models";
import { characterState } from "../../systems/characters/state";
import { floorSystem } from "../../systems/floors";
import { floorState } from "../../systems/floors/state";
import { gameState } from "../../systems/game/state";
import { playerSystem } from "../../systems/players";
import { selectedSystem } from "../../systems/selected";
import { locationSettingsState } from "../../systems/settings/location/state";
import { uiState } from "../../systems/ui/state";

const { t } = useI18n();
const modals = useModal();

const characters = computed(() =>
    [...characterState.reactive.characters.values()].sort((a, b) => a.name.localeCompare(b.name)),
);

/** Where the character is placed, undefined when it is in the active location */
function getElsewhereLabel(char: DeepReadonly<ApiCharacter>): string | undefined {
    if (char.locationId === null) return t("game.ui.menu.Characters.not_placed");
    if (char.locationId === locationSettingsState.reactive.activeLocation) return undefined;
    return locationStore.getLocation(char.locationId)?.name ?? "??";
}

// Characters whose thumbnail could not be loaded, these fall back to the full image
const thumbnailMisses = reactive(new Set<CharacterId>());

// The native drag image is hidden in favour of our own preview,
// browsers (and platforms) disagree on how setDragImage offsets are applied, which misaligns it with the drop
const EMPTY_DRAG_IMAGE = new Image();
EMPTY_DRAG_IMAGE.src = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

const dragPreview = ref<{ src: string; width: number; height: number; x: number; y: number }>();

/** The on-screen size the character will have when dropped on the map */
function getMapSize(charId: CharacterId): { width: number; height: number } | undefined {
    const shape = characterSystem.getShape(charId) as IAsset | undefined;
    const char = characterState.raw.characters.get(charId);
    const width = g2lz(shape?.w ?? char?.width ?? 0);
    const height = g2lz(shape?.h ?? char?.height ?? 0);
    if (width <= 0 || height <= 0) return undefined;
    return { width, height };
}

function updateDragPreview(event: DragEvent): void {
    // Some browsers report 0,0 for the last drag events
    if (dragPreview.value === undefined || (event.clientX === 0 && event.clientY === 0)) return;
    dragPreview.value.x = event.clientX;
    dragPreview.value.y = event.clientY;
}

function stopDragPreview(): void {
    dragPreview.value = undefined;
    document.removeEventListener("dragover", updateDragPreview, true);
    document.removeEventListener("drop", stopDragPreview, true);
}

onUnmounted(stopDragPreview);

function dragStart(event: DragEvent, charId: CharacterId): void {
    if (!gameState.isDmOrFake.value) return;
    if (event.dataTransfer === null) return;
    const char = characterState.raw.characters.get(charId);
    if (char === undefined) return;

    event.dataTransfer.setDragImage(EMPTY_DRAG_IMAGE, 0, 0);
    const size = getMapSize(charId);
    if (size !== undefined) {
        dragPreview.value = { src: getImageSrcFromHash(char.assetHash), ...size, x: event.clientX, y: event.clientY };
        document.addEventListener("dragover", updateDragPreview, true);
        document.addEventListener("drop", stopDragPreview, true);
    }
    event.dataTransfer.setData(
        "text/plain",
        JSON.stringify({ assetHash: char.assetHash, assetId: char.assetId, characterId: charId } as DropAssetInfo),
    );
}

function getPlacedShape(charId: CharacterId): IShape | undefined {
    const shape = characterSystem.getShape(charId);
    return shape !== undefined && isPlaced(shape.id) ? shape : undefined;
}

/** The location to switch to before the character can be focused, undefined if no switch is needed or possible */
function getFocusLocation(charId: CharacterId): number | undefined {
    if (!gameState.raw.isDm || getPlacedShape(charId) !== undefined) return undefined;
    const locationId = characterState.raw.characters.get(charId)?.locationId ?? null;
    if (locationId === null || locationId === locationSettingsState.raw.activeLocation) return undefined;
    return locationId;
}

function canFocus(charId: CharacterId): boolean {
    return getPlacedShape(charId) !== undefined || getFocusLocation(charId) !== undefined;
}

// The floors of a location are added asynchronously and in no fixed order,
// so neither the board being initialized nor the location being loaded guarantees the shape exists
function focusOnceLoaded(charId: CharacterId): void {
    const deadline = performance.now() + 10_000;
    const check = (): void => {
        if (gameState.raw.boardInitialized && getPlacedShape(charId) !== undefined) focus(charId);
        else if (performance.now() < deadline) requestAnimationFrame(check);
    };
    requestAnimationFrame(check);
}

/** Like focus, but switches to the character's location first when needed */
function goTo(charId: CharacterId): void {
    const location = getFocusLocation(charId);
    if (location === undefined) return focus(charId);
    sendLocationChange({ location, users: [playerSystem.getCurrentPlayer()!.name] });
    focusOnceLoaded(charId);
}

function focus(charId: CharacterId): void {
    const shape = getPlacedShape(charId);
    if (shape === undefined) return;

    if (shape.floorId !== undefined) floorSystem.selectFloor({ id: shape.floorId }, true);
    const layer = shape.layer;
    if (layer !== undefined && toRaw(floorState.currentLayer.value) !== layer) {
        if (layer.selectable && (gameState.raw.isDm || layer.playerEditable)) floorSystem.selectLayer(layer.name);
    }
    setCenterPosition(shape.center);
    if (toRaw(floorState.currentLayer.value) === layer) selectedSystem.set(shape.id);
}

async function remove(charId: CharacterId): Promise<void> {
    const name = characterState.raw.characters.get(charId)?.name ?? "??";
    const confirmed = await modals.confirm(
        t("game.ui.menu.Characters.remove_title"),
        t("game.ui.menu.Characters.remove_prompt", { name }),
    );
    if (confirmed ?? false) {
        sendRemoveCharacter(charId);
    }
}

const contextMenu = ref<{ charId: CharacterId; left: number; top: number }>();

function openContextMenu(event: MouseEvent, charId: CharacterId): void {
    contextMenu.value = { charId, left: event.clientX, top: event.clientY };
}

const contextSections = computed<Section[]>(() => {
    const charId = contextMenu.value?.charId;
    if (charId === undefined) return [];
    const shape = characterState.raw.characters.get(charId)?.shapeId;
    const sections: Section[] = [];
    if (canFocus(charId)) {
        sections.push({
            title: t("game.ui.menu.Characters.focus"),
            action: () => {
                goTo(charId);
                return true;
            },
        });
    }
    if (shape !== undefined) {
        const target = { id: charId, shape };
        sections.push(...uiState.reactive.characterContextMenuEntries.map((entry) => unref(entry)(target)));
    }
    sections.push([
        {
            title: t("game.ui.menu.Characters.remove"),
            action: async () => {
                contextMenu.value = undefined;
                await remove(charId);
                return true;
            },
        },
    ]);
    return sections;
});
</script>

<template>
    <button class="menu-accordion">{{ t("game.ui.menu.MenuBar.characters") }}</button>
    <div class="menu-accordion-panel">
        <div class="menu-accordion-subpanel">
            <div
                v-for="char of characters"
                :key="char.id"
                class="character"
                :class="{ draggable: gameState.isDmOrFake.value, elsewhere: getElsewhereLabel(char) !== undefined }"
                :draggable="gameState.isDmOrFake.value"
                @dragstart="dragStart($event, char.id)"
                @dragend="stopDragPreview"
                @click="focus(char.id)"
                @contextmenu.prevent="openContextMenu($event, char.id)"
            >
                <picture v-if="!thumbnailMisses.has(char.id)" class="portrait">
                    <source
                        :srcset="getImageSrcFromHash(char.assetHash, { thumbnailFormat: 'webp' })"
                        type="image/webp"
                    />
                    <source
                        :srcset="getImageSrcFromHash(char.assetHash, { thumbnailFormat: 'jpeg' })"
                        type="image/jpeg"
                    />
                    <img alt="" loading="lazy" @error="thumbnailMisses.add(char.id)" />
                </picture>
                <img v-else class="portrait" :src="getImageSrcFromHash(char.assetHash)" alt="" loading="lazy" />
                <div class="info">
                    <span class="name" :title="char.name">{{ char.name }}</span>
                    <span v-if="getElsewhereLabel(char) !== undefined" class="location">
                        {{ getElsewhereLabel(char) }}
                    </span>
                </div>
                <button
                    class="actions"
                    :title="t('game.ui.menu.Characters.actions')"
                    @click.stop="openContextMenu($event, char.id)"
                >
                    <font-awesome-icon icon="ellipsis-vertical" />
                </button>
            </div>
            <div v-if="!characters.length" class="empty">
                {{ t("game.ui.menu.MenuBar.no_characters") }}
            </div>
        </div>
    </div>
    <ContextMenu
        :visible="contextMenu !== undefined"
        :left="contextMenu?.left ?? 0"
        :top="contextMenu?.top ?? 0"
        :sections="contextSections"
        @cm:close="contextMenu = undefined"
    />
    <Teleport to="body">
        <img
            v-if="dragPreview !== undefined"
            class="drag-preview"
            :src="dragPreview.src"
            alt=""
            :style="{
                width: `${dragPreview.width}px`,
                height: `${dragPreview.height}px`,
                left: `${dragPreview.x - dragPreview.width / 2}px`,
                top: `${dragPreview.y - dragPreview.height / 2}px`,
            }"
        />
    </Teleport>
</template>

<style scoped lang="scss">
.menu-accordion-subpanel > .character {
    justify-content: flex-start;
    gap: 0.5rem;
    padding: 4px 0.5rem;
    cursor: pointer;

    &.draggable {
        cursor: grab;
    }

    .portrait,
    .portrait :deep(img) {
        flex: none;
        width: 2rem;
        height: 2rem;
        border-radius: 50%;
        object-fit: cover;
        background-color: rgba(0, 0, 0, 0.05);
    }

    .info {
        flex: 1;
        min-width: 0;
        display: flex;
        flex-direction: column;
        text-align: left;
    }

    .name,
    .location {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .location {
        font-size: 0.8em;
        font-style: italic;
        opacity: 0.7;
    }

    &.elsewhere {
        &:not(.draggable) {
            cursor: default;
        }

        .portrait {
            opacity: 0.5;
        }
    }

    .actions {
        flex: none;
        border: none;
        background: none;
        padding: 0.25rem 0.5rem;
        border-radius: 3px;
        cursor: pointer;
        opacity: 0;

        &:hover,
        &:focus-visible {
            background-color: rgba(0, 0, 0, 0.1);
        }
    }

    &:hover .actions,
    .actions:focus-visible {
        opacity: 1;
    }
}

.menu-accordion-subpanel > .empty {
    justify-content: flex-start;
    padding: 0.5rem;
}

.drag-preview {
    position: fixed;
    z-index: 10000;
    pointer-events: none;
    object-fit: fill;
    opacity: 0.8;
}
</style>
