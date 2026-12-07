<script setup lang="ts">
import type { SortableEvent } from "sortablejs";
import { computed, type DeepReadonly, onMounted, nextTick, ref, useTemplateRef, watch } from "vue";
import { type DraggableEvent, VueDraggable } from "vue-draggable-plus";
import { useI18n } from "vue-i18n";

import { getImageSrcFromHash } from "../../../assets/utils";
import Modal from "../../../core/components/modals/Modal.vue";
import ResizingTextArea from "../../../core/components/ResizingTextArea.vue";
import RollingCounter from "../../../core/components/RollingCounter.vue";
import type { GlobalId } from "../../../core/id";
import { map } from "../../../core/iter";
import { getTarget, getValue } from "../../../core/utils";
import { getShape } from "../../id";
import type { IShape } from "../../interfaces/shape";
import type { IAsset } from "../../interfaces/shapes/asset";
import { accessSystem } from "../../systems/access";
import { gameState } from "../../systems/game/state";
import { groupSystem } from "../../systems/groups";
import { initiativeSystem } from "../../systems/initiative";
import { sendRequestInitiatives } from "../../systems/initiative/emits";
import {
    type InitiativeData,
    type InitiativeEffect,
    InitiativeEffectMode,
    InitiativeEffectUpdateTiming,
    InitiativeSort,
    InitiativeTurnDirection,
} from "../../systems/initiative/models";
import { initiativeState } from "../../systems/initiative/state";
import { closeInitiativeDialog } from "../../systems/initiative/ui";
import { propertiesSystem } from "../../systems/properties";
import { propertiesState } from "../../systems/properties/state";
import { playerSettingsState } from "../../systems/settings/players/state";
import { uiSystem } from "../../systems/ui";
import { ClientSettingCategory } from "../settings/client/categories";

import CreateEffectDialog from "./CreateEffectDialog.vue";

const { t } = useI18n();

const emit = defineEmits(["close"]);

const close = (): void => {
    closeInitiativeDialog();
    emit("close");
};
defineExpose({ close });

interface ConfirmationDialog {
    message: string;
    resolve: (confirm: boolean) => void;
}

const confirmationDialog = ref<ConfirmationDialog | null>(null);
const listElement = useTemplateRef<HTMLElement>("list-element");
const addEffect = ref<GlobalId | null>(null);
const entryFocus = ref<{ index: number; mouseOver: boolean; focused: boolean }>({
    index: 0,
    mouseOver: false,
    focused: false,
});
// Text typed in the initiative input of the edit-locked actor, re-renders would otherwise reset the input
const initiativeDraft = ref<string>();

const hasVisibleActor = computed(() => initiativeSystem.getDataSet().some((actor) => canSee(actor)));

const owns = (actorId?: GlobalId): boolean => initiativeSystem.owns(actorId);
const toggleOption = (actor: InitiativeData, index: number, option: "isVisible" | "isGroup"): void => {
    if (option === "isGroup") {
        toggleGroupHighlight(actor, !actor.isGroup);
    }
    initiativeSystem.toggleOption(index, option);
};

onMounted(() => {
    closeInitiativeDialog();
    setTimeout(() => {
        scrollToInitiative();
    }, 300);
});

watch(
    () => initiativeState.reactive.turnCounter,
    async () => {
        await nextTick();
        scrollToInitiative();
        if (!alwaysShowEffects.value) {
            // This *should* be able to be 200 to match the animation time of the effect expanding,
            // but for some reason any value less than this just doesn't work in chromium or firefox
            setTimeout(() => {
                scrollToInitiative();
            }, 325);
        }
    },
);

watch(
    () =>
        new Set(
            initiativeSystem
                .getDataSet()
                .map((actor) => actor.localId)
                .filter((id) => id !== undefined),
        ),
    (newIds, oldIds) => {
        for (const id of oldIds ?? []) {
            if (!newIds.has(id)) propertiesSystem.dropState(id, "initiative-ui");
        }
        for (const id of newIds) {
            if (!oldIds?.has(id)) propertiesSystem.loadState(id, "initiative-ui");
        }
    },
    { immediate: true },
);

const alwaysShowEffects = computed(
    () => playerSettingsState.reactive.initiativeEffectVisibility.value === InitiativeEffectMode.Always,
);

async function loadConfirmationDialog(message: string): Promise<boolean> {
    const { promise, resolve } = Promise.withResolvers<boolean>();
    confirmationDialog.value = { message, resolve };
    return promise;
}

function confirmation(confirm: boolean): void {
    if (confirmationDialog.value === null) return;
    confirmationDialog.value.resolve(confirm);
    confirmationDialog.value = null;
}

async function clearInitiativeEntries(): Promise<void> {
    const result = await loadConfirmationDialog(t("game.ui.initiative.clear_entries_msg"));
    if (result) {
        initiativeSystem.clearEntries(true);
    }
}

async function clearInitiativeValues(): Promise<void> {
    const result = await loadConfirmationDialog(t("game.ui.initiative.clear_initiatives_msg"));
    if (result) {
        initiativeSystem.clearValues(true);
    }
}

