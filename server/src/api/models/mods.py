import re
from typing import Any

from pydantic import BaseModel, Field, field_validator, model_validator

# A namespace and a name, e.g. "planarally.srd-5-1".
# Tags end up in folder names, urls and compendium refs (`tag/id`), so no slashes or other separators.
MOD_TAG = re.compile(r"^[a-z0-9]+(-[a-z0-9]+)*\.[a-z0-9]+(-[a-z0-9]+)*$")
MOD_TAG_MAX_LENGTH = 64
MOD_VERSION = re.compile(r"^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$")
# Versions of the mod.toml format this server understands
SUPPORTED_MANIFEST_VERSIONS = (2,)


class CoreModMeta(BaseModel):
    tag: str
    name: str
    version: str
    author: str
    shortDescription: str
    description: str
    # npm style range of @planarally/mod-api versions the mod works with, checked by the client
    modApi: str | None = None


class ApiModMeta(CoreModMeta):
    # Mod tag to an npm style version range, checked by the client
    dependencies: dict[str, str]
    hash: str
    hasCss: bool
    # True when this mod is served from a server-owner dev directory rather than an upload.
    dev: bool
    # Changes whenever a dev mod's files change, so clients can bypass the module cache.
    reloadToken: str = ""
    # Absolute module URL when a Vite dev server is serving this mod.
    devServer: str | None = None


class ModToml(BaseModel):
    manifestVersion: int
    mod: CoreModMeta
    dependencies: dict[str, str] = Field(default_factory=dict)

    # Checked before the fields, as a manifest in another format can fail on any of them
    @model_validator(mode="before")
    @classmethod
    def check_manifest_version(cls, data: Any) -> Any:
        version = data.get("manifestVersion") if isinstance(data, dict) else None
        if version not in SUPPORTED_MANIFEST_VERSIONS:
            supported = ", ".join(str(v) for v in SUPPORTED_MANIFEST_VERSIONS)
            found = "no manifestVersion" if version is None else f"manifestVersion {version}"
            raise ValueError(
                f"mod.toml has {found}, this PlanarAlly supports {supported}. Update the mod or PlanarAlly"
            )
        return data

    @field_validator("dependencies")
    @classmethod
    def check_dependencies(cls, dependencies: dict[str, str]) -> dict[str, str]:
        for tag in dependencies:
            if not MOD_TAG.fullmatch(tag):
                raise ValueError(f"dependency '{tag}' is not a valid mod tag")
        return dependencies

    @field_validator("mod")
    @classmethod
    def check_identity(cls, mod: CoreModMeta) -> CoreModMeta:
        if len(mod.tag) > MOD_TAG_MAX_LENGTH or not MOD_TAG.fullmatch(mod.tag):
            raise ValueError(
                f"tag '{mod.tag}' must be a namespace and a name separated by a dot, e.g. 'your-name.your-mod', "
                f"using lowercase letters, digits and dashes (at most {MOD_TAG_MAX_LENGTH} characters)"
            )
        if not MOD_VERSION.fullmatch(mod.version):
            raise ValueError(f"version '{mod.version}' must be a semantic version, e.g. '1.0.0'")
        return mod


class ApiRoomMod(ApiModMeta):
    enabled: bool
    # Loaded even when its requirements are not met
    forced: bool


class ApiModLink(BaseModel):
    tag: str
    version: str
    hash: str


class ApiModEnabled(ApiModLink):
    enabled: bool


class ApiModForced(ApiModLink):
    forced: bool


class ApiModReplace(BaseModel):
    mod: ApiModMeta
    previous: list[ApiModLink]


class ApiDevModsUpdate(BaseModel):
    mods: list[ApiModMeta]
    force: bool = False


class ApiDevModsActiveState(BaseModel):
    disabled: list[str]
    forced: list[str]
