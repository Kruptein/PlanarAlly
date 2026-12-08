import type { MaybeRef, Raw } from "vue";

import type { Section } from "../../../core/components/contextMenu/types";
import type { LocalId } from "../../../core/id";
import { buildState } from "../../../core/systems/state";
import type { FloorId } from "../../models/floor";
import { ClientSettingCategory } from "../../ui/settings/client/categories";
import { ShapeSettingCategory } from "../../ui/settings/shape/categories";

import type { CharacterMenuTarget, PanelTab } from "./types";

interface UiState {
    showUi: boolean;

    annotationText: string;

    showClientSettings: boolean;
    clientSettingsTab: string;

    showDmSettings: boolean;

    openedLocationSettings: number;

    showFloorSettings: boolean;
    selectedFloor: FloorId;

    preventContextMenu: boolean;

    activeShapeTab: ShapeSettingCategory;

    // MOD interactions
    characterTabs: Raw<{
        tab: PanelTab;
        filter?: MaybeRef<(shape: LocalId, hasEditAccess: boolean) => boolean>;
    }>[];
    shapeContextMenuEntries: Raw<MaybeRef<(shape: LocalId) => Section[]>>[];
    characterContextMenuEntries: Raw<MaybeRef<(character: CharacterMenuTarget) => Section[]>>[];
}

const state = buildState<UiState>({
    showUi: true,

    annotationText: "",

    showClientSettings: false,
    clientSettingsTab: ClientSettingCategory.Appearance,

    showDmSettings: false,

    openedLocationSettings: -1,

    showFloorSettings: false,
    selectedFloor: 0 as FloorId,

    preventContextMenu: false,

    activeShapeTab: ShapeSettingCategory.Properties,

    // MODS
    characterTabs: [],
    shapeContextMenuEntries: [],
    characterContextMenuEntries: [],
});

export const uiState = {
    ...state,
};
