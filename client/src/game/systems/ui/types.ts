import type { Component } from "vue";

import type { GlobalId } from "../../../core/id";
import type { CharacterId } from "../characters/models";

export interface CharacterMenuTarget {
    id: CharacterId;
    shape: GlobalId;
}

export interface PanelTab {
    id: string;
    label: string;
    component: Component;
}