function scrollToInitiative(): void {
    if (listElement.value === null || listElement.value.children.length <= 0) return;

    const entryElement = listElement.value.children[0]!.querySelector(".initiative-selected");
    if (!entryElement) return;

    entryElement.parentElement!.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

function getListEntry(id: GlobalId): Element | undefined {
    if (listElement.value === null || listElement.value.children.length <= 0) return undefined;

    const entries = initiativeSystem.getDataSet();
    const index = entries.findIndex((actor) => actor.globalId === id);
    return listElement.value.children[0]!.children[index];
}

function scrollToEntry(entry: Element): void {
    entry.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

const nextRound = (): void => initiativeSystem.nextRound();
const previousRound = (): void => initiativeSystem.previousRound();
const nextTurn = (): void => initiativeSystem.nextTurn();
const previousTurn = (): void => initiativeSystem.previousTurn();

function getName(actor: InitiativeData): string {
    if (actor.localId === undefined) return "?";
    const props = propertiesState.reactive.data.get(actor.localId);
    if (props !== undefined) {
        if (props.nameVisible) return props.name;
        if (accessSystem.hasAccessToReactive(actor.localId, "edit")) return props.name;
    }
    return "?";
}

function getGroupIndex(actor: InitiativeData): string {
    if (actor.localId === undefined) return "";
    return groupSystem.getBadgeCharacters(actor.localId);
}

async function removeInitiative(actor: InitiativeData): Promise<void> {
    if (actor.isGroup) {
        const result = await loadConfirmationDialog(t("game.ui.initiative.remove_group_msg"));
        if (!result) return;
    }
    if (addEffect.value === actor.globalId) addEffect.value = null;
    initiativeSystem.removeInitiative(actor.globalId, true);
}

function setEffectName(shape: GlobalId, index: number, name: string): void {
    if (initiativeSystem.owns(shape)) initiativeSystem.setEffectName(shape, index, name, true);
}

function setEffectTurns(shape: GlobalId, index: number, turns: string): void {
    if (initiativeSystem.owns(shape)) initiativeSystem.setEffectTurns(shape, index, turns, true);
}

async function openEffectDialog(shape: GlobalId): Promise<void> {
    if (addEffect.value === shape) {
        addEffect.value = null;
        return;
    }
    addEffect.value = shape;
    const entry = getListEntry(shape);
    if (entry) {
        setTimeout(() => {
            scrollToEntry(entry);
        }, 300);
        await nextTick(() => {
            const inputElement = entry.querySelector<HTMLElement>(".add-effect-name");
            if (inputElement) inputElement.focus();
        });
    }
}

function closeEffectDialog(): void {
    addEffect.value = null;
}

function createEffect(shape: GlobalId, effect: InitiativeEffect): void {
    if (initiativeSystem.owns(shape)) initiativeSystem.createEffect(shape, effect, true);
    closeEffectDialog();
}

function removeEffect(shape: GlobalId, index: number): void {
    if (initiativeSystem.owns(shape)) initiativeSystem.removeEffect(shape, index, true);
}

function invertEffectTiming(timing: InitiativeEffectUpdateTiming): InitiativeEffectUpdateTiming {
    if (timing === InitiativeEffectUpdateTiming.TurnStart) return InitiativeEffectUpdateTiming.TurnEnd;
    return InitiativeEffectUpdateTiming.TurnStart;
}

function changeEffectTiming(shape: GlobalId, index: number, timing: InitiativeEffectUpdateTiming): void {
    if (initiativeSystem.owns(shape)) initiativeSystem.setEffectUpdateTiming(shape, index, timing, true);
}

function toggleGroupHighlight(actor: InitiativeData, show: boolean): void {
    // switch between highlighting all group members or just the entry's shape
    if (actor.localId === undefined) return;
    const shape = getShape(actor.localId);
    if (shape === undefined) return;
    if (shape.showHighlight) {
        const groupId = groupSystem.getGroupId(actor.localId);
        let shapeArray: Iterable<IShape> = [];
        if (groupId !== undefined) {
            shapeArray = map(groupSystem.getGroupMembers(groupId), (m) => getShape(m)!);
        }
        for (const sh of shapeArray) {
            if (sh.id === actor.localId) continue;
            sh.showHighlight = show;
            sh.layer?.invalidate(true);
        }
    }
}

function toggleHighlight(actor: InitiativeData, show: boolean): void {
    if (actor.localId === undefined) return;
    let shapeArray: Iterable<IShape>;
    const groupId = groupSystem.getGroupId(actor.localId);
    if (groupId === undefined || !actor.isGroup) {
        const shape = getShape(actor.localId);
        if (shape === undefined) return;
        shapeArray = [shape];
    } else {
        shapeArray = map(groupSystem.getGroupMembers(groupId), (m) => getShape(m)!);
    }
    for (const sh of shapeArray) {
        sh.showHighlight = show;
        sh.layer?.invalidate(true);
    }
}

function isGroupMember(actor: InitiativeData): boolean {
    if (actor.isGroup) return false;
    if (actor.localId === undefined) return false;
    const groupId = groupSystem.getGroupId(actor.localId);
    if (groupId === undefined) return false;
    return true;
}

function shouldShowBadge(actor: InitiativeData): boolean {
    if (!isGroupMember(actor)) return false;
    if (actor.localId === undefined) return false;
    const shape = getShape(actor.localId);
    if (shape === undefined) return false;
    const props = propertiesState.reactive.data.get(actor.localId);
    if (props === undefined) return false;
    return props.showBadge;
}

function hasImage(actor: InitiativeData): boolean {
    if (actor.localId === undefined) return false;
    return getShape(actor.localId)?.type === "assetrect";
}

function getImage(actor: InitiativeData): string {
    if (actor.localId === undefined) return "";
    return getImageSrcFromHash((getShape(actor.localId) as IAsset).assetHash.value);
}

function canSee(actor: DeepReadonly<InitiativeData>): boolean {
    if (gameState.reactive.isDm || actor.isVisible) return true;
    if (actor.localId === undefined) return false;
    return accessSystem.hasAccessToReactive(actor.localId, "edit");
}

function reset(): void {
    initiativeSystem.setTurnCounter(0, InitiativeTurnDirection.Null, {
        sync: true,
        updateEffects: false,
    });
    initiativeSystem.setRoundCounter(1, InitiativeTurnDirection.Null, {
        sync: true,
        updateEffects: false,
    });
    sendRequestInitiatives();
    scrollToInitiative();
}

function lock(globalId: GlobalId): void {
    initiativeDraft.value = undefined;
    if (initiativeSystem.owns(globalId)) initiativeSystem.lock(globalId);
}

function unlock(): void {
    initiativeDraft.value = undefined;
    if (initiativeState.reactive.editLock !== undefined) initiativeSystem.unlock();
}

function getInitiativeValue(actor: InitiativeData): string | number | undefined {
    if (initiativeDraft.value !== undefined && initiativeState.reactive.editLock === actor.globalId) {
        return initiativeDraft.value;
    }
    return actor.initiative;
}

function setInitiative(shape: GlobalId, value: string): void {
    initiativeDraft.value = undefined;
    const numValue = Number.parseInt(value);
    if (isNaN(numValue)) return;

    if (initiativeSystem.owns(shape)) initiativeSystem.setInitiative(shape, numValue, true);
}

function changeOrder(event: SortableEvent): void {
    const realEvent = event as DraggableEvent<InitiativeData>;
    if (gameState.raw.isDm && realEvent.newIndex !== realEvent.oldIndex)
        initiativeSystem.changeOrder(realEvent.data.globalId, realEvent.oldIndex!, realEvent.newIndex!);
}

function changeSort(): void {
    if (gameState.raw.isDm) {
        const sort = (initiativeState.reactive.sort + 1) % (Object.keys(InitiativeSort).length / 2);
        initiativeSystem.changeSort(sort, true);
    }
}

function translateSort(sort: InitiativeSort): string {
    switch (sort) {
        case InitiativeSort.Down:
            return "sort-amount-down";
        case InitiativeSort.Up:
            return "sort-amount-down-alt";
        default:
            return "hand-paper";
    }
}

function openSettings(): void {
    uiSystem.setClientTab(ClientSettingCategory.Initiative);
    uiSystem.showClientSettings(true);
}

function setEntryFocus(index: number, enable: boolean, mouse: boolean): void {
    if (!entryFocus.value.mouseOver && !entryFocus.value.focused) {
        entryFocus.value.index = index;
    }
    if (entryFocus.value.index === index) {
        if (mouse) entryFocus.value.mouseOver = enable;
        else entryFocus.value.focused = enable;
    }
}

// shitty helper because draggable loses all type information :arghfist:
function n(e: any): number {
    return e as number;
}
</script>

<template>
    <Modal
        :visible="initiativeState.reactive.showInitiative"
        :mask="false"
        extra-class="initiative-modal"
        @close="close"
    >
        <template #header="m">
            <div class="modal-header" draggable="true" @dragstart="m.dragStart" @dragend="m.dragEnd">
                <div>{{ t("common.initiative") }}</div>
                <div class="header-close" :title="t('common.close')" @click.stop="close">
                    <font-awesome-icon :icon="['far', 'window-close']" />
                </div>
            </div>
        </template>
        <div class="modal-body">
            <div id="initiative-border-container">
                <div id="initiative-container" ref="list-element">
                    <Transition name="fade" mode="out-in">
                        <VueDraggable
                            v-if="hasVisibleActor"
                            id="initiative-list"
                            :model-value="initiativeSystem.getDataSet()"
                            handle=".drag-handle"
                            ghost-class="moving-entry"
                            :animation="200"
                            @end="changeOrder"
                        >
                            <TransitionGroup name="initiative-slide">
                                <template v-for="(actor, index) of initiativeSystem.getDataSet()" :key="actor.globalId">
                                    <div
                                        v-if="canSee(actor)"
                                        class="initiative-entry"
                                        :class="{ 'owned-actor': owns(actor.globalId) && !gameState.reactive.isDm }"
                                        @mouseenter="setEntryFocus(index, true, true)"
                                        @mouseleave="setEntryFocus(index, false, true)"
                                    >
                                        <div
                                            class="initiative-actor"
                                            :class="{
                                                'initiative-selected': initiativeState.reactive.turnCounter === index,
                                                blurred:
                                                    initiativeState.reactive.editLock !== undefined &&
                                                    initiativeState.reactive.editLock !== actor.globalId,
                                            }"
                                            @mouseenter="toggleHighlight(actor, true)"
                                            @mouseleave="toggleHighlight(actor, false)"
                                        >
                                            <div
                                                v-if="owns(actor.globalId)"
                                                class="remove"
                                                :class="{ notAllowed: !owns(actor.globalId) }"
                                                @click="removeInitiative(actor)"
                                            >
                                                &#215;
                                            </div>
                                            <div v-if="gameState.reactive.isDm" class="drag-handle">
                                                <font-awesome-icon icon="grip-vertical" style="cursor: grab" />
                                            </div>
                                            <div v-else style="margin-right: 0.5rem"></div>
                                            <div v-if="hasImage(actor)" class="initiative-portrait">
                                                <div class="initiative-portrait-border"></div>
                                                <img
                                                    :src="getImage(actor)"
                                                    :title="getName(actor)"
                                                    class="initiative-portrait-content"
                                                    alt=""
                                                />
                                                <div v-if="shouldShowBadge(actor)" class="group-badge">
                                                    <div>{{ getGroupIndex(actor) }}</div>
                                                </div>
                                            </div>
                                            <div v-else :title="getName(actor)" class="initiative-portrait">
                                                <div class="initiative-portrait-border"></div>
                                                <div class="initiative-portrait-content empty-portrait">
                                                    <font-awesome-icon
                                                        icon="user"
                                                        style="cursor: auto"
                                                        class="large-icon"
                                                    />
                                                    <div v-if="shouldShowBadge(actor)" class="group-badge">
                                                        <div>{{ getGroupIndex(actor) }}</div>
                                                    </div>
                                                </div>
                                            </div>
                                            <div class="actor-info-cluster">
                                                <span class="actor-name" :title="getName(actor)">
                                                    {{ getName(actor) }}
                                                </span>
                                                <div class="actor-buttons">
                                                    <div
                                                        class="actor-icon-button"
                                                        :class="{ disabled: !owns(actor.globalId) }"
                                                        :title="t('common.toggle_public_private')"
                                                        @click="toggleOption(actor, index, 'isVisible')"
                                                    >
                                                        <font-awesome-icon
                                                            icon="eye"
                                                            :style="{
                                                                cursor: !owns(actor.globalId) ? 'default' : 'pointer',
                                                                opacity: actor.isVisible ? '1.0' : '0.3',
                                                            }"
                                                        />
                                                    </div>
                                                    <div
                                                        class="actor-icon-button"
                                                        :class="{ disabled: !owns(actor.globalId) }"
                                                        :title="t('game.ui.initiative.toggle_group')"
                                                        @click="toggleOption(actor, index, 'isGroup')"
                                                    >
                                                        <font-awesome-icon
                                                            icon="users"
                                                            :style="{
                                                                cursor: !owns(actor.globalId) ? 'default' : 'pointer',
                                                                opacity: actor.isGroup ? '1.0' : '0.3',
                                                            }"
                                                        />
                                                    </div>
                                                    <div
                                                        class="actor-icon-button no-select"
                                                        :class="{ disabled: !owns(actor.globalId) }"
                                                        :title="t('game.ui.initiative.add_effect')"
                                                        @click="openEffectDialog(actor.globalId)"
                                                    >
                                                        <font-awesome-icon
                                                            icon="wand-magic-sparkles"
                                                            style="opacity: 0.6"
                                                            :style="{
                                                                cursor: !owns(actor.globalId) ? 'default' : 'pointer',
                                                            }"
                                                        />
                                                    </div>
                                                    <Transition name="fade">
                                                        <RollingCounter
                                                            v-if="actor.effects.length > 0"
                                                            :value="actor.effects.length"
                                                            :fixed-width="1"
                                                        />
                                                    </Transition>
                                                </div>
                                            </div>
                                            <input
                                                class="initiative-value"
                                                type="text"
                                                :placeholder="t('common.value')"
                                                :value="getInitiativeValue(actor)"
                                                :disabled="!owns(actor.globalId)"
                                                :class="{ disabled: !owns(actor.globalId) }"
                                                @focus="lock(actor.globalId)"
                                                @blur="unlock"
                                                @input="initiativeDraft = getValue($event)"
                                                @change="setInitiative(actor.globalId, getValue($event))"
                                                @keyup.enter="getTarget($event).blur()"
                                                @keydown.enter.prevent
                                            />
                                        </div>
                                        <Transition name="effects-expand">
                                            <CreateEffectDialog
                                                v-if="addEffect === actor.globalId"
                                                @submit="(e) => createEffect(actor.globalId, e)"
                                                @cancel="closeEffectDialog()"
                                            />
                                        </Transition>
                                        <Transition name="effects-expand">
                                            <div
                                                v-if="
                                                    actor.effects.length > 0 &&
                                                    (alwaysShowEffects ||
                                                        initiativeState.reactive.turnCounter === index ||
                                                        (entryFocus.index === index &&
                                                            (entryFocus.mouseOver || entryFocus.focused)))
                                                "
                                                class="initiative-effect"
                                                :class="{
                                                    'initiative-selected':
                                                        initiativeState.reactive.turnCounter === index,
                                                }"
                                            >
                                                <!-- Hacky workaround for stuttering animations -->
                                                <div style="padding-top: 4px"></div>
                                                <TransitionGroup name="effect-expand">
                                                    <div
                                                        v-for="(effect, e) of actor.effects"
                                                        :key="`${actor.globalId}-${e}`"
                                                        class="initiative-effect-info"
                                                    >
                                                        <div
                                                            class="effect-icon-button"
                                                            :class="{ disabled: !owns(actor.globalId) }"
                                                            :title="
                                                                t(
                                                                    'game.ui.initiative.' +
                                                                        (effect.updateTiming ===
                                                                        InitiativeEffectUpdateTiming.TurnStart
                                                                            ? 'start'
                                                                            : 'end') +
                                                                        '_turn_toggle_hint',
                                                                )
                                                            "
                                                            @click="
                                                                changeEffectTiming(
                                                                    actor.globalId,
                                                                    n(e),
                                                                    invertEffectTiming(effect.updateTiming),
                                                                )
                                                            "
                                                        >
                                                            <font-awesome-icon
                                                                icon="step-forward"
                                                                :style="{
                                                                    transform:
                                                                        effect.updateTiming ===
                                                                        InitiativeEffectUpdateTiming.TurnStart
                                                                            ? 'scale(-1, 1)'
                                                                            : 'scale(1, 1)',
                                                                    cursor: !owns(actor.globalId)
                                                                        ? 'default'
                                                                        : 'pointer',
                                                                }"
                                                                style="opacity: 0.6"
                                                            />
                                                        </div>
                                                        <ResizingTextArea
                                                            v-model="effect.name"
                                                            :disabled="!owns(actor.globalId)"
                                                            :visible="initiativeState.reactive.showInitiative"
                                                            @change="setEffectName(actor.globalId, n(e), $event)"
                                                            @focus="setEntryFocus(index, true, false)"
                                                            @blur="setEntryFocus(index, false, false)"
                                                        />
                                                        <input
                                                            v-if="effect.turns !== null"
                                                            v-model="effect.turns"
                                                            type="text"
                                                            class="effect-turn-counter"
                                                            :class="{ disabled: !owns(actor.globalId) }"
                                                            :disabled="!owns(actor.globalId)"
                                                            @change="
                                                                setEffectTurns(actor.globalId, n(e), getValue($event))
                                                            "
                                                            @keyup.enter="getTarget($event).blur()"
                                                            @keydown.enter.prevent
                                                            @focus="setEntryFocus(index, true, false)"
                                                            @blur="setEntryFocus(index, false, false)"
                                                        />
                                                        <div v-else class="effect-turn-counter infinite-placeholder">
                                                            &infin;
                                                        </div>
                                                        <div
                                                            v-if="owns(actor.globalId)"
                                                            class="effect-icon-button"
                                                            :title="t('game.ui.initiative.delete_effect')"
                                                            @click="removeEffect(actor.globalId, n(e))"
                                                        >
                                                            <font-awesome-icon icon="trash-alt" />
                                                        </div>
                                                        <div v-else style="margin-right: 8px"></div>
                                                    </div>
                                                </TransitionGroup>
                                                <!-- Hacky workaround for stuttering animations pt2 -->
                                                <div style="padding-top: 4px"></div>
                                            </div>
                                        </Transition>
                                    </div>
                                </template>
                            </TransitionGroup>
                        </VueDraggable>
                        <div v-else id="empty-placeholder">
                            {{ t("game.ui.initiative.empty_initiative") }}
                        </div>
                    </Transition>
                </div>
            </div>
            <div v-if="gameState.reactive.isDm" id="initiative-bar-dm">
                <div id="round-bar-dm">
                    <div
                        class="initiative-bar-button"
                        :title="t('game.ui.initiative.previous_round')"
                        @click="previousRound"
                    >
                        <font-awesome-icon icon="angle-double-left" />
                    </div>
                    <div class="initiative-bar-button" :title="t('game.ui.initiative.previous')" @click="previousTurn">
                        <font-awesome-icon icon="chevron-left" />
                    </div>
                    <div class="initiative-round-display">
                        <div>{{ t("game.ui.initiative.round_N") }}</div>
                        <RollingCounter :value="initiativeState.reactive.roundCounter" :fixed-width="2" />
                    </div>
                    <div class="initiative-bar-button" :title="t('game.ui.initiative.next')" @click="nextTurn">
                        <font-awesome-icon icon="chevron-right" />
                    </div>
                    <div class="initiative-bar-button" :title="t('game.ui.initiative.next_round')" @click="nextRound">
                        <font-awesome-icon icon="angle-double-right" />
                    </div>
                </div>
                <div id="meta-bar-dm">
                    <div
                        class="initiative-bar-button"
                        :title="t('game.ui.initiative.clear_entries')"
                        @click="clearInitiativeEntries"
                    >
                        <font-awesome-icon icon="trash-alt" />
                    </div>
                    <div class="initiative-bar-button" :title="t('game.ui.initiative.reset_round')" @click="reset">
                        <font-awesome-icon icon="rotate-left" />
                    </div>
                    <div
                        class="initiative-bar-button"
                        :title="t('game.ui.initiative.clear')"
                        @click="clearInitiativeValues"
                    >
                        <font-awesome-icon icon="sync-alt" />
                    </div>
                    <div class="initiative-bar-button" :title="t('game.ui.initiative.change_sort')" @click="changeSort">
                        <font-awesome-icon
                            :key="initiativeState.reactive.sort"
                            :icon="translateSort(initiativeState.reactive.sort)"
                        />
                    </div>
                </div>
            </div>
            <div v-else id="initiative-bar-player">
                <div class="initiative-round-display">
                    <div>{{ t("game.ui.initiative.round_N") }}</div>
                    <RollingCounter :value="initiativeState.reactive.roundCounter" :fixed-width="2" />
                </div>
                <button v-if="owns()" id="initiative-end-turn" @click="nextTurn">
                    {{ t("game.ui.initiative.end_turn") }}
                    <font-awesome-icon icon="chevron-right" />
                </button>
            </div>
            <div id="initiative-settings" :title="t('game.ui.initiative.settings')" @click="openSettings">
                <font-awesome-icon icon="cog" />
            </div>
            <Transition name="zoom">
                <div v-if="confirmationDialog" class="initiative-confirm-dialog">
                    <span>{{ confirmationDialog.message }}</span>
                    <div>
                        <button @click="confirmation(true)">Yes</button>
                        <button @click="confirmation(false)">No</button>
                    </div>
                </div>
            </Transition>
        </div>
    </Modal>
