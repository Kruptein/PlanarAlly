from typing import Any, cast

from peewee import Case
from pydantic import TypeAdapter, ValidationError
from pydantic_core import MISSING

from .... import auth
from ....api.helpers import _send_game
from ....app import app, sio
from ....db.db import db
from ....db.models.asset import Asset
from ....db.models.asset_rect import AssetRect
from ....db.models.character import Character
from ....db.models.circle import Circle
from ....db.models.circular_token import CircularToken
from ....db.models.floor import Floor
from ....db.models.font_awesome import FontAwesome
from ....db.models.layer import Layer
from ....db.models.location import Location
from ....db.models.player_room import PlayerRoom
from ....db.models.rect import Rect
from ....db.models.shape import Shape
from ....db.models.shape_template import ShapeTemplate
from ....db.models.text import Text
from ....db.typed import SelectSequence
from ....logs import logger
from ....models.access import has_ownership
from ....models.role import Role
from ....state.game import game_state
from ....transform.to_api.shape import transform_shape
from ...common.shapes import create_shape
from ...models.shape import (
    ApiShapeWithLayer,
    ShapeAdd,
    ShapeAssetImageSet,
    ShapeCircleSizeUpdate,
    ShapeFloorChange,
    ShapeInfo,
    ShapeLayerChange,
    ShapeLocationMove,
    ShapeOrder,
    ShapeRectSizeUpdate,
    ShapeTemplateAdd,
    ShapeTextSizeUpdate,
    ShapeTextValueSet,
    TemporaryShapes,
)
from ...models.shape.position import ShapePositionUpdate, ShapesPositionUpdateList
from .. import initiative
from ..character import send_character_update
from ..constants import GAME_NS
from ..groups import remove_group_if_empty
from . import access, custom_data, options, variants  # noqa: F401
from .utils import get_shape_rooms


@sio.on("Shape.Get", namespace=GAME_NS)
@auth.login_required(app, sio, "game")
async def get_shape(sid: str, shape_id: str):
    """
    Fully load a shape from the database.
    This should also include systems related data where relevant.
    """
    pr: PlayerRoom = game_state.get(sid)

    shape = Shape.get_or_none(Shape.uuid == shape_id)
    if shape is None or not _can_get_shape(shape, pr):
        logger.warning(f"{pr.player.name} attempted to get a shape they have no access to")
        return None

    return {"shape": transform_shape(shape, pr)}


def _can_get_shape(shape: Shape, pr: PlayerRoom) -> bool:
    # Templates are not tied to a room, but to the assets they are made for
    if any(template.asset.has_entry_with_access(pr.player, right="view") for template in shape.templates):
        return True
    return shape.room == pr.room and (pr.role == Role.DM or has_ownership(shape, pr, edit=True))


@sio.on("Shape.Subscribe", namespace=GAME_NS)
@auth.login_required(app, sio, "game")
async def subscribe_shape(sid: str, shape_id: str) -> bool:
    """
    Receive the updates of a shape regardless of the active location.
    Used by clients that load a shape outside of their active location.
    """
    pr: PlayerRoom = game_state.get(sid)

    shape = Shape.get_or_none(Shape.uuid == shape_id)
    if shape is None or not _can_get_shape(shape, pr):
        logger.warning(f"{pr.player.name} attempted to subscribe to a shape they have no access to")
        return False

    game_state.subscribe(sid, shape.uuid)
    return True


@sio.on("Shape.Unsubscribe", namespace=GAME_NS)
@auth.login_required(app, sio, "game")
async def unsubscribe_shape(sid: str, shape_id: str) -> None:
    game_state.unsubscribe(sid, shape_id)


