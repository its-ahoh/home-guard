"""Connects the alarm to Home Assistant: its doors and windows, the speakers, and the saved state."""

from __future__ import annotations

from collections.abc import Callable
from datetime import timedelta
import logging
import time
from typing import Any

import pyatv
from pyatv.interface import BaseConfig

from homeassistant.components import zeroconf
from homeassistant.config_entries import ConfigEntry
from homeassistant.const import EVENT_HOMEASSISTANT_STOP, EVENT_STATE_CHANGED, STATE_OFF, STATE_ON
from homeassistant.core import CALLBACK_TYPE, Event, HomeAssistant, State, callback
from homeassistant.helpers.dispatcher import async_dispatcher_send
from homeassistant.helpers.event import async_track_time_interval
from homeassistant.helpers.start import async_at_started
from homeassistant.helpers.storage import Store

from .airplay import FoundSpeaker, Order, Player, speakers_from
from .alarm import AWAY, COUNTDOWN, TRIGGERED, Alarm, Snapshot
from .const import (
    CONF_ALARM_SOUND,
    CONF_ALARM_VOLUME,
    CONF_COUNTDOWN_SECONDS,
    CONF_COUNTDOWN_SOUND,
    CONF_COUNTDOWN_VOLUME,
    CONF_LEAVE_SECONDS,
    CONF_SENSORS_OFF,
    CONF_SPEAKERS_OFF,
    CONF_SPEAKERS_ON,
    DEFAULTS,
    DOMAIN,
    DOOR_CLASSES,
    TEST_LOUDER,
)

_LOGGER = logging.getLogger(__name__)

SIGNAL_CHANGED = f"{DOMAIN}_changed"
SEARCH_EVERY = timedelta(hours=1)

type HomeGuardConfigEntry = ConfigEntry[Guard]


def is_door(state: State) -> bool:
    return state.domain == "binary_sensor" and state.attributes.get("device_class") in DOOR_CLASSES