</template>

<style lang="scss">
.initiative-modal {
    position: relative;
    width: fit-content;
    height: auto;
    overflow: hidden;
}
</style>

<style scoped lang="scss">
.modal-header {
    background-color: #ff7052;
    padding: 10px;
    font-size: 20px;
    font-weight: bold;
    cursor: move;
    min-width: 150px;
}

.header-close {
    position: absolute;
    top: 5px;
    right: 5px;
}

.modal-body {
    overflow: hidden;
    padding: 10px;
}

#initiative-border-container {
    position: relative;
    border-radius: 0.35rem;
    overflow: hidden;
    &:before {
        pointer-events: none;
        content: "";
        border-radius: inherit;
        position: absolute;
        left: 0;
        right: 0;
        top: 0;
        bottom: 0;
        box-shadow:
            inset 0 6px 10px -10px black,
            inset 0 -5px 13px -13px black,
            inset 4px 0 13px -13px black,
            inset -4px 0 13px -13px black;
    }
}

#initiative-container {
    overflow-y: scroll;
    overflow-x: hidden;
    min-width: 300px;
    min-height: 100px;
    height: 200px;
    resize: vertical;
    scrollbar-width: thin;
    padding: 5px 0;
}

#empty-placeholder {
    display: flex;
    align-items: center;
    justify-content: center;
    height: 100%;
    font-style: italic;
    user-select: none;
    min-width: 275px;
    margin: 0 10px;
}

