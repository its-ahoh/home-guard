"""Connects the alarm to Home Assistant: its sensors, the speakers, and the saved state."""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from dataclasses import replace
from datetime import timedelta
import logging
import time
from typing import Any

import pyatv
from pyatv.interface import BaseConfig

from homeassistant.components import zeroconf
from homeassistant.config_entries import ConfigEntry
from homeassistant.const import EVENT_STATE_CHANGED, STATE_OFF, STATE_ON, STATE_UNAVAILABLE
from homeassistant.core import CALLBACK_TYPE, CoreState, Event, HassJob, HomeAssistant, State, callback
from homeassistant.helpers import device_registry as dr, entity_registry as er
from homeassistant.helpers.dispatcher import async_dispatcher_send
from homeassistant.helpers.event import async_track_time_interval
from homeassistant.helpers.start import async_at_started
from homeassistant.helpers.storage import Store

from . import phones
from .airplay import FoundSpeaker, Order, Player, Scan, Speaker, SpeakerError, Volumes, mac, macs_from, speaker_id, speakers_from
from .alarm import ARMED, AWAY, COUNTDOWN, DISARMED, HOME, TRIGGERED, Alarm, AlarmError, Snapshot
from .const import (
    CONF_ALARM_SOUND,
    CONF_ALARM_VOLUME,
    CONF_COUNTDOWN_SECONDS,
    CONF_COUNTDOWN_SOUND,
    CONF_COUNTDOWN_VOLUME,
    CONF_LEAVE_SECONDS,
    CONF_PHONES_OFF,
    CONF_SENSORS_AWAY,
    CONF_SENSORS_HOME,
    CONF_SENSORS_OFF,
    CONF_SPEAKERS_OFF,
    CONF_SPEAKERS_ON,
    CONF_SPEAKER_VOLUMES,
    CONF_SPEAKER_WAYS,
    DEFAULTS,
    DOMAIN,
    DOOR,
    KINDS,
    TEST_LOUDER,
)
from .people import SHARED, People, Refused
from .speakers import MediaPlayer, is_player, macs, players

_LOGGER = logging.getLogger(__name__)

SIGNAL_CHANGED = f"{DOMAIN}_changed"
SIGNAL_HISTORY = f"{DOMAIN}_history"
SIGNAL_STOPPED = f"{DOMAIN}_stopped"
HISTORY_LENGTH = 500
SEARCH_EVERY = timedelta(hours=1)

type HomeGuardConfigEntry = ConfigEntry[Guard]


SENSOR_SETTINGS = {HOME: CONF_SENSORS_HOME, AWAY: CONF_SENSORS_AWAY}


def kind_of(state: State) -> str | None:
    """door, motion or occupancy; None for a sensor that Home Guard has no use for."""
    return KINDS.get(state.attributes.get("device_class", "")) if state.domain == "binary_sensor" else None


