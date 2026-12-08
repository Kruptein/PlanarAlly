from ..api.models.client import Viewport
from ..api.socket.constants import GAME_NS
from ..app import app, sio
from ..db.models.player_room import PlayerRoom
from ..db.models.user import User
from ..logs import logger
from . import State


class GameState(State[PlayerRoom]):
    def __init__(self) -> None:
        super().__init__(GAME_NS)
        self.client_temporaries: dict[str, set[str]] = {}
        self.client_viewports: dict[str, Viewport] = {}
        # Clients that receive the updates of a shape regardless of their active location, by shape uuid
        self.shape_subscribers: dict[str, set[str]] = {}

    def get_user(self, sid: str) -> User:
        return self._sid_map[sid].player

    async def remove_sid(self, sid: str) -> None:
        await self.clear_temporaries(sid)
        if sid in self.client_viewports:
            del self.client_viewports[sid]
        for shape in list(self.shape_subscribers):
            self.unsubscribe(sid, shape)
        super().remove_sid(sid)

    def subscribe(self, sid: str, shape: str) -> None:
        self.shape_subscribers.setdefault(shape, set()).add(sid)

    def unsubscribe(self, sid: str, shape: str) -> None:
        subscribers = self.shape_subscribers.get(shape)
        if subscribers is None:
            return
        subscribers.discard(sid)
        if len(subscribers) == 0:
            del self.shape_subscribers[shape]

    def get_subscribers(self, shape: str) -> set[str]:
        return self.shape_subscribers.get(shape, set())

    async def clear_temporaries(self, sid: str) -> None:
        if sid in self.client_temporaries:
            await sio.emit(
                "Temp.Clear",
                list(self.client_temporaries[sid]),
                namespace=self.namespace,
            )
            if sid in self.client_temporaries:
                del self.client_temporaries[sid]

    def add_temp(self, sid: str, uid: str) -> None:
        if sid not in self.client_temporaries:
            self.client_temporaries[sid] = set()
        self.client_temporaries[sid].add(uid)

    def remove_temp(self, sid: str, uid: str) -> None:
        try:
            self.client_temporaries[sid].remove(uid)
        except KeyError:
            logger.warning(f"Attempt to remove unknown temporary shape {uid} from client {sid}")
            return


game_state = GameState()
app["state"]["game"] = game_state