#initiative-list {
    position: relative;
    padding: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    min-width: 275px;
    margin: 2px 0;
    scrollbar-color: #82c8a0 white;

    > div:nth-child(odd) {
        background-color: #e1eae5;
        scrollbar-color: #82c8a0 #e1eae5;
    }
}

.initiative-entry {
    border-radius: 5px;
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    margin: 2px 10px;
    outline: solid 2px rgba(130, 200, 160, 0.4);
    transition: box-shadow 0.2s ease;
    margin-bottom: 4px;

    &.owned-actor {
        box-shadow:
            15px 0px 8px -10px #82c8a0,
            -15px 0px 8px -10px #82c8a0;
    }
}

.initiative-actor {
    z-index: 1;
    display: flex;
    flex-direction: row;
    justify-content: flex-start;
    align-items: center;
    padding: 2px 5px;
    padding-left: 0px;
    border-radius: 5px;
    position: relative;
    box-shadow: 0px 12px 5px -14px rgba(0, 0, 0, 0.75);
    margin: 0;

    min-width: 275px;
    max-width: 275px;

    transition:
        background-color 0.15s linear,
        box-shadow 0.15s ease,
        border 0.15s ease,
        scale 0.15s ease;

    .remove {
        display: none;

        position: absolute;
        user-select: none;
        color: red;
        font-size: 25px;
        font-weight: bold;
        cursor: pointer;
        top: -15px;
        right: -8px;
    }

    &:hover {
        outline: solid 2px #82c8a0;

        > .remove {
            display: block;
        }
    }

    svg {
        width: 20px;
        margin: 0 1px;
    }

    .initiative-portrait {
        height: 50px;
        width: 50px;
        position: relative;
        .initiative-portrait-border {
            position: absolute;
            border: solid 2px rgb(0, 0, 0, 0.35);
            width: 50px;
            height: 50px;
            top: 0;
            left: 0;
            z-index: -1;
            border-radius: 0.3rem;
        }
        .group-badge {
            position: absolute;
            border-radius: 1em;
            min-width: 20px;
            max-width: 50px;
            height: 20px;
            right: 0;
            bottom: 0;
            font-size: 14pt;
            align-items: center;
            justify-content: center;
            display: flex;
            background: black;
            color: white;
            font-weight: bold;
            padding: 0;
            overflow: hidden;
            > div {
                font-family: Arial, sans-serif;
                padding: 0 5px;
            }
        }
    }
    .initiative-portrait-content {
        min-height: 50px;
        max-height: 50px;
        min-width: 50px;
        max-width: 50px;
        user-select: none;
        border-radius: 0.3rem;
    }
    .empty-portrait {
        display: flex;
        align-items: center;
        justify-content: center;
        font-size: 50px;
        > .large-icon {
            width: 40px;
            height: 40px;
            opacity: 50%;
        }
    }

    .initiative-value {
        font-weight: 800;
        max-width: 2.75rem;
        height: 22px;
        padding: 2px;
        text-align: end;
        background-color: transparent;
        outline: none;
        border: solid 1px transparent;
        border-radius: 5px;
        transition: border-color 0.2s ease;
        flex: 0.25 1 0;
        font-family: Arial, sans-serif;
        font-size: 14pt;

        &:placeholder-shown {
            font-size: 11pt;
        }

        &:not(.disabled) {
            cursor: pointer;
        }
        &.disabled {
            border-color: transparent;
        }
        &:focus {
            border: solid 1px gray;
            box-shadow: 0px 0px 5px 2px lightblue;
        }
    }
    .drag-handle {
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        min-width: 20px;
        align-self: stretch;
        cursor: grab;
        padding: 0 2px;
    }
    &.initiative-selected {
        background-color: #82c8a0;
        box-shadow: 0px 8px 10px -10px rgba(0, 0, 0, 0.75);
        scale: 103%;
    }
}