@sio.on("Shape.Add", namespace=GAME_NS)
@auth.login_required(app, sio, "game")
async def add_shape(sid: str, raw_data: Any):
    adapter: TypeAdapter[ShapeAdd] = TypeAdapter(ShapeAdd)
    data = adapter.validate_python(raw_data)

    pr: PlayerRoom = game_state.get(sid)

    is_temp = False
    floor: Floor | None = None
    layer: Layer | None = None

    if isinstance(data, ApiShapeWithLayer):
        try:
            floor = pr.active_location.floors.where(Floor.name == data.floor)[0]
            layer = floor.layers.where(Layer.name == data.layer)[0]
        except IndexError:
            logger.error(f"Attempt to add a shape to unknown floor/layer {data.floor}/{data.layer}")
            return

        if pr.role != Role.DM and not layer.player_editable:
            logger.warning(f"{pr.player.name} attempted to add a shape to a dm layer")
            return

        if data.temporary:
            game_state.add_temp(sid, data.shape.uuid)
            is_temp = True

    shape: Shape | None = None

    if not is_temp:
        if data.shape.character:
            # Restore shape from character (e.g. undo a shape delete related to a character)
            character = Character.get_or_none(Character.id == data.shape.character)
            if character is None:
                logger.error(f"Add shape failed: character {data.shape.character} not found")
                return
            shape = character.shape
            shape.layer = layer
            shape.x = data.shape.x
            shape.y = data.shape.y
            shape.save()
            await send_character_update(pr, character)
        else:
            shape = create_shape(data.shape, layer=layer)
            if shape is None:
                logger.error(f"Failed to create new shape {raw_data}")
                return

    for room_player in pr.room.players:
        is_dm = room_player.role == Role.DM
        for psid in game_state.get_sids(player=room_player.player, active_location=pr.active_location):
            if psid == sid:
                continue
            if not is_dm and layer is not None and not layer.player_visible:
                continue
            if not is_temp and shape is not None:
                data.shape = transform_shape(shape, room_player)
            await _send_game(
                "Shape.Add",
                data,
                room=psid,
            )


@sio.on("Shapes.Position.Update", namespace=GAME_NS)
@auth.login_required(app, sio, "game")
async def update_shape_positions(sid: str, raw_data: Any):
    pr: PlayerRoom = game_state.get(sid)

    try:
        data = ShapesPositionUpdateList(**raw_data)
    except ValidationError as e:
        logger.warning(f"User {pr.player.name} sent an invalid shape position update: {e.errors()}")
        return

    rooms = {pr.active_location.get_path()}
    if not data.temporary:
        shapes: list[tuple[Shape, ShapePositionUpdate]] = []

        for sh in data.shapes:
            shape = Shape.get_or_none(Shape.uuid == sh.uuid)
            if shape is None:
                logger.warning(f"User {pr.player.name} attempted to move a shape with unknown uuid ({sh.uuid}).")
                continue
            elif not has_ownership(shape, pr, movement=True):
                logger.warning(f"User {pr.player.name} attempted to move a shape it does not own.")
                continue
            shapes.append((shape, sh))

        with db.atomic():
            for db_shape, data_shape in shapes:
                points = data_shape.position.points
                db_shape.x = points[0][0]
                db_shape.y = points[0][1]
                db_shape.angle = data_shape.position.angle
                db_shape.save()

                if len(points) > 1:
                    # Subshape
                    type_instance = db_shape.subtype
                    type_instance.set_location(points[1:])

        rooms = {room for db_shape, _ in shapes for room in get_shape_rooms(db_shape)}

    await _send_game(
        "Shapes.Position.Update",
        data.shapes,
        room=list(rooms),
        skip_sid=sid,
    )


async def send_remove_shapes(data: list[str], *, room: str, skip_sid: str | None = None):
    await _send_game("Shapes.Remove", data, room=room, skip_sid=skip_sid)


def _get_shapes_from_uuids(uuids: list[str], filter_layer: bool) -> SelectSequence[Shape]:
    query = Shape.select().where(Shape.uuid << uuids)  # type: ignore
    if filter_layer:
        query = query.where(~(Shape.layer >> None))  # type: ignore
    return query


