import type { DeepReadonly } from "vue";

import type { ApiCoreShape, ApiNote } from "../../../apiTypes";
import { Vector, addP, toGP } from "../../../core/geometry";
import type { GlobalId, LocalId } from "../../../core/id";
import { clearExcept, registerSystem } from "../../../core/systems";
import type { ShapeSystem, SystemClearReason, SystemInformMode } from "../../../core/systems/models";
import { word2color } from "../../../core/utils";
import { getGlobalId, getPlacedId, getShape, isPlaced } from "../../id";
import type { IAsset } from "../../interfaces/shapes/asset";
import { FontAwesomeIcon } from "../../shapes/variants/fontAwesomeIcon";

import { noteFromServer } from "./conversion";
import {
    sendAddNoteTag,
    sendGetNote,
    sendNewNote,
    sendNoteAccessAdd,
    sendNoteAccessEdit,
    sendNoteAccessRemove,
    sendNoteAddShape,
    sendNoteRemoveShape,
    sendNoteRoomLink,
    sendNoteRoomUnlink,
    sendNoteSetShowIconOnShape,
    sendNoteSetShowOnHover,
    sendRemoveNote,
    sendRemoveNoteTag,
    sendSetNoteText,
    sendSetNoteTitle,
} from "./emits";
import { noteState } from "./state";
import { type NoteId, NoteManagerMode, type ClientNote } from "./types";
import { closeNoteManager } from "./ui";

const { mutableReactive: $, raw, readonly, mutable } = noteState;

// NoteId[] is enough for undo-redo fixing, as the note itself will not be removed when the shape is removed,
// only the ShapeNote link will be removed, which we can restore with just the NoteId.
class NoteSystem implements ShapeSystem<NoteId[]> {
    // The note links of loaded shapes that are not placed, which are hooked up once they're placed
    private unplacedLinks = new Map<LocalId, NoteId[]>();

    // CORE

    // Kept shapes are not placed, so they only have unplaced links
    clear(_reason: SystemClearReason, kept: ReadonlySet<LocalId>): void {
        clearExcept(this.unplacedLinks, kept);
        closeNoteManager();
        $.notes.clear();
        $.shapeNotes.clear();
        $.currentNote = undefined;
        $.managerMode = NoteManagerMode.List;
        // Search results and shape filter options depend on the active location
        $.refresh.searchQuery = true;
        $.refresh.shapeFilter = true;
    }

    drop(id: LocalId): void {
        this.unplacedLinks.delete(id);
        if (!raw.shapeNotes.has1(id)) return;
        $.shapeNotes.delete1(id);
    }

    place(id: LocalId): void {
        const links = this.unplacedLinks.get(id);
        if (links === undefined) return;
        this.unplacedLinks.delete(id);
        this.importLate(
            id,
            links.filter((note) => raw.notes.has(note)),
            "load",
        );
    }

    // The note icons are dependent shapes, which are removed along with the shape
    unplace(id: LocalId): void {
        this.unplacedLinks.set(id, [...(raw.shapeNotes.get1(id) ?? [])]);
        if (raw.shapeNotes.has1(id)) $.shapeNotes.delete1(id);
    }

    importLate(id: LocalId, data: NoteId[], mode: SystemInformMode): void {
        // Note links are known from the notes themselves, only placed shapes need to be hooked up
        if (!isPlaced(id)) {
            this.unplacedLinks.set(id, data);
            return;
        }
        if (raw.shapeNotes.has1(id)) return;

        const globalId = getGlobalId(id);
        if (globalId === undefined) return;
        for (const note of data) {
            this.attachShape(note, globalId, mode !== "load");
        }
    }

    export(id: LocalId): NoteId[] {
        return raw.shapeNotes.get1(id) ?? this.unplacedLinks.get(id) ?? [];
    }

    async fromServerShape(serverShape: ApiCoreShape): Promise<NoteId[]> {
        await Promise.all(serverShape.notes.map(this.loadNote.bind(this)));
        return serverShape.notes.map((note) => note.uuid);
    }

    // BEHAVIOUR