.actor-info-cluster {
    display: flex;
    flex-direction: column;
    justify-content: start;
    align-items: start;
    padding: 0 2px;
    flex: 1 0 0;
    max-width: 60%;
    overflow: hidden;
    user-select: none;

    mask-image: linear-gradient(to right, #000000ff 85%, transparent 95%);

    > .actor-name {
        margin: 2px 0;
        margin-left: 2px;
        text-wrap: nowrap;
    }

    > .actor-buttons {
        display: flex;
        flex-direction: row;
        justify-content: left;
        align-items: center;
        height: 1.25em;
        width: 100%;
    }

    :deep(.rolling-counter) {
        font-size: 14pt;
        opacity: 65%;
        margin: 0 3px;
    }
}
@-moz-document url-prefix() {
    .actor-info-cluster {
        :deep(.rolling-counter) {
            padding-bottom: 0.2em;
        }
    }
}

.effect-icon-button,
.actor-icon-button {
    display: flex;
    align-items: center;
    justify-content: center;
    user-select: none;
    border-radius: 0.25rem;
    transition: all 0.1s ease;
    svg {
        transition: all 0.1s ease;
    }
    &:hover:not(.disabled) {
        transform: scale(105%);
        cursor: pointer;
        background-color: rgba(104, 125, 113, 0.5);
    }
    &:hover.disabled {
        cursor: auto;
    }
    &:active:not(.disabled) {
        transform: scale(100%);
    }
    &.disabled {
        opacity: 50%;
    }
}

.effect-icon-button {
    padding: 2px 0;
    font-size: 11pt;
}

.blurred {
    filter: blur(5px);
}

.initiative-effect {
    position: relative;
    display: flex;
    flex-direction: column;
    width: 15em;
    margin-right: 5px;
    border-bottom-left-radius: 5px;
    border-bottom-right-radius: 5px;
    border-top: none;
    max-height: 6.5rem;
    overflow-y: scroll;
    scrollbar-width: thin;
    align-items: stretch;
    box-shadow:
        2px 0 0 0 rgba(130, 200, 160, 0.6),
        0 2px 0 0 rgba(130, 200, 160, 0.6),
        -2px 0 0 0 rgba(130, 200, 160, 0.6);

    transition:
        all 0.3s ease,
        box-shadow 0.1s linear,
        opacity 0.2s ease,
        max-height 0.2s ease;

    &.initiative-selected {
        background-color: #82c8a0;
        box-shadow: -2px 5px 6px -6px rgba(0, 0, 0, 0.75);
        scrollbar-color: #e1eae5 #82c8a0;
    }
    > .initiative-effect-info:not(:nth-last-child(1 of .initiative-effect-info)) {
        z-index: 1;
        &::before {
            opacity: 1;
        }
    }
}

.initiative-effect-info {
    display: flex;
    flex-direction: row;
    justify-content: space-between;
    align-items: center;
    position: relative;
    z-index: 1;
    &::before {
        position: absolute;
        content: "";
        border-bottom: solid 1px rgb(0, 0, 0, 0.25);
        top: 0;
        right: 0;
        bottom: 0;
        left: 0;
        mask-image: linear-gradient(to right, transparent 0%, #000000ff 15%, #000000ff 95%, transparent 100%);
        z-index: -1;
        opacity: 0;
        transition: all 0.3s ease;
    }

    > * {
        margin: 0 3px;
        &:first-child {
            margin-left: 2px;
        }
        &:last-child {
            margin-right: 2px;
        }
    }
    > input {
        border: none;
        background-color: inherit;
        text-align: right;
        margin: 0 3px;

        font-size: 11pt;
    }
    .effect-turn-counter {
        min-width: 25px;
        max-width: 25px;
        padding: 0 2px;
    }
    .infinite-placeholder {
        text-align: right;
        user-select: none;
        font-size: 12pt;
    }
}

#initiative-bar-dm {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    margin-top: 10px;

    #round-bar-dm {
        display: flex;
        align-items: center;
        justify-content: center;
    }
    #meta-bar-dm {
        display: flex;
        align-items: center;
        justify-content: center;
        font-size: 85%;
        div {
            margin: 0 2px;
        }
    }
}

