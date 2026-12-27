import type { ApiNote } from "../../../apiTypes";
import { word2color } from "../../../core/utils";

import type { ClientNote } from "./types";

export async function noteFromServer(note: ApiNote): Promise<ClientNote> {
    return {
        ...note,
        tags: await Promise.all(note.tags.map(async (tag) => ({ name: tag, colour: await word2color(tag) }))),
    };
}