    async downloadNote(noteId: NoteId): Promise<boolean> {
        const note = await sendGetNote(noteId);
        if (note === undefined) return false;
        await this.loadNote(note);
        return true;
    }

    async loadNote(apiNote: ApiNote): Promise<ClientNote> {
        const note = await noteFromServer(apiNote);
        $.notes.set(note.uuid, note);
        return note;
    }

    async newNote(apiNote: ApiNote, sync: boolean): Promise<void> {
        const note = await this.loadNote(apiNote);

        // This section should only run if the note comes from the remote
        // as a newly created shape locally should never have a shape already attached
        // it should be attached with a separate call
        for (const shape of note.shapes) {
            this.hookupShape(note, shape);
        }
        if (sync) sendNewNote(apiNote);
        $.refresh.searchQuery = true;
    }

    setTitle(noteId: NoteId, title: string, sync: boolean): void {
        const note = $.notes.get(noteId);
        if (note !== undefined) {
            note.title = title;
            if (sync) {
                sendSetNoteTitle({
                    uuid: noteId,
                    value: title,
                });
            }
        }
        $.refresh.searchQuery = true;
    }

    setText(noteId: NoteId, text: string, sync: boolean, syncAfterDelay: boolean = false): void {
        const note = $.notes.get(noteId);
        if (note !== undefined) {
            // Ensure any existing timeout is cleared,
            // so that we don't override a sync with a stale value
            const timeoutId = readonly.syncTimeouts.get(noteId);
            if (timeoutId !== undefined) {
                window.clearTimeout(timeoutId);
                mutable.syncTimeouts.delete(noteId);
            }

            // If there was a timeout ongoing, flush it immediately
            // otherwise only flush if the text actually changed
            if (sync && (timeoutId !== undefined || note.text !== text)) {
                sendSetNoteText({
                    uuid: noteId,
                    value: text,
                });
            } else if (syncAfterDelay) {
                mutable.syncTimeouts.set(
                    noteId,
                    window.setTimeout(() => {
                        mutable.syncTimeouts.delete(noteId);
                        sendSetNoteText({
                            uuid: noteId,
                            value: text,
                        });
                    }, 5_000),
                );
            }

            note.text = text;
        }
        $.refresh.searchQuery = true;
    }

    attachShape(noteId: NoteId, shape: GlobalId, sync: boolean): void {
        const note = $.notes.get(noteId);
        if (note === undefined) {
            console.error("Tried to attach a shape to a non-existent note");
            return;
        }
        if (!note.shapes.includes(shape)) {
            note.shapes.push(shape);
        }

        this.hookupShape(note, shape);

        if (sync) {
            sendNoteAddShape({ note_id: noteId, shape_id: shape });
        }
        $.refresh.searchQuery = true;
        $.refresh.shapeFilter = true;
    }

    // Links the note to the shape if the shape is placed in the current location
    private hookupShape(note: DeepReadonly<ClientNote>, shape: GlobalId): void {
        const id = getPlacedId(shape);
        if (id === undefined) return;
        $.shapeNotes.add(id, note.uuid);
        if (note.showIconOnShape) this.createNoteIcon(id, note.uuid);
    }

    removeShape(noteId: NoteId, shape: GlobalId, sync: boolean): void {
        const note = $.notes.get(noteId);
        if (sync && note === undefined) {
            console.error("Tried to attach a shape to a non-existent note");
            return;
        }
        if (note !== undefined) {
            if (note.shapes.includes(shape)) {
                note.shapes = note.shapes.filter((n) => n !== shape);
            } else {
                console.error("Tried to remove a shape from a note it's not linked to??");
                return;
            }

            const shapeId = getPlacedId(shape);
            if (shapeId !== undefined) {
                $.shapeNotes.deletePair(shapeId, noteId);

                if (note.showIconOnShape) {
                    for (const iconShape of readonly.iconShapes.get(noteId) ?? []) {
                        const icon = getShape(iconShape);
                        if (icon?.layer === undefined || icon._parentId !== shapeId) continue;
                        const parent = getShape(icon._parentId);
                        if (parent) parent.removeDependentShape(icon.id, { dropShapeId: true });
                        mutable.iconShapes.set(
                            noteId,
                            mutable.iconShapes.get(noteId)?.filter((id) => id !== icon.id) ?? [],
                        );
                    }
                }
            }

            if (sync) {
                sendNoteRemoveShape({ note_id: noteId, shape_id: shape });
            }
        }
        $.refresh.searchQuery = true;
        $.refresh.shapeFilter = true;
    }