#initiative-bar-player {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;

    .initiative-round-display {
        margin-bottom: 0;
    }

    #initiative-end-turn {
        display: flex;
        align-items: center;
        gap: 0.5rem;
        margin: 8px 0 10px;
        padding: 6px 16px;
        border: none;
        border-radius: 5px;
        background-color: #82c8a0;
        color: white;
        font-weight: bold;
        cursor: pointer;
        transition:
            transform 0.1s linear,
            background-color 0.1s linear;

        &:hover {
            background-color: #5fae82;
            transform: scale(105%);
        }
        &:active {
            transform: scale(100%);
        }
    }
}

.initiative-round-display {
    text-align: center;
    margin: 10px;
    position: relative;
    user-select: none;
    font-weight: bold;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 115%;
    height: fit-content;

    > * {
        margin: 0 2px;
    }
}

#initiative-settings {
    position: absolute;
    bottom: 10px;
    right: 10px;
    font-size: 90%;

    svg {
        transition:
            rotate 0.8s ease-in-out,
            scale 0.2s ease,
            filter 0.2s linear;
    }

    &:hover svg {
        rotate: 180deg;
        scale: 105%;
        transform-origin: center center;
        filter: drop-shadow(0px 0px 3px #82c8a0);
    }
    &:active svg {
        scale: 95%;
    }
}

