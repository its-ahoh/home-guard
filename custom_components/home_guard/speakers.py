"""Plays sounds on speakers that Home Assistant already has as a media player, such as Google Nest or Sonos.

The speaker fetches the sound from Home Assistant, in the same way as a spoken message.
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from dataclasses import dataclass
import io
import logging
import secrets
from typing import Any
import wave

from aiohttp import web

from homeassistant.components.http import HomeAssistantView
from homeassistant.components.media_player import (
    ATTR_MEDIA_CONTENT_ID,
    ATTR_MEDIA_CONTENT_TYPE,
    ATTR_MEDIA_VOLUME_LEVEL,
    DOMAIN as MEDIA_PLAYER,
    MediaPlayerEntityFeature as Feature,
    MediaPlayerState,
    MediaType,
)
from homeassistant.const import (
    ATTR_ENTITY_ID,
    ATTR_SUPPORTED_FEATURES,
    SERVICE_MEDIA_PAUSE,
    SERVICE_MEDIA_STOP,
    SERVICE_TURN_OFF,
    SERVICE_VOLUME_SET,
    STATE_UNAVAILABLE,
)
from homeassistant.core import HomeAssistant, State
from homeassistant.helpers import device_registry as dr, entity_registry as er
from homeassistant.util.hass_dict import HassKey

from .airplay import FoundSpeaker, Speaker, decibels, mac, reason
from .const import DOMAIN

_LOGGER = logging.getLogger(__name__)


@dataclass
class Sound:
    """A sound that a speaker may fetch now."""

    wav: bytes
    fetched: bool = False


# By name. That can't be guessed, as a speaker can't sign in.
SOUNDS: HassKey[dict[str, Sound]] = HassKey(f"{DOMAIN}_sounds")
SOUND_URL = f"/api/{DOMAIN}/sound/{{name}}.wav"

PREFIX = f"{MEDIA_PLAYER}."
# Apple TV and HomePod: those play with AirPlay already
NOT_FROM = ("apple_tv", DOMAIN)
PLAYING = (MediaPlayerState.PLAYING, MediaPlayerState.BUFFERING, MediaPlayerState.ON)

CHECK_SECONDS = 0.2
CALL_SECONDS = 10
START_SECONDS = 15
VOLUME_SECONDS = 3
# A speaker can seem to stop for a moment between what it played before and our sound
ENDED_SECONDS = 2
# How much later than its length a sound may end. After that, one that never says it stopped starts again.
LATE_SECONDS = 5


class SoundView(HomeAssistantView):
    """Gives a speaker its sound."""

    url = SOUND_URL
    name = f"api:{DOMAIN}:sound"
    requires_auth = False

    async def get(self, request: web.Request, name: str) -> web.Response:
        if not (sound := request.app["hass"].data.get(SOUNDS, {}).get(name)):
            return web.Response(status=404)
        sound.fetched = sound.fetched or request.method == "GET"
        return web.Response(body=sound.wav, content_type="audio/wav", headers={"Cache-Control": "no-store"})

    head = get


def is_player(id: str) -> bool:
    return id.startswith(PREFIX)


def _can(state: State, feature: Feature) -> bool:
    return bool(state.attributes.get(ATTR_SUPPORTED_FEATURES, 0) & feature)


def players(hass: HomeAssistant) -> dict[str, FoundSpeaker]:
    """Every media player that can play a sound file.

    Not a group made in Home Assistant: it gives all its speakers one volume and doesn't tell the ones they had. The
    speakers in it can be chosen instead.
    """
    registry = er.async_get(hass)
    found = {}
    for state in hass.states.async_all(MEDIA_PLAYER):
        entry = registry.async_get(state.entity_id)
        if ATTR_ENTITY_ID in state.attributes:  # a group
            continue
        if not _can(state, Feature.PLAY_MEDIA) or (entry and (entry.platform in NOT_FROM or entry.hidden)):
            continue
        found[state.entity_id] = FoundSpeaker(state.entity_id, state.name, False, entry.platform if entry else "")
    return found


def macs(hass: HomeAssistant, id: str) -> set[str]:
    """The MAC addresses of this media player's device. Not every integration tells them."""
    entry = er.async_get(hass).async_get(id)
    device = dr.async_get(hass).async_get(entry.device_id) if entry and entry.device_id else None
    connections = device.connections if device else set()
    return {found for kind, text in connections if kind == dr.CONNECTION_NETWORK_MAC and (found := mac(text))}