    async addTag(noteId: NoteId, tag: string, sync: boolean): Promise<void> {
        const note = $.notes.get(noteId);
        if (note !== undefined) {
            note.tags.push({ name: tag, colour: await word2color(tag) });
            if (sync) {
                sendAddNoteTag({
                    uuid: noteId,
                    value: tag,
                });
            }
        }
        $.refresh.searchQuery = true;
        $.refresh.tagFilter = true;
    }

    removeTag(noteId: NoteId, tagName: string, sync: boolean): void {
        const note = $.notes.get(noteId);
        if (note !== undefined) {
            note.tags = note.tags.filter((tag) => tag.name !== tagName);
            if (sync) {
                sendRemoveNoteTag({
                    uuid: noteId,
                    value: tagName,
                });
            }
        }
        $.refresh.searchQuery = true;
        $.refresh.tagFilter = true;
    }

    removeNote(noteId: NoteId, sync: boolean): void {
        const note = raw.notes.get(noteId);
        if (note !== undefined) {
            if (raw.currentNote === noteId) $.currentNote = undefined;
            $.shapeNotes.delete2(noteId);
            if (note.showIconOnShape) {
                for (const iconShape of readonly.iconShapes.get(noteId) ?? []) {
                    const shape = getShape(iconShape);
                    if (shape?.layer === undefined) continue;
                    if (shape.parentId === undefined) continue;
                    const parent = getShape(shape.parentId);
                    if (parent) parent.removeDependentShape(shape.id, { dropShapeId: true });
                    mutable.iconShapes.set(
                        noteId,
                        mutable.iconShapes.get(noteId)?.filter((id) => id !== shape.id) ?? [],
                    );
                }
            }
            $.notes.delete(noteId);
            if (sync) sendRemoveNote(noteId);
        }
        $.refresh.searchQuery = true;
    }

    addAccess(noteId: NoteId, userName: string, access: { can_view: boolean; can_edit: boolean }, sync: boolean): void {
        const note = $.notes.get(noteId);
        if (note !== undefined) {
            const a = note.access.findIndex((a) => a.name === userName);
            if (a >= 0) {
                throw new Error(`Duplicate NoteAccess entry ${noteId}-${userName}`);
            }
            const newAccess = { name: userName, can_edit: access.can_edit, can_view: access.can_view };
            note.access.push(newAccess);
            if (sync) {
                sendNoteAccessAdd({ ...newAccess, note: noteId });
            }
        }
        $.refresh.searchQuery = true;
        $.refresh.tagFilter = true;
        $.refresh.shapeFilter = true;
        $.refresh.locationFilter = true;
    }

    setAccess(noteId: NoteId, userName: string, access: { can_view: boolean; can_edit: boolean }, sync: boolean): void {
        const note = $.notes.get(noteId);
        if (note !== undefined) {
            const a = note.access.find((a) => a.name === userName);
            if (a === undefined) {
                if (userName === "default") return this.addAccess(noteId, userName, access, sync);
                throw new Error(`Unknown NoteAccess ${noteId}-${userName}`);
            }
            a.can_view = access.can_view;
            a.can_edit = access.can_edit;
            if (sync) {
                sendNoteAccessEdit({ ...a, note: noteId });
            }
        }
        $.refresh.searchQuery = true;
        $.refresh.tagFilter = true;
        $.refresh.shapeFilter = true;
        $.refresh.locationFilter = true;
    }