.initiative-bar-button {
    display: flex;
    align-items: center;
    justify-content: center;
    border: solid 2px #82c8a0;
    border-radius: 5px;
    padding: 5px;

    transition:
        transform 0.1s linear,
        background-color 0.05s linear,
        color 0.05s linear,
        opacity 0.3s linear,
        border-color 0.1s linear;

    &:hover:not(.disabled) {
        transform: scale(110%);
        color: white;
        background-color: #82c8a0;
        cursor: pointer;
    }
    &:hover.disabled {
        cursor: auto;
    }
    &:active:not(.disabled) {
        transform: scale(100%);
    }
    &.disabled {
        border-color: #aaa;
        opacity: 50%;
    }
}

.initiative-confirm-dialog {
    z-index: 2;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    position: absolute;
    top: 0;
    left: 0;
    width: 100%;
    height: 100%;
    background-color: #00000088;
    user-select: none;

    > span {
        padding: 5px;
        color: white;
        font-weight: bold;
        font-size: 1.1rem;
        text-align: center;
        background-color: #00000088;
    }
    > div {
        display: flex;
        > button {
            border-radius: 5px;
            border: solid 2px #82c8a0;
            margin: 5px;
            font-size: 1.1rem;
            transition: all 0.1s ease;
            &:hover {
                background-color: #82c8a0;
                color: white;
                transform: scale(102%);
                cursor: pointer;
            }
            &:active {
                transform: scale(98%);
            }
        }
    }
}

