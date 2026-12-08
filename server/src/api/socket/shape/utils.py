from collections.abc import Generator

from peewee import fn

from ....db.db import db
from ....db.models.player_room import PlayerRoom
from ....db.models.shape import Shape
from ....db.models.tracker import Tracker
from ....db.models.user import User
from ....db.utils import reduce_data_to_model
from ....logs import logger
from ....models.access import has_ownership
from ....state.game import game_state
from ....transform.to_api.shape import transform_shape
from ...helpers import _send_game
from ...models.shape import ApiShapeWithLayer
from ...models.tracker import ApiTracker


def get_shape_or_none(pr: PlayerRoom, shape_id: str, action: str) -> Shape | None:
    try:
        shape: Shape = Shape.get(uuid=shape_id)
    except Shape.DoesNotExist:
        logger.warning(f"Attempt by {pr.player.name} on unknown shape. {{method: {action}, shape id: {shape_id}}}")
        raise

    if not has_ownership(shape, pr, edit=True):
        logger.warning(
            f"Attempt by {pr.player.name} on shape they do not own. {{method: {action}, shape id: {shape_id}}}"
        )
        return None

    return shape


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


def get_owner_sids(shape: Shape, skip_sid=None) -> Generator[str]:
    for psid in get_shape_sids(shape, skip_sid=skip_sid):
        if has_ownership(shape, game_state.get(psid), edit=True):
            yield psid


def create_tracker_from_data(data: ApiTracker) -> Tracker:
    model = reduce_data_to_model(Tracker, data.model_dump())
    with db.atomic("IMMEDIATE"):
        model["index"] = (
            Tracker.select(fn.MAX(Tracker.index)).where(Tracker.shape == model["shape"]).scalar() or 0
        ) + 1
        tracker = Tracker.create(**model)
    return tracker