@sio.on("Shapes.Remove", namespace=GAME_NS)
@auth.login_required(app, sio, "game")
async def remove_shapes(sid: str, raw_data: Any):
    data = TemporaryShapes(**raw_data)

    pr: PlayerRoom = game_state.get(sid)

    if data.temporary:
        # This stuff is not stored so we cannot do any server side validation /shrug
        for shape in data.uuids:
            game_state.remove_temp(sid, shape)

        await send_remove_shapes(data.uuids, room=pr.active_location.get_path(), skip_sid=sid)
    else:
        # Use the server version of the shapes.
        shapes = list(_get_shapes_from_uuids(data.uuids, True))
        if len(shapes) == 0:
            return

        layer = shapes[0].layer

        group_ids: set[str] = set()

        for shape in shapes:
            if not has_ownership(shape, pr, edit=True):
                logger.warning(f"User {pr.player.name} tried to remove a shape it does not own.")
                return

            await initiative.remove_shape(pr, shape.uuid, shape.group)

            if shape.group:
                group_ids.add(shape.group.uuid)

            character = shape.character
            if character is None:
                asset_to_clean = None
                if shape.type_ == "assetrect":
                    rect = cast(AssetRect, shape.subtype)
                    asset_to_clean = rect.asset

                old_index = shape.index
                shape.delete_instance(True)
                Shape.update(index=Shape.index - 1).where((Shape.layer == layer) & (Shape.index >= old_index)).execute()

                # The Shape has to be removed before cleaning
                if asset_to_clean:
                    await asset_to_clean.cleanup_check()
            else:
                shape.layer = None
                shape.save()
                await send_character_update(pr, character)

        for group_id in group_ids:
            if await remove_group_if_empty(group_id):
                await _send_game("Group.Remove", group_id, room=sid)

        await send_remove_shapes([sh.uuid for sh in shapes], room=pr.active_location.get_path(), skip_sid=sid)


@sio.on("Shapes.Floor.Change", namespace=GAME_NS)
@auth.login_required(app, sio, "game")
async def change_shape_floor(sid: str, raw_data: Any):
    data = ShapeFloorChange(**raw_data)
    pr: PlayerRoom = game_state.get(sid)

    if pr.role != Role.DM:
        logger.warning(f"{pr.player.name} attempted to move the floor of a shape")
        return

    floor: Floor = Floor.get(location=pr.active_location, name=data.floor)
    shapes = list(_get_shapes_from_uuids(data.uuids, True))
    layer: Layer = Layer.get(
        floor=floor,
        name=shapes[0].layer.name,  # pyright: ignore[reportOptionalMemberAccess]
    )
    old_layer = shapes[0].layer

    for shape in shapes:
        old_index = shape.index
        shape.layer = layer
        shape.index = layer.shapes.count()
        shape.save()

        Shape.update(index=Shape.index - 1).where((Shape.layer == old_layer) & (Shape.index >= old_index)).execute()

    await _send_game("Shapes.Floor.Change", data, room=pr.active_location.get_path(), skip_sid=sid)


