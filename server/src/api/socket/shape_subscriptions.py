from collections.abc import Generator

from ...db.models.player_room import PlayerRoom
from ...db.models.shape import Shape
from ...db.models.user import User
from ...models.access import has_ownership
from ...models.role import Role
from ...state.game import game_state
from ...transform.to_api.shape import transform_shape
from ..helpers import _send_game
from ..models.shape import ApiShapeWithLayer


def can_get_shape(shape: Shape, pr: PlayerRoom) -> bool:
    # Templates are not tied to a room, but to the assets they are made for
    if any(template.asset.has_entry_with_access(pr.player, right="view") for template in shape.templates):
        return True
    return shape.room == pr.room and (pr.role == Role.DM or has_ownership(shape, pr, edit=True))


def get_shape_rooms(shape: Shape) -> list[str]:
    """The rooms that should receive updates of the shape: its location and the clients subscribed to it."""
    rooms = list(game_state.get_subscribers(shape.uuid))
    if shape.layer is not None:
        rooms.append(shape.layer.floor.location.get_path())
    return rooms


def get_shape_sids(shape: Shape, skip_sid: str | None = None) -> Generator[str]:
    """The clients that should receive updates of the shape, for updates that differ per client."""
    seen: set[str] = set()
    if shape.layer is not None:
        for sid in game_state.get_sids(active_location=shape.layer.floor.location, skip_sid=skip_sid):
            seen.add(sid)
            yield sid
    for sid in list(game_state.get_subscribers(shape.uuid)):
        if sid != skip_sid and sid not in seen and game_state.has_sid(sid):
            yield sid


async def send_shape_refresh(shape: Shape, *, player: User | None = None, skip_sid: str | None = None) -> None:
    """Send clients their new view of the shape (e.g. after access changes), optionally limited to one player."""
    layer = shape.layer
    for psid in list(get_shape_sids(shape, skip_sid=skip_sid)):
        tpr = game_state.get(psid)
        if player is not None and tpr.player != player:
            continue
        if layer is not None and tpr.active_location == layer.floor.location:
            data = ApiShapeWithLayer(shape=transform_shape(shape, tpr), floor=layer.floor.name, layer=layer.name)
            await _send_game("Shape.Set", data, room=psid)
        else:
            # Subscribers outside the shape's location have it loaded without being placed
            await _send_game("Shape.Refresh", transform_shape(shape, tpr), room=psid)


async def send_shape_refresh_outside_location(shape: Shape) -> None:
    """Send the shape to its subscribers outside its location, e.g. after it moved to another location."""
    location = shape.layer.floor.location if shape.layer is not None else None
    for psid in list(game_state.get_subscribers(shape.uuid)):
        if not game_state.has_sid(psid):
            continue
        tpr = game_state.get(psid)
        if tpr.active_location != location:
            await _send_game("Shape.Refresh", transform_shape(shape, tpr), room=psid)


async def send_unavailable_to_subscribers(shape: Shape | None = None) -> None:
    """
    Unsubscribe clients from shapes they can no longer get and let them know.
    Without a shape, all subscribed shapes are checked for existence (e.g. after removing shapes, floors or locations).
    With a shape, its subscribers are checked for access (e.g. after access changes).
    """
    if shape is None:
        subscribed = list(game_state.shape_subscribers)
        if len(subscribed) == 0:
            return
        existing = {uuid for (uuid,) in Shape.select(Shape.uuid).where(Shape.uuid << subscribed).tuples()}  # type: ignore
        lost = [(uuid, sid) for uuid in subscribed if uuid not in existing for sid in game_state.get_subscribers(uuid)]
    else:
        lost = [
            (shape.uuid, sid)
            for sid in game_state.get_subscribers(shape.uuid)
            if not game_state.has_sid(sid) or not can_get_shape(shape, game_state.get(sid))
        ]

    for uuid, sid in lost:
        game_state.unsubscribe(sid, uuid)
        await _send_game("Shape.Unavailable", uuid, room=sid)
