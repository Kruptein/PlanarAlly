from pydantic import Field

from ..helpers import TypeIdModel


class ApiCharacter(TypeIdModel):
    id: int = Field(json_schema_extra={"typeId": "CharacterId"})
    name: str
    shapeId: str = Field(json_schema_extra={"typeId": "GlobalId"})
    assetId: int = Field(json_schema_extra={"typeId": "AssetId"})
    assetHash: str
    width: float
    height: float
    # None when the character is not placed on any map
    locationId: int | None


class CharacterCreate(TypeIdModel):
    shape: str = Field(json_schema_extra={"typeId": "GlobalId"})