@sio.on("Shapes.Layer.Change", namespace=GAME_NS)
@auth.login_required(app, sio, "game")
async def change_shape_layer(sid: str, raw_data: Any):
    data = ShapeLayerChange(**raw_data)

    pr: PlayerRoom = game_state.get(sid)

    if pr.role != Role.DM:
        logger.warning(f"{pr.player.name} attempted to move the layer of a shape")
        return

    floor = Floor.get(location=pr.active_location, name=data.floor)
    shapes = list(_get_shapes_from_uuids(data.uuids, True))
    layer = Layer.get(floor=floor, name=data.layer)
    old_layer = shapes[0].layer

    if old_layer is None:
        logger.error("Attempt to layer-move shape without layer")
        return

    if old_layer.player_visible and not layer.player_visible:
        for room_player in pr.room.players:
            if room_player.role == Role.DM:
                continue
            for psid in game_state.get_sids(
                player=room_player.player,
                active_location=pr.active_location,
                skip_sid=sid,
            ):
                await send_remove_shapes(data.uuids, room=psid)

    for shape in shapes:
        old_index = shape.index

        shape.layer = layer
        shape.index = layer.shapes.count()
        shape.save()
        Shape.update(index=Shape.index - 1).where((Shape.layer == old_layer) & (Shape.index >= old_index)).execute()

    if old_layer.player_visible and layer.player_visible:
        await _send_game(
            "Shapes.Layer.Change",
            data,
            room=pr.active_location.get_path(),
            skip_sid=sid,
        )
    else:
        for room_player in pr.room.players:
            is_dm = room_player.role == Role.DM
            for psid, tpr in game_state.get_t(
                player=room_player.player,
                active_location=pr.active_location,
                skip_sid=sid,
            ):
                if is_dm:
                    await _send_game("Shapes.Layer.Change", data, room=psid, skip_sid=sid)
                elif layer.player_visible:
                    await _send_game(
                        "Shapes.Add",
                        [
                            ApiShapeWithLayer(
                                shape=transform_shape(shape, tpr),
                                floor=floor.name,
                                layer=layer.name,
                            )
                            for shape in shapes
                        ],
                        room=psid,
                    )
                    await initiative.check_initiative([s.uuid for s in shapes], pr)


@sio.on("Shape.Order.Set", namespace=GAME_NS)
@auth.login_required(app, sio, "game")
async def move_shape_order(sid: str, raw_data: Any):
    data = ShapeOrder(**raw_data)

    pr: PlayerRoom = game_state.get(sid)

    if not data.temporary:
        shape = Shape.get(uuid=data.uuid)
        layer = shape.layer

        if layer is None:
            logger.error("Attempt to layer-order shape without layer")
            return

        if pr.role != Role.DM and not layer.player_editable:
            logger.warning(f"{pr.player.name} attempted to move a shape order on a dm layer")
            return

        target = data.index
        sign = 1 if target < shape.index else -1
        case = Case(
            None,
            (
                (Shape.index == shape.index, target),
                (
                    (sign * Shape.index) < (sign * shape.index),
                    (Shape.index + (sign * 1)),
                ),
            ),
            Shape.index,
        )
        updated = (
            Shape.update(index=case)
            .where((Shape.layer == layer) & ((sign * Shape.index) <= (sign * shape.index)))
            .execute()
        )

        # Run a cheap sanity check - we can do this for free on updates where sign > 0,
        # For sign < 0, we would need to query the total amount of shapes on the layer, which is more expensive.
        # If this mismatch happens, some indices are duplicate or missing - re-assign the entire layer.
        if sign > 0 and updated != shape.index + 1:
            # Re-assign the entire layer
            for i, s in enumerate(layer.shapes):
                s.index = i
                s.save()
            await _send_game("Request.Refresh", "errors.shape-order-mismatch", room=pr.active_location.get_path())

    await _send_game("Shape.Order.Set", data, room=pr.active_location.get_path(), skip_sid=sid)


@sio.on("Shapes.Location.Move", namespace=GAME_NS)
@auth.login_required(app, sio, "game")
async def move_shapes(sid: str, raw_data: Any):
    data = ShapeLocationMove(**raw_data)

    pr: PlayerRoom = game_state.get(sid)

    if pr.role != Role.DM:
        logger.warning(f"{pr.player.name} attempted to move shape locations")
        return

    location = Location.get_by_id(data.target.location)
    floor = location.floors.where(Floor.name == data.target.floor)[0]

    target_layer = None
    if data.target.layer is not MISSING:
        target_layer = floor.layers.where(Layer.name == data.target.layer)[0]

    shape_uuids = set()
    shapes = []
    old_floor = None
    for shape in _get_shapes_from_uuids(data.shapes, False):
        if shape.uuid in shape_uuids:
            continue

        layer = target_layer
        if shape.layer:
            if old_floor is None:
                old_floor = shape.layer.floor
            layer = floor.layers.where(Layer.name == shape.layer.name)[0]
        elif layer is None:
            logger.warning("Attempt to move a shape without layer info")
            continue

        # Shape can be different from the one checked at the start of the loop
        if shape.uuid not in shape_uuids:
            shape_uuids.add(shape.uuid)
            shapes.append((shape, layer))

    if old_floor:
        await send_remove_shapes([sh.uuid for sh, _ in shapes], room=old_floor.location.get_path())

    for shape, layer in shapes:
        shape.layer = layer
        shape.center = data.target
        shape.save()
        if character := shape.character:
            await send_character_update(pr, character)

    for psid, tpr in game_state.get_t(active_location=location):
        await _send_game(
            "Shapes.Add",
            [
                ApiShapeWithLayer(
                    shape=transform_shape(shape, tpr),
                    floor=floor.name,
                    layer=layer.name,
                )
                for shape, layer in shapes
            ],
            room=psid,
        )