class Guard:
    """Everything of Home Guard that runs."""

    def __init__(self, hass: HomeAssistant, entry: HomeGuardConfigEntry) -> None:
        self.hass = hass
        self.entry = entry
        self.alarm = Alarm(Snapshot(), self._changed, time.time, self._call_later)
        self.player = Player(self._scan)
        self._store: Store[dict[str, Any]] = Store(hass, 1, DOMAIN, private=True)
        # Speakers seen before, so the siren doesn't have to wait for a search
        self.speakers: dict[str, FoundSpeaker] = {}
        # Doors and windows, and whether each one responds. One that is gone stays here, as not responding.
        self.sensors: dict[str, bool] = {}

    @property
    def settings(self) -> dict[str, Any]:
        return {**DEFAULTS, **self.entry.options}

    async def start(self) -> None:
        saved = await self._store.async_load() or {}
        self.alarm.snapshot = Snapshot.from_dict(saved.get("alarm", {}))
        self.speakers = {s["id"]: FoundSpeaker(**s) for s in saved.get("speakers", [])}
        self.sensors = dict.fromkeys(saved.get("sensors", []), False)
        self.alarm.start()

        on_unload = self.entry.async_on_unload
        on_unload(self.hass.bus.async_listen(EVENT_STATE_CHANGED, self._state_changed, event_filter=self._is_sensor_event))
        for state in self.hass.states.async_all("binary_sensor"):
            self._read(state.entity_id, state)
        on_unload(async_at_started(self.hass, self._forget_removed))
        on_unload(self.entry.add_update_listener(self._settings_changed))
        on_unload(self.hass.bus.async_listen_once(EVENT_HOMEASSISTANT_STOP, self._home_assistant_stops))
        on_unload(async_track_time_interval(self.hass, self._search_later, SEARCH_EVERY, name="Home Guard speakers"))
        self._search_later()
        self._changed()

    async def stop(self) -> None:
        """Stops the sound, and remembers the state for the next start."""
        self.alarm.stop()
        await self._store.async_save(self._to_save())
        await self.player.close()

    def arm(self, mode: str, by: str | None) -> None:
        leave = self.settings[CONF_LEAVE_SECONDS] if mode == AWAY else 0
        self.alarm.arm(mode, leave, self.settings[CONF_COUNTDOWN_SECONDS], by)

    def name_of(self, sensor: str) -> str:
        state = self.hass.states.get(sensor)
        return state.name if state else sensor

    def watched(self) -> list[str]:
        off = self.settings[CONF_SENSORS_OFF]
        return sorted(s for s in self.sensors if s not in off)

    def not_responding(self) -> list[str]:
        return [s for s in self.watched() if not self.sensors[s]]

    def speakers_on(self) -> tuple[str, ...]:
        """HomePods are used unless switched off; other speakers only when switched on."""
        off, on = self.settings[CONF_SPEAKERS_OFF], self.settings[CONF_SPEAKERS_ON]
        return tuple(sorted(s.id for s in self.speakers.values() if (s.id not in off if s.homepod else s.id in on)))

    async def test_speakers(self) -> None:
        """Plays the chime once, a bit louder than in a countdown."""
        volume = min(100, self.settings[CONF_COUNTDOWN_VOLUME] + TEST_LOUDER)
        await self.player.test(Order(self.speakers_on(), f"countdown-{self.settings[CONF_COUNTDOWN_SOUND]}", volume))

    async def search_speakers(self) -> None:
        found = await self._scan()
        self.player.found(found)
        for speaker in speakers_from(found):
            self.speakers[speaker.id] = speaker
        self._changed()

    async def _scan(self, **options: Any) -> list[BaseConfig]:
        """Home Assistant knows the network already, except just after its start. Then this asks the network itself."""
        aiozc = await zeroconf.async_get_async_instance(self.hass)
        found = await pyatv.scan(self.hass.loop, aiozc=aiozc, **options)
        return found or await pyatv.scan(self.hass.loop, **options)

    @callback
    def _search_later(self, _now: Any = None) -> None:
        async def search() -> None:
            try:
                await self.search_speakers()
            except Exception:
                _LOGGER.exception("Could not search for speakers")

        self.entry.async_create_background_task(self.hass, search(), "Home Guard speaker search")

    # ---------- doors and windows ----------

    @callback
    def _is_sensor_event(self, data: Any) -> bool:
        return data["entity_id"].startswith("binary_sensor.")

    @callback
    def _state_changed(self, event: Event[Any]) -> None:
        self._read(event.data["entity_id"], event.data["new_state"])

    @callback
    def _read(self, id: str, state: State | None) -> None:
        """A sensor that stops responding keeps its last state: it neither starts the alarm nor counts as closed.

        If it comes back open while armed, that starts the countdown.
        """
        if id not in self.sensors and not (state and is_door(state)):
            return
        responds = state is not None and state.state in (STATE_ON, STATE_OFF)
        if responds and not is_door(state):  # it became something else, such as a motion sensor
            del self.sensors[id]
            self.alarm.forget_sensor(id)
            self._changed()
            return
        changed = self.sensors.get(id) != responds
        self.sensors[id] = responds
        if responds and id not in self.settings[CONF_SENSORS_OFF]:
            self.alarm.sensor_changed(id, state.state == STATE_ON)
        if changed:
            self._changed()

    @callback
    def _forget_removed(self, _hass: HomeAssistant) -> None:
        """Drops sensors that were taken out of Home Assistant while it was off, once everything has started."""
        for id in [s for s in self.sensors if self.hass.states.get(s) is None]:
            del self.sensors[id]
            self.alarm.forget_sensor(id)
        for id in [*self.alarm.snapshot.open]:
            if id not in self.sensors:
                self.alarm.forget_sensor(id)
        self._changed()

    # ---------- after a change ----------

    @callback
    def _changed(self) -> None:
        """Saves the state, sets the right sound and tells the entities."""
        self._store.async_delay_save(self._to_save, 0)
        settings, state = self.settings, self.alarm.snapshot.state
        order = None
        if state == COUNTDOWN:
            order = Order(self.speakers_on(), f"countdown-{settings[CONF_COUNTDOWN_SOUND]}", settings[CONF_COUNTDOWN_VOLUME])
        elif state == TRIGGERED:
            order = Order(self.speakers_on(), f"alarm-{settings[CONF_ALARM_SOUND]}", settings[CONF_ALARM_VOLUME])
        self.hass.async_create_background_task(self.player.set(order), "Home Guard sound")
        async_dispatcher_send(self.hass, SIGNAL_CHANGED)

    async def _settings_changed(self, _hass: HomeAssistant, _entry: ConfigEntry) -> None:
        for id in self.settings[CONF_SENSORS_OFF]:
            self.alarm.forget_sensor(id)
        for id in self.watched():
            self._read(id, self.hass.states.get(id))
        self._changed()

    async def _home_assistant_stops(self, _event: Event) -> None:
        await self.stop()

    @callback
    def _to_save(self) -> dict[str, Any]:
        return {
            "alarm": self.alarm.snapshot.as_dict(),
            "sensors": sorted(self.sensors),
            "speakers": [{"id": s.id, "name": s.name, "homepod": s.homepod} for s in self.speakers.values()],
        }

    @callback
    def _call_later(self, seconds: float, done: Callable[[], None]) -> CALLBACK_TYPE:
        return self.hass.loop.call_later(seconds, done).cancel
