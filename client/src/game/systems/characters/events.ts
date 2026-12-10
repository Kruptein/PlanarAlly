import type { ApiCharacter } from "../../../apiTypes";
import { socket } from "../../api/socket";

import type { CharacterId } from "./models";

import { characterSystem } from ".";

socket.on("Characters.Set", (characters: ApiCharacter[]) => {
    for (const char of characters) {
        characterSystem.addCharacter(char);
    }
});

socket.on("Character.Created", (char: ApiCharacter) => {
    characterSystem.addCharacter(char);
});

socket.on("Character.Removed", (charId: CharacterId) => {
    characterSystem.removeCharacter(charId);
});

socket.on("Character.Unavailable", (charId: CharacterId) => {
    characterSystem.forgetCharacter(charId);
});

socket.on("Character.Updated", (char: ApiCharacter) => {
    characterSystem.updateCharacter(char);
});