@sio.on("Shape.CircularToken.Value.Set", namespace=GAME_NS)
@auth.login_required(app, sio, "game")
async def set_circular_token_value(sid: str, raw_data: Any):
    data = ShapeTextValueSet(**raw_data)

    pr: PlayerRoom = game_state.get(sid)

    rooms = [pr.active_location.get_path()]
    if not data.temporary:
        shape: CircularToken = CircularToken.get_by_id(data.uuid)
        shape.text = data.text
        shape.save()
        rooms = get_shape_rooms(shape.shape)

    await _send_game(
        "Shape.CircularToken.Value.Set",
        data,
        room=rooms,
        skip_sid=sid,
    )


@sio.on("Shape.Text.Value.Set", namespace=GAME_NS)
@auth.login_required(app, sio, "game")
async def set_text_value(sid: str, raw_data: Any):
    data = ShapeTextValueSet(**raw_data)

    pr: PlayerRoom = game_state.get(sid)

    rooms = [pr.active_location.get_path()]
    if not data.temporary:
        shape: Text = Text.get_by_id(data.uuid)
        shape.text = data.text
        shape.save()
        rooms = get_shape_rooms(shape.shape)

    await _send_game("Shape.Text.Value.Set", data, room=rooms, skip_sid=sid)


def _get_resizable_shape(pr: PlayerRoom, uuid: str) -> Shape | None:
    # The shape can be gone (e.g. deleted by someone else) or never have been persisted (rejected Shape.Add)
    shape = Shape.get_or_none(Shape.uuid == uuid)
    if shape is None:
        logger.warning(f"User {pr.player.name} attempted to resize a shape with unknown uuid ({uuid}).")
        return None
    if not has_ownership(shape, pr, edit=True):
        logger.warning(f"User {pr.player.name} attempted to resize a shape it does not own.")
        return None
    return shape


@sio.on("Shape.Rect.Size.Update", namespace=GAME_NS)
@auth.login_required(app, sio, "game")
async def update_rect_size(sid: str, raw_data: Any):
    pr: PlayerRoom = game_state.get(sid)

    try:
        data = ShapeRectSizeUpdate(**raw_data)
    except ValidationError as e:
        logger.warning(f"User {pr.player.name} sent an invalid rect size update: {e.errors()}")
        return

    shape = None
    if not data.temporary:
        shape = _get_resizable_shape(pr, data.uuid)
        if shape is None:
            return
        subshape = shape.subtype
        if not isinstance(subshape, AssetRect | Rect | FontAwesome):
            logger.warning(f"User {pr.player.name} attempted to rect-resize a {shape.type_} shape ({data.uuid}).")
            return
        subshape.width = data.w
        subshape.height = data.h
        subshape.save()

    rooms = [pr.active_location.get_path()] if shape is None else get_shape_rooms(shape)
    await _send_game("Shape.Rect.Size.Update", data, room=rooms, skip_sid=sid)

    if shape is not None and (character := shape.character):
        await send_character_update(pr, character)