.moving-entry {
    opacity: 0;
}

// Transitions

.zoom-enter-from,
.zoom-leave-to {
    transform: scale(125%);
    opacity: 0;
}

.zoom-leave-active,
.zoom-enter-active {
    transition: all 0.15s ease;
}

.effects-expand-enter-from,
.effects-expand-leave-to {
    opacity: 0;
    max-height: 0;
    margin-top: 0;
    margin-bottom: 0;
    padding-top: 0;
    padding-bottom: 0;
    border-bottom-width: 0;
    border-top-width: 0;
}

.effect-expand-enter-active {
    transition:
        all 0.3s ease,
        opacity 0.3s ease 0.05s;
    max-height: 1.5rem;
}
.effect-expand-leave-active {
    transition:
        all 0.3s ease,
        opacity 0.2s ease;
    max-height: 1.5rem;
}
.effect-expand-enter-from,
.effect-expand-leave-to {
    opacity: 0;
    max-height: 0;
}

.initiative-slide-enter-from,
.initiative-slide-leave-to {
    opacity: 0;
    transform: translateX(100%);
}
.initiative-slide-leave-active {
    transition:
        all 0.3s ease,
        opacity 0.2s ease;
}
.initiative-slide-enter-active {
    transition:
        all 0.3s ease,
        opacity 0.25s ease 0.05s;
}

.fade-enter-from,
.fade-leave-to {
    opacity: 0;
}
.fade-enter-active,
.fade-leave-active {
    transition: all 0.15s ease;
}
</style>