    removeAccess(noteId: NoteId, userName: string, sync: boolean): void {
        const note = $.notes.get(noteId);
        if (note !== undefined) {
            const a = note.access.findIndex((a) => a.name === userName);
            if (a < 0) {
                throw new Error(`Unknown NoteAccess ${noteId}-${userName}`);
            }
            note.access.splice(a, 1);
            if (sync) {
                sendNoteAccessRemove({ uuid: noteId, value: userName });
            }
        }
        $.refresh.searchQuery = true;
        $.refresh.tagFilter = true;
        $.refresh.shapeFilter = true;
        $.refresh.locationFilter = true;
    }

    linkToRoom(
        noteId: NoteId,
        roomCreator: string,
        roomName: string,
        locationId: number | null,
        locationName: string | null,
        sync: boolean,
    ): void {
        const note = $.notes.get(noteId);
        if (note !== undefined) {
            note.rooms.push({ roomCreator, roomName, locationId, locationName });
            if (sync) {
                sendNoteRoomLink({ note: noteId, roomCreator, roomName, locationId, locationName });
            }
        }
        $.refresh.searchQuery = true;
        $.refresh.locationFilter = true;
    }

    removeRoomLink(
        noteId: NoteId,
        roomCreator: string,
        roomName: string,
        locationId: number | null,
        sync: boolean,
    ): void {
        const note = $.notes.get(noteId);
        if (note !== undefined) {
            note.rooms = note.rooms.filter(
                (r) => r.roomCreator !== roomCreator || r.roomName !== roomName || r.locationId !== locationId,
            );
            if (sync) {
                sendNoteRoomUnlink({ note: noteId, roomCreator, roomName, locationId, locationName: null });
            }
        }
        $.refresh.searchQuery = true;
        $.refresh.locationFilter = true;
    }

    setShowOnHover(noteId: NoteId, showOnHover: boolean, sync: boolean): void {
        const note = $.notes.get(noteId);
        if (note === undefined) return;

        note.showOnHover = showOnHover;
        if (sync) {
            sendNoteSetShowOnHover({ uuid: noteId, value: showOnHover });
        }
    }

    setShowIconOnShape(noteId: NoteId, showIconOnShape: boolean, sync: boolean): void {
        const note = $.notes.get(noteId);
        if (note === undefined) return;

        note.showIconOnShape = showIconOnShape;

        if (note.showIconOnShape) {
            for (const shape of note.shapes) {
                const id = getPlacedId(shape);
                if (id !== undefined) this.createNoteIcon(id, noteId);
            }
        } else {
            for (const iconShape of readonly.iconShapes.get(noteId) ?? []) {
                const shape = getShape(iconShape);
                if (shape?.layer === undefined) continue;
                if (shape.parentId === undefined) continue;
                const parent = getShape(shape.parentId);
                if (parent) parent.removeDependentShape(shape.id, { dropShapeId: true });
            }
            mutable.iconShapes.delete(noteId);
        }

        if (sync) {
            sendNoteSetShowIconOnShape({ uuid: noteId, value: showIconOnShape });
        }
    }

    private createNoteIcon(shapeId: LocalId, noteId: NoteId): void {
        const shape = getShape(shapeId);
        if (shape?.layer === undefined) return;
        const icon = new FontAwesomeIcon({ prefix: "fas", iconName: "note-sticky" }, toGP(0, 0), 15, {
            parentId: shapeId,
        });
        shape.addDependentShape({
            shape: icon,
            render: (ctx, bbox, _depShape) => {
                const depShape = _depShape as IAsset;
                if (bbox.w <= bbox.h) {
                    depShape.resizeW(bbox.w * 0.35, true);
                } else {
                    depShape.resizeH(bbox.h * 0.35, true);
                }
                depShape.center = addP(bbox.botLeft, new Vector(depShape.w / 2, -depShape.h / 2));
                depShape.draw(ctx, false);
            },
        });
        if (readonly.iconShapes.has(noteId)) {
            mutable.iconShapes.get(noteId)?.push(icon.id);
        } else {
            mutable.iconShapes.set(noteId, [icon.id]);
        }
    }
}

export const noteSystem = new NoteSystem();
registerSystem("notes", noteSystem, true, noteState);
