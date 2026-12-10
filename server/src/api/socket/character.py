from typing import Any, cast

from ... import auth
from ...api.socket.constants import GAME_NS
from ...app import app, sio
from ...db.models.asset_rect import AssetRect
from ...db.models.character import Character
from ...db.models.player_room import PlayerRoom
from ...db.models.shape import Shape
from ...logs import logger
from ...models.access import has_ownership
from ...state.game import game_state
from ..helpers import _send_game
from ..models.character import CharacterCreate
from .shape_subscriptions import send_unavailable_to_subscribers


async def send_character_update(pr: PlayerRoom, character: Character):
    shape = character.shape
    data = character.as_pydantic()
    for psid, ppr in game_state.get_t(room=pr.room):
        if has_ownership(shape, ppr, edit=True):
            await _send_game("Character.Updated", data, room=psid)


async def send_character_access(character: Character):
    """Add or drop the character for every client in the room, after the access to its shape changed."""
    shape = character.shape
    data = character.as_pydantic()
    for psid, ppr in game_state.get_t(room=character.campaign):
        if has_ownership(shape, ppr, edit=True):
            await _send_game("Character.Created", data, room=psid)
        else:
            await _send_game("Character.Unavailable", character.id, room=psid)


@sio.on("Character.Create", namespace=GAME_NS)
@auth.login_required(app, sio, "game")
async def create_character(sid: str, raw_data: Any):
    data = CharacterCreate(**raw_data)

    pr = game_state.get(sid)

    shape = Shape.get_or_none(Shape.uuid == data.shape)

    if shape is None or shape.type_ != "assetrect":
        logger.error("Attempt to create character for incorrect shape")
        return
    ar = cast(AssetRect, shape.subtype)

    if ar is None or ar.asset is None:
        logger.error("Attempt to create character for incorrect asset")
        return
    if not has_ownership(shape, pr, edit=True):
        logger.warning("Attempt to create character without access")
        return
    elif shape.character is not None:
        logger.warning("Shape is already associated with a character")
        return

    try:
        char = Character.create(shape=shape, campaign=pr.room)
    except:
        logger.exception("Failed to create character")
        return

    for psid, ppr in game_state.get_t(room=pr.room):
        if has_ownership(shape, ppr, edit=True):
            await _send_game(
                "Character.Created",
                char.as_pydantic(),
                room=psid,
            )


@sio.on("Character.Remove", namespace=GAME_NS)
@auth.login_required(app, sio, "game")
async def remove_character(sid: str, char_id: int):
    pr = game_state.get(sid)

    character = Character.get_or_none(Character.id == char_id)

    if character is None:
        logger.error("Attempt to remove unknown character")
        return
    elif character.campaign != pr.room:
        logger.error("Attempt to remove character from other campaign")
        return

    shape = character.shape

    if not has_ownership(shape, pr, edit=True):
        logger.error("Attempt to remove character by player without access")
        return

    for psid, ppr in game_state.get_t(room=pr.room):
        if has_ownership(shape, ppr, edit=True):
            await _send_game(
                "Character.Removed",
                char_id,
                room=psid,
            )

    character.delete_instance(True)

    # If the associated shape is not placed anywhere, remove it as well
    if shape.layer is None:
        shape.delete_instance(True)
        await send_unavailable_to_subscribers()