class MediaPlayer(Speaker):
    """A media player of Home Assistant. Its id is the entity's."""

    loop_seconds = 300  # starting again takes some seconds, so the siren does that less often

    def __init__(self, hass: HomeAssistant, id: str) -> None:
        super().__init__(id, None)
        self._hass = hass
        self._was_off = False
        self._rested = True  # it is as we found it
        self._raised = False  # it got the volume of a sound since it had its own
        self._late: asyncio.Task[None] | None = None  # waits for a sound that may still start

    def _state(self) -> State:
        state = self._hass.states.get(self.id)
        if state is None or state.state == STATE_UNAVAILABLE:
            raise LookupError("Not available in Home Assistant")
        return state

    async def _call(self, service: str, **data: Any) -> None:
        async with asyncio.timeout(CALL_SECONDS):
            await self._hass.services.async_call(MEDIA_PLAYER, service, {ATTR_ENTITY_ID: self.id, **data}, blocking=True)

    async def _until(self, check: Callable[[], bool], seconds: float) -> bool:
        try:
            async with asyncio.timeout(seconds):
                while not check():
                    await asyncio.sleep(CHECK_SECONDS)
        except TimeoutError:
            return False
        return True

    async def find(self) -> None:
        self._state()

    async def volume(self) -> float | None:
        """In decibels, like the other speakers. Many don't tell it while they are off."""
        level = self._state().attributes.get(ATTR_MEDIA_VOLUME_LEVEL)
        return None if level is None else round(decibels(level * 100), 4)

    async def tells_volume(self) -> bool:
        """One that is off may tell it once it plays. One with a fixed volume keeps it."""
        state = self._state()
        return state.state == MediaPlayerState.OFF or not _can(state, Feature.VOLUME_SET) or await self.volume() is not None

    async def _set_volume(self, percent: float) -> None:
        await self._call(SERVICE_VOLUME_SET, **{ATTR_MEDIA_VOLUME_LEVEL: round(percent / 100, 4)})

    async def play(self, percent: float, sound: bytes) -> None:
        state = self._state()
        late = self._late is not None and not self._late.done()
        if self._late:
            self._late.cancel()
        if self._rested and not late:
            self._was_off = state.state == MediaPlayerState.OFF
        self._rested = False
        if not self.changed:
            self._raised = False
        loud = await self.volume() is not None and _can(state, Feature.VOLUME_SET)
        if loud:
            await self._raise_volume(percent)
        with wave.open(io.BytesIO(sound)) as file:
            seconds = file.getnframes() / file.getframerate()
        name = secrets.token_urlsafe(16)
        sounds = self._hass.data.setdefault(SOUNDS, {})
        mine = sounds[name] = Sound(sound)
        started = False
        try:
            await self._call(
                "play_media",
                **{ATTR_MEDIA_CONTENT_ID: f"media-source://{DOMAIN}/{name}", ATTR_MEDIA_CONTENT_TYPE: MediaType.MUSIC},
            )
            # Its state alone says too little: it may still play music, and a TV is just "on"
            if not await self._until(lambda: self._state().state in PLAYING and mine.fetched, START_SECONDS):
                raise TimeoutError("It did not start")
            started = True
            if not loud:
                await self._turn_up(percent)
            await self._until(self._ended(), seconds + LATE_SECONDS)
        finally:
            del sounds[name]
            # One that did not fetch it yet can't any more
            if mine.fetched and not started:
                self._late = self._hass.async_create_background_task(self._stop_late(), f"Home Guard stops {self.id}")
            await self._stop(started)

    async def _turn_up(self, percent: float) -> None:
        """For a speaker that was off: now that it plays, it tells its own volume. That is saved first."""
        await self._until(lambda: self._state().attributes.get(ATTR_MEDIA_VOLUME_LEVEL) is not None, VOLUME_SECONDS)
        if not _can(self._state(), Feature.VOLUME_SET):
            return
        await self._raise_volume(percent)

    async def _raise_volume(self, percent: float) -> None:
        """Before the first time, its own volume has to be known, also after a crash or a first try that failed."""
        if not self._raised and self.before is None:
            self.before = await self.volume()
            await self.learned()
        self.changed = self._raised = True
        await self._set_volume(percent)

    def _ended(self) -> Callable[[], bool]:
        loop, since = asyncio.get_running_loop(), None

        def check() -> bool:
            nonlocal since
            if self._state().state in PLAYING:
                since = None
            elif since is None:
                since = loop.time()
            return since is not None and loop.time() - since >= ENDED_SECONDS

        return check

    async def _stop_late(self) -> None:
        """A sound that was called off just before it started can still start. Then it has to stop too."""
        try:
            if await self._until(lambda: self._state().state not in PLAYING, CALL_SECONDS) and await self._until(
                lambda: self._state().state in PLAYING, START_SECONDS
            ):
                await self._stop()
                if self._was_off and self._rested and _can(self._state(), Feature.TURN_OFF):
                    await self._call(SERVICE_TURN_OFF)
        except Exception as err:  # noqa: BLE001
            _LOGGER.warning("Could not stop %s: %s", self.id, reason(err))

    async def _stop(self, started: bool = True) -> None:
        """One that did not start is told to stop too, as its state can be behind."""
        try:
            state = self._state()
            if started and state.state not in PLAYING:
                return
            for feature, service in (
                (Feature.STOP, SERVICE_MEDIA_STOP),
                (Feature.PAUSE, SERVICE_MEDIA_PAUSE),
                (Feature.TURN_OFF, SERVICE_TURN_OFF),
            ):
                if _can(state, feature):
                    return await self._call(service)
        except Exception as err:  # noqa: BLE001 - the next sound or the volume still has to go on
            # One that did not start often can't stop either, and that is tried every second
            _LOGGER.log(logging.WARNING if started else logging.DEBUG, "Could not stop %s: %s", self.id, reason(err))

    async def restore(self, volume: float) -> None:
        while self.changed:
            try:
                self._state()
                await self._set_volume((volume + 30) / 0.3)
                self.changed = False
            except Exception as err:  # noqa: BLE001 - whatever it is, the next try may work
                _LOGGER.debug("Speaker %s did not take its volume back: %s", self.id, reason(err))
                await asyncio.sleep(0.5)

    async def rest(self) -> None:
        """Switches it off again if it was off before the sound."""
        if self._rested:
            return
        self._rested = True
        try:
            state = self._state()
            if self._was_off and state.state != MediaPlayerState.OFF and _can(state, Feature.TURN_OFF):
                await self._call(SERVICE_TURN_OFF)
        except Exception as err:  # noqa: BLE001
            _LOGGER.debug("Could not switch %s off again: %s", self.id, reason(err))