class Guard:
    """Everything of Home Guard that runs."""

    def __init__(self, hass: HomeAssistant, entry: HomeGuardConfigEntry) -> None:
        self.hass = hass
        self.entry = entry
        self.alarm = Alarm(Snapshot(), self._changed, self._happened, time.time, self._call_later)
        self.people = People(hass, self._changed)
        self.page_version = ""
        self._stopped = False
        self.history: list[dict[str, Any]] = []  # newest last
        self._history_store: Store[list[dict[str, Any]]] = Store(hass, 1, f"{DOMAIN}.history", private=True)
        # A file of its own: it is written just before a speaker gets another volume
        self._volumes: Store[Volumes] = Store(hass, 1, f"{DOMAIN}.volumes", private=True)
        self.player = Player(self._scan, self._volumes.async_save, self._normal_volume, self._make_speaker)
        self._store: Store[dict[str, Any]] = Store(hass, 1, DOMAIN, private=True)
        # AirPlay speakers seen before, so the siren doesn't have to wait for a search
        self.speakers: dict[str, FoundSpeaker] = {}
        self.macs: dict[str, list[str]] = {}  # of those speakers
        # Whether each sensor responds. One that is gone stays here, as not responding.
        self.sensors: dict[str, bool] = {}
        self.kinds: dict[str, str] = {}

    @property
    def settings(self) -> dict[str, Any]:
        return {**DEFAULTS, **self.entry.options}

    async def start(self) -> None:
        saved = await self._store.async_load() or {}
        self.alarm.snapshot = Snapshot.from_dict(saved.get("alarm", {}))
        self.speakers = {s["id"]: FoundSpeaker(**s) for s in saved.get("speakers", [])}
        self.macs = saved.get("macs", {})
        self.sensors = dict.fromkeys(saved.get("sensors", []), False)
        self.kinds = saved.get("kinds", {})
        self.people.roles = saved.get("roles", {})
        self.people.pins = saved.get("pins", [])
        self.history = await self._history_store.async_load() or []
        if self.history and self.hass.state is not CoreState.running:
            self.log("restarted")
        self.player.recover(await self._volumes.async_load() or {})
        self.alarm.start()

        on_unload = self.entry.async_on_unload
        on_unload(self.hass.bus.async_listen(EVENT_STATE_CHANGED, self._state_changed, event_filter=self._is_sensor_event))
        for state in self.hass.states.async_all("binary_sensor"):
            self._read(state.entity_id, state)
        on_unload(async_at_started(self.hass, self._forget_removed))
        on_unload(self.entry.add_update_listener(self._settings_changed))
        on_unload(
            self.hass.bus.async_listen(EVENT_STATE_CHANGED, self._speaker_is_back, event_filter=self._is_waiting_speaker)
        )
        # Before the stop event: at that event, other integrations let go of their speakers
        on_unload(self.hass.async_add_shutdown_job(HassJob(self.stop)))
        on_unload(self.hass.bus.async_listen("mobile_app_notification_action", self._notification_pressed))
        on_unload(async_track_time_interval(self.hass, self._search_later, SEARCH_EVERY, name="Home Guard speakers"))
        self._search_later()
        self._changed()

    async def stop(self) -> None:
        """Stops the sound, and remembers the state for the next start."""
        self._stopped = True
        self.alarm.stop()
        async_dispatcher_send(self.hass, SIGNAL_STOPPED)
        await self._store.async_save(self._to_save())
        await self._history_store.async_save(self.history)
        await self.player.close()

    # ---------- arming ----------

    async def arm(self, mode: str, user_id: str | None) -> None:
        """`user_id` None: the Home app or an automation."""
        name, role = await self.people.find(user_id) if user_id else (None, None)
        leave = self.settings[CONF_LEAVE_SECONDS]
        if role == SHARED and self.alarm.snapshot.state == ARMED:
            leave = 0  # time to leave would pause the alarm, and that needs a PIN
        try:
            self.alarm.arm(mode, leave, self.settings[CONF_COUNTDOWN_SECONDS], name)
        except AlarmError as err:
            raise Refused(str(err)) from err

    async def disarm(self, user_id: str | None, pin: str | None = None) -> None:
        name, role = await self.people.find(user_id) if user_id else (None, None)
        if role == SHARED:
            if not pin:
                raise Refused("Enter your PIN", "pin_needed")
            try:
                name = await self.people.name_for_pin(pin)
            except Refused as err:
                if err.code == "wrong_pin":
                    self.log("wrong_pin")
                raise
        self.alarm.disarm(name)

    async def _notification_pressed(self, event: Event[Any]) -> None:
        """Somebody pressed Disarm on a phone. An old notification does nothing."""
        s, user_id = self.alarm.snapshot, event.context.user_id
        if not user_id or not s.incident or event.data.get("action") != phones.DISARM_ACTION + s.incident:
            return
        try:
            await self.disarm(user_id)
        except Refused as err:
            _LOGGER.warning("Not disarmed from a notification: %s", err)

    # ---------- history and phones ----------

    @callback
    def log(self, event: str, sensor: str | None = None, **more: Any) -> None:
        entry = {"at": time.time(), "event": event, **more}
        if sensor:
            entry["sensor"] = self.name_of(sensor)
            if (kind := self.kind(sensor)) != DOOR:
                entry["kind"] = kind
        self.history = [*self.history[1 - HISTORY_LENGTH :], entry]
        self._history_store.async_delay_save(lambda: self.history, 1)
        async_dispatcher_send(self.hass, SIGNAL_HISTORY, entry)

    @callback
    def _happened(self, event: str, sensor: str | None) -> None:
        s = self.alarm.snapshot
        more: dict[str, Any] = {}
        if not event.startswith("sensor_"):
            if s.mode:
                more["mode"] = s.mode
            if s.changed_by:
                more["by"] = s.changed_by
        self.log(event, sensor, **more)
        if event in (COUNTDOWN, TRIGGERED):
            self.hass.async_create_background_task(self._alert(event), "Home Guard phone alerts")

    async def _alert(self, event: str) -> None:
        s = self.alarm.snapshot
        incident = s.incident
        what = "A sensor went off"
        if s.tripped_by:
            did = "opened" if self.kind(s.tripped_by) == DOOR else "noticed movement"
            what = f"{self.name_of(s.tripped_by)} {did}"
        message = phones.alarm_message(event, what, s.countdown_seconds, incident)
        shared = {user.id for user, role in await self.people.list() if role == SHARED}

        def targets() -> dict[str, dict[str, Any]]:
            return {
                p.id: phones.without_button(message) if p.user_id in shared else message
                for p in phones.phones(self.hass)
                if p.id not in self.settings[CONF_PHONES_OFF]
            }

        def wanted() -> bool:
            now = self.alarm.snapshot
            return now.state == event and now.incident == incident

        await phones.send_all(self.hass, targets, wanted)

    # ---------- settings ----------

    def change_settings(self, **changes: Any) -> None:
        self.hass.config_entries.async_update_entry(self.entry, options={**self.entry.options, **changes})

    def set_watch(self, sensor: str, mode: str, watch: bool) -> None:
        if sensor not in self.sensors:
            raise Refused("Unknown sensor")
        if self.alarm.snapshot.state != DISARMED:
            raise Refused("Disarm first")
        key = SENSOR_SETTINGS[mode]
        self.change_settings(**{key: {**self.settings[key], sensor: watch}})

    def set_speaker(self, id: str, on: bool) -> None:
        if id not in self.known_speakers():
            raise Refused("Unknown speaker")
        self.change_settings(**self._switched(id, self.way(id) if on else None))

    def set_speaker_way(self, id: str, way: str) -> None:
        """Chooses how a speaker plays that can do it in two ways: with AirPlay or as a media player."""
        if (player := self.ways().get(id)) is None or way not in (id, player):
            raise Refused("Unknown speaker")
        if self.alarm.snapshot.state in (COUNTDOWN, TRIGGERED):
            raise Refused("Disarm first")  # the new way would take the siren's volume for the speaker's own
        others = {s: w for s, w in self.settings[CONF_SPEAKER_WAYS].items() if s != id}
        changes: dict[str, Any] = {CONF_SPEAKER_WAYS: others if way == id else {**others, id: way}}
        if self.way(id) in self.speakers_on():
            changes |= self._switched(id, way)
        self.change_settings(**changes)

    def _switched(self, id: str, way: str | None) -> dict[str, Any]:
        """The settings with only this way of the speaker on. None: it is off."""
        known = self.known_speakers()
        off, on = [*self.settings[CONF_SPEAKERS_OFF]], [*self.settings[CONF_SPEAKERS_ON]]
        for each in self._both(id):
            listed, in_list = (off, each != way) if known[each].homepod else (on, each == way)
            if each in listed:
                listed.remove(each)
            if in_list:
                listed.append(each)
        return {CONF_SPEAKERS_OFF: off, CONF_SPEAKERS_ON: on}

    def set_speaker_volume(self, id: str, volume: int | None) -> None:
        """The normal volume of a speaker that doesn't tell it. None: leave it as the sound left it."""
        if id not in self.known_speakers():
            raise Refused("Unknown speaker")
        both = self._both(id)
        volumes = {s: v for s, v in self.settings[CONF_SPEAKER_VOLUMES].items() if s not in both}
        if volume is not None:
            volumes |= dict.fromkeys(both, volume)
        self.change_settings(**{CONF_SPEAKER_VOLUMES: volumes})

    def _normal_volume(self, id: str) -> int | None:
        return self.settings[CONF_SPEAKER_VOLUMES].get(id)

    def set_phone(self, id: str, on: bool) -> None:
        others = [p for p in self.settings[CONF_PHONES_OFF] if p != id]
        self.change_settings(**{CONF_PHONES_OFF: others if on else [*others, id]})

    # ---------- sensors and speakers ----------

    def name_of(self, sensor: str) -> str:
        state = self.hass.states.get(sensor)
        return state.name if state else sensor

    def kind(self, sensor: str) -> str:
        return self.kinds.get(sensor, DOOR)

    def place(self, sensor: str) -> tuple[str, str]:
        """The device it is part of, as an id and a name. One device can have a door, a motion and an occupancy sensor."""
        registered = er.async_get(self.hass).async_get(sensor)
        device = dr.async_get(self.hass).async_get(registered.device_id) if registered and registered.device_id else None
        name = device and (device.name_by_user or device.name)
        return (device.id, name) if device and name else (sensor, self.name_of(sensor))

    def watched(self, mode: str) -> list[str]:
        """Away takes every sensor. Home leaves out movement, as people and pets are in."""
        settings = self.settings
        chosen, off = settings[SENSOR_SETTINGS[mode]], settings[CONF_SENSORS_OFF]
        return sorted(
            s for s in self.sensors if chosen.get(s, s not in off and (mode == AWAY or self.kind(s) == DOOR))
        )

    def watched_now(self) -> list[str]:
        """Those of the mode in use, or of any mode while disarmed."""
        if mode := self.alarm.snapshot.mode:
            return self.watched(mode)
        return sorted({*self.watched(HOME), *self.watched(AWAY)})

    def not_responding(self) -> list[str]:
        return [s for s in self.watched_now() if not self.sensors[s]]

    def speakers_on(self) -> tuple[str, ...]:
        """HomePods are used unless switched off; other speakers only when switched on."""
        off, on = self.settings[CONF_SPEAKERS_OFF], self.settings[CONF_SPEAKERS_ON]
        chosen = {s.id for s in self.speakers.values() if (s.id not in off if s.homepod else s.id in on)}
        # Just after a start, a media player may not be there yet. The siren tries it again and again.
        chosen.update(filter(is_player, on))
        # Never both ways at once: they would interrupt each other
        return tuple(sorted(chosen - {player for id, player in self.ways().items() if id in chosen}))

    def ways(self) -> dict[str, str]:
        """AirPlay speakers that Home Assistant also has as a media player, with that one's id.

        Only the MAC address tells it for sure. Two speakers in a room can have the same name, and then both have to play.
        """
        found: dict[str, list[str]] = {}
        for player in players(self.hass):
            addresses = macs(self.hass, player)
            same = [id for id in self.speakers if addresses and addresses & {mac(id), *self.macs.get(id, [])}]
            if len(same) == 1:
                found.setdefault(same[0], []).append(player)
        # More than one, such as the zones of an amplifier: nobody knows which one it is
        return {id: same[0] for id, same in found.items() if len(same) == 1}

    def way(self, id: str) -> str:
        """The id with which this speaker plays: its own, or that of its media player."""
        if (player := self.ways().get(id)) is None:
            return id
        on = self.speakers_on()
        if id in on or player in on:
            return player if player in on else id
        return player if self.settings[CONF_SPEAKER_WAYS].get(id) == player else id

    def _both(self, id: str) -> tuple[str, ...]:
        """Every id of this speaker."""
        player = self.ways().get(id)
        return (id, player) if player else (id,)

    def known_speakers(self) -> dict[str, FoundSpeaker]:
        """AirPlay speakers, media players, and chosen media players that are gone."""
        gone = {id: FoundSpeaker(id, id, False) for id in self.settings[CONF_SPEAKERS_ON] if is_player(id)}
        return {**self.speakers, **gone, **players(self.hass)}

    def _make_speaker(self, id: str, scan: Scan) -> Speaker:
        return MediaPlayer(self.hass, id) if is_player(id) else Speaker(id, scan)

    async def test_speaker(self, id: str) -> None:
        """Plays a few chimes, a bit louder than a real countdown."""
        id = self.way(id)
        if id not in self.speakers_on():
            raise Refused("Switch the speaker on first")
        volume = min(100, self.settings[CONF_COUNTDOWN_VOLUME] + TEST_LOUDER)
        try:
            await self.player.test(Order((id,), f"countdown-{self.settings[CONF_COUNTDOWN_SOUND]}", volume))
        except SpeakerError as err:
            raise Refused(str(err)) from err

    async def search_speakers(self) -> set[str]:
        """Returns the ids of the ones that are there now."""
        # Both ways at once: just after a start, Home Assistant may know only some of the speakers
        aiozc = await zeroconf.async_get_async_instance(self.hass)
        known, heard = await asyncio.gather(pyatv.scan(self.hass.loop, aiozc=aiozc), pyatv.scan(self.hass.loop))
        found = [*known, *heard]
        self.player.found(found)
        # A search doesn't always hear what kind of speaker it is, so a HomePod stays a HomePod
        homepods = {s.id for s in self.speakers.values() if s.homepod}
        speakers = {s.id: replace(s, homepod=s.homepod or s.id in homepods) for s in speakers_from(found)}
        addresses = {id: set(self.macs.get(id, [])) for id in speakers}
        for config in found:
            if (id := speaker_id(config)) in addresses:
                addresses[id] |= macs_from(config)
        new_macs = self.macs | {id: sorted(a) for id, a in addresses.items() if a}
        if speakers.items() - self.speakers.items() or new_macs != self.macs:
            self.speakers |= speakers
            self.macs = new_macs
            self._changed()
        return set(speakers)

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
            await self.player.restore_rest()

        self.entry.async_create_background_task(self.hass, search(), "Home Guard speaker search")

    @callback
    def _is_waiting_speaker(self, data: Any) -> bool:
        return data["entity_id"] in self.player.waiting

    @callback
    def _speaker_is_back(self, event: Event[Any]) -> None:
        """After a restart, a media player can come later than the first try to give it its own volume back."""
        old, new = event.data["old_state"], event.data["new_state"]
        if new and new.state != STATE_UNAVAILABLE and (old is None or old.state == STATE_UNAVAILABLE):
            self.entry.async_create_background_task(self.hass, self.player.restore_rest(), "Home Guard speaker is back")

    # ---------- what the sensors say ----------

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
        kind = kind_of(state) if state else None
        if id not in self.sensors and not kind:
            return
        if (registered := er.async_get(self.hass).async_get(id)) and registered.platform == DOMAIN:
            return  # our own countdown looks like a door in Apple Home
        responds = state is not None and state.state in (STATE_ON, STATE_OFF)
        if responds and not kind:  # it became something else, such as a light sensor
            del self.sensors[id]
            self.kinds.pop(id, None)
            self.alarm.forget_sensor(id)
            self._changed()
            return
        changed = self.sensors.get(id) != responds
        self.sensors[id] = responds
        if kind and self.kinds.get(id) != kind:
            self.kinds[id] = kind
            changed = True
        if responds and (id in self.watched(HOME) or id in self.watched(AWAY)):
            mode = self.alarm.snapshot.mode
            self.alarm.sensor_changed(
                id, state.state == STATE_ON, trips=bool(mode) and id in self.watched(mode), log=self.kind(id) == DOOR
            )
        if changed:
            self._changed()

    @callback
    def _forget_removed(self, _hass: HomeAssistant) -> None:
        """Drops sensors that were taken out of Home Assistant while it was off, once everything has started."""
        for id in [s for s in self.sensors if self.hass.states.get(s) is None]:
            del self.sensors[id]
            self.kinds.pop(id, None)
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
            alarm = self.alarm.snapshot
            order = Order(
                self.speakers_on(),
                f"countdown-{settings[CONF_COUNTDOWN_SOUND]}",
                settings[CONF_COUNTDOWN_VOLUME],
                alarm.countdown_seconds,
                alarm.ends_at or 0,
            )
        elif state == TRIGGERED:
            order = Order(self.speakers_on(), f"alarm-{settings[CONF_ALARM_SOUND]}", settings[CONF_ALARM_VOLUME])
        if not self._stopped:  # a sensor that goes away while Home Assistant stops must not start the siren again
            self.hass.async_create_background_task(self.player.set(order), "Home Guard sound")
        async_dispatcher_send(self.hass, SIGNAL_CHANGED)

    async def _settings_changed(self, _hass: HomeAssistant, _entry: ConfigEntry) -> None:
        used = {*self.watched(HOME), *self.watched(AWAY)}
        for id in [*self.sensors]:
            if id in used:
                self._read(id, self.hass.states.get(id))
            else:
                self.alarm.forget_sensor(id)
        self._changed()

    @callback
    def _to_save(self) -> dict[str, Any]:
        return {
            "alarm": self.alarm.snapshot.as_dict(),
            "roles": self.people.roles,
            "pins": self.people.pins,
            "sensors": sorted(self.sensors),
            "kinds": self.kinds,
            "macs": self.macs,
            "speakers": [{"id": s.id, "name": s.name, "homepod": s.homepod} for s in self.speakers.values()],
        }

    @callback
    def _call_later(self, seconds: float, done: Callable[[], None]) -> CALLBACK_TYPE:
        return self.hass.loop.call_later(seconds, done).cancel
