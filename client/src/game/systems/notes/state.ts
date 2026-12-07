import { BiArrMap } from "../../../core/biArrMap";
import type { LocalId } from "../../../core/id";
import { buildState } from "../../../core/systems/state";

import { type ClientNote, type NoteId, NoteManagerMode } from "./types";

interface ReactiveNoteState {
    // manager UI
    managerOpen: boolean;
    managerMode: NoteManagerMode;
    currentNote: NoteId | undefined;

    refresh: {
        searchQuery: boolean;
        locationFilter: boolean;
        shapeFilter: boolean;
        tagFilter: boolean;
    };

    shapeFilter: LocalId | undefined;

    notes: Map<NoteId, ClientNote>;
    // Only the shapes in the current location
    shapeNotes: BiArrMap<LocalId, NoteId>;
}

interface NonReactiveNoteState {
    syncTimeouts: Map<NoteId, number>;
    iconShapes: Map<NoteId, LocalId[]>;
}

const state = buildState<ReactiveNoteState, NonReactiveNoteState>(
    {
        managerOpen: false,
        managerMode: NoteManagerMode.List,
        currentNote: undefined,

        refresh: {
            searchQuery: true,
            locationFilter: true,
            shapeFilter: true,
            tagFilter: true,
        },

        shapeFilter: undefined,

        notes: new Map(),
        shapeNotes: new BiArrMap(),
    },
    {
        iconShapes: new Map(),
        syncTimeouts: new Map(),
    },
);

export const noteState = { ...state };