@sio.on("Shape.Circle.Size.Update", namespace=GAME_NS)
@auth.login_required(app, sio, "game")
async def update_circle_size(sid: str, raw_data: Any):
    data = ShapeCircleSizeUpdate(**raw_data)

    pr: PlayerRoom = game_state.get(sid)

    shape = None
    if not data.temporary:
        shape = _get_resizable_shape(pr, data.uuid)
        if shape is None:
            return
        subshape = shape.subtype
        if not isinstance(subshape, Circle | CircularToken):
            logger.warning(f"User {pr.player.name} attempted to circle-resize a {shape.type_} shape ({data.uuid}).")
            return
        subshape.radius = data.r
        subshape.save()

    rooms = [pr.active_location.get_path()] if shape is None else get_shape_rooms(shape)
    await _send_game(
        "Shape.Circle.Size.Update",
        data,
        room=rooms,
        skip_sid=sid,
    )


@sio.on("Shape.Text.Size.Update", namespace=GAME_NS)
@auth.login_required(app, sio, "game")
async def update_text_size(sid: str, raw_data: Any):
    data = ShapeTextSizeUpdate(**raw_data)

    pr: PlayerRoom = game_state.get(sid)

    shape = None
    if not data.temporary:
        shape = _get_resizable_shape(pr, data.uuid)
        if shape is None:
            return
        subshape = shape.subtype
        if not isinstance(subshape, Text):
            logger.warning(f"User {pr.player.name} attempted to text-resize a {shape.type_} shape ({data.uuid}).")
            return
        subshape.font_size = data.font_size
        subshape.save()

    rooms = [pr.active_location.get_path()] if shape is None else get_shape_rooms(shape)
    await _send_game("Shape.Text.Size.Update", data, room=rooms, skip_sid=sid)


@sio.on("Shape.Asset.Image.Set", namespace=GAME_NS)
@auth.login_required(app, sio, "game")
async def change_asset_image(sid: str, raw_data: Any):
    data = ShapeAssetImageSet(**raw_data)

    pr: PlayerRoom = game_state.get(sid)

    asset_rect = AssetRect.get_or_none(AssetRect.shape == data.uuid)
    if asset_rect is None:
        logger.warning(f"User {pr.player.name} attempted to change the image of an unknown asset shape ({data.uuid}).")
        return
    elif not has_ownership(asset_rect.shape, pr, edit=True):
        logger.warning(f"User {pr.player.name} attempted to change the image of a shape it does not own.")
        return

    asset_rect.asset_id = data.assetId
    asset_rect.save()

    await _send_game("Shape.Asset.Image.Set", data, room=get_shape_rooms(asset_rect.shape), skip_sid=sid)

    if character := asset_rect.shape.character:
        await send_character_update(pr, character)


@sio.on("Shape.Template.Add", namespace=GAME_NS)
@auth.login_required(app, sio, "game")
async def add_shape_template(sid: str, raw_data: Any):
    data = ShapeTemplateAdd(**raw_data)

    pr: PlayerRoom = game_state.get(sid)

    shape = Shape.get_by_id(data.shapeId)
    asset = Asset.get_by_id(data.assetId)

    if not asset.has_entry_with_access(pr.player, right="edit"):
        logger.error(f"{pr.player.name} attempted to add a shape template to an asset they do not have edit access to")
        return

    ShapeTemplate.create(shape=shape, asset=asset, name=data.name, owner=pr.player)


@sio.on("Shape.Info.Get", namespace=GAME_NS)
@auth.login_required(app, sio, "game")
async def get_shape_info(sid: str, shape_id: str):
    shape: Shape = Shape.get_by_id(shape_id)
    layer = shape.layer
    if layer is None:
        logger.error("Attempt to get shape info from shape without layer")
        return

    location = layer.floor.location.id

    await _send_game(
        "Shape.Info",
        data=ShapeInfo(position=shape.center, floor=layer.floor.name, location=location),
        room=sid,
    )
