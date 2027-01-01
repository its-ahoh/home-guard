"""What Home Guard's own page can ask. Home Assistant tells which account asks, and every command checks its role."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from functools import wraps
import time
from typing import Any

import probatio

from homeassistant.components import websocket_api
from homeassistant.const import STATE_UNAVAILABLE
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.dispatcher import async_dispatcher_connect
from homeassistant.loader import Integration, async_get_integrations

from . import apple_home, phones
from .airplay import FoundSpeaker
from .alarm import AWAY, HOME, clamp_seconds
from .const import (
    ALARM_SOUNDS,
    CONF_ALARM_SOUND,
    CONF_ALARM_VOLUME,
    CONF_COUNTDOWN_SECONDS,
    CONF_COUNTDOWN_SOUND,
    CONF_COUNTDOWN_VOLUME,
    CONF_HOME_NAME,
    CONF_LEAVE_SECONDS,
    CONF_PHONES_OFF,
    CONF_SPEAKER_VOLUMES,
    COUNTDOWN_SOUNDS,
    DOMAIN,
)
from .guard import SIGNAL_CHANGED, SIGNAL_HISTORY, SIGNAL_STOPPED, Guard
from .people import OWNER, ROLES, Refused, clean_name
from .speakers import is_player, players

type Connection = websocket_api.ActiveConnection
type Handler = Callable[[HomeAssistant, Guard, Connection, dict[str, Any]], Awaitable[Any]]

COMMANDS: list[Any] = []


def command(name: str, fields: dict[Any, Any] | None = None, *, everyone: bool = False) -> Callable[[Handler], Handler]:
    """A command that only owners can use, unless it is for everyone. What it returns is the answer."""

    def decorate(handler: Handler) -> Handler:
        @websocket_api.websocket_command({probatio.Required("type"): f"{DOMAIN}/{name}", **(fields or {})})
        @websocket_api.async_response
        @wraps(handler)
        async def run(hass: HomeAssistant, connection: Connection, msg: dict[str, Any]) -> None:
            try:
                entry = next(iter(hass.config_entries.async_loaded_entries(DOMAIN)), None)
                if entry is None:
                    raise Refused("Home Guard isn't running", "not_running")
                guard: Guard = entry.runtime_data
                if not everyone and (await guard.people.find(connection.user.id))[1] != OWNER:
                    raise Refused("Only an owner can do this", "unauthorized")
                answer = await handler(hass, guard, connection, msg)
            except Refused as err:
                connection.send_error(msg["id"], err.code, str(err))
            else:
                connection.send_result(msg["id"], answer)

        COMMANDS.append(run)
        return handler

    return decorate


def _ms(seconds: float | None) -> int | None:
    return None if seconds is None else round(seconds * 1000)


def _entry(entry: dict[str, Any]) -> dict[str, Any]:
    return {**entry, "at": _ms(entry["at"])}


async def _state(guard: Guard, connection: Connection) -> dict[str, Any]:
    s, settings = guard.alarm.snapshot, guard.settings
    home, away = guard.watched(HOME), guard.watched(AWAY)
    user = connection.user
    _, role = await guard.people.find(user.id)
    ids = sorted({*guard.sensors, *s.open}, key=lambda i: guard.name_of(i).lower())
    return {
        "snapshot": {
            "state": s.state,
            "mode": s.mode,
            "timerEndsAt": _ms(s.ends_at),
            "countdownSeconds": s.countdown_seconds,
            "trippedBy": s.tripped_by,
            "openSensors": s.open,
            "bypassedSensors": s.bypassed,
            "since": _ms(s.since),
        },
        "sensors": [
            {
                "id": i,
                "name": guard.name_of(i),
                "kind": guard.kind(i),
                "place": guard.place(i),
                "home": i in home,
                "away": i in away,
                "available": guard.sensors.get(i, False),
            }
            for i in ids
        ],
        "defaults": {"leaveSeconds": settings[CONF_LEAVE_SECONDS], "countdownSeconds": settings[CONF_COUNTDOWN_SECONDS]},
        "homeName": settings[CONF_HOME_NAME],
        "me": {"id": user.id, "name": user.name, "role": role, "admin": user.is_admin},
        "serverTime": _ms(time.time()),
        "pageVersion": guard.page_version,
    }


@command("subscribe", everyone=True)
async def subscribe(hass: HomeAssistant, guard: Guard, connection: Connection, msg: dict[str, Any]) -> None:
    """Sends { state } now and after every change, { history } for every new line, and { stopped } at the end."""

    def send(message: dict[str, Any]) -> None:
        connection.send_event(msg["id"], message)

    async def send_state() -> None:
        send({"state": await _state(guard, connection)})

    @callback
    def changed() -> None:
        hass.async_create_task(send_state())

    @callback
    def happened(entry: dict[str, Any]) -> None:
        send({"history": _entry(entry)})

    @callback
    def stopped() -> None:
        unsubscribe()
        send({"stopped": True})

    stops = [
        async_dispatcher_connect(hass, SIGNAL_STOPPED, stopped),
        async_dispatcher_connect(hass, SIGNAL_CHANGED, changed),
        async_dispatcher_connect(hass, SIGNAL_HISTORY, happened),
    ]

    @callback
    def unsubscribe() -> None:
        while stops:
            stops.pop()()

    connection.subscriptions[msg["id"]] = unsubscribe
    await send_state()


@command("arm", {probatio.Required("mode"): probatio.In([HOME, AWAY])}, everyone=True)
async def arm(hass: HomeAssistant, guard: Guard, connection: Connection, msg: dict[str, Any]) -> None:
    await guard.arm(msg["mode"], connection.user.id)


@command("disarm", {probatio.Optional("pin"): str}, everyone=True)
async def disarm(hass: HomeAssistant, guard: Guard, connection: Connection, msg: dict[str, Any]) -> None:
    await guard.disarm(connection.user.id, msg.get("pin"))


@command("history", everyone=True)
async def history(hass: HomeAssistant, guard: Guard, connection: Connection, msg: dict[str, Any]) -> list[dict[str, Any]]:
    """Newest first."""
    return [_entry(e) for e in reversed(guard.history[-200:])]


async def _settings(guard: Guard) -> dict[str, Any]:
    st = guard.settings
    return {
        "volumes": {"countdown": st[CONF_COUNTDOWN_VOLUME], "alarm": st[CONF_ALARM_VOLUME]},
        "sounds": {"countdown": st[CONF_COUNTDOWN_SOUND], "alarm": st[CONF_ALARM_SOUND]},
        "soundChoices": {
            "countdown": [{"id": i, "name": n} for i, n in COUNTDOWN_SOUNDS.items()],
            "alarm": [{"id": i, "name": n} for i, n in ALARM_SOUNDS.items()],
        },
        "people": [{"id": u.id, "name": u.name, "role": r, "admin": u.is_admin} for u, r in await guard.people.list()],
        "pins": [{"name": p["name"], "until": _ms(p["until"])} for p in guard.people.pins],
    }


@command("settings")
async def settings(hass: HomeAssistant, guard: Guard, connection: Connection, msg: dict[str, Any]) -> dict[str, Any]:
    return await _settings(guard)


SECONDS = probatio.All(probatio.Coerce(float), clamp_seconds)
# Never 0: a silent siren should be a speaker switched off
VOLUME = probatio.All(int, probatio.Range(min=5, max=100))


@command(
    "settings/update",
    {
        probatio.Optional(CONF_HOME_NAME): str,
        probatio.Optional(CONF_LEAVE_SECONDS): SECONDS,
        probatio.Optional(CONF_COUNTDOWN_SECONDS): SECONDS,
        probatio.Optional(CONF_COUNTDOWN_VOLUME): VOLUME,
        probatio.Optional(CONF_ALARM_VOLUME): VOLUME,
        probatio.Optional(CONF_COUNTDOWN_SOUND): probatio.In(list(COUNTDOWN_SOUNDS)),
        probatio.Optional(CONF_ALARM_SOUND): probatio.In(list(ALARM_SOUNDS)),
    },
)
async def update_settings(hass: HomeAssistant, guard: Guard, connection: Connection, msg: dict[str, Any]) -> dict[str, Any]:
    changes = {k: v for k, v in msg.items() if k not in ("id", "type")}
    if CONF_HOME_NAME in changes:
        changes[CONF_HOME_NAME] = clean_name(changes[CONF_HOME_NAME])
    guard.change_settings(**changes)
    return await _settings(guard)


SWITCH = {probatio.Required("item"): str, probatio.Required("on"): bool}
ITEM = {probatio.Required("item"): str}


@command("sensor", {**SWITCH, probatio.Required("mode"): probatio.In([HOME, AWAY])})
async def sensor(hass: HomeAssistant, guard: Guard, connection: Connection, msg: dict[str, Any]) -> None:
    guard.set_watch(msg["item"], msg["mode"], msg["on"])


@command("speakers")
async def speakers(hass: HomeAssistant, guard: Guard, connection: Connection, msg: dict[str, Any]) -> list[dict[str, Any]]:
    """Searches the network. One that is on but wasn't found is listed too."""
    try:
        found = await guard.search_speakers()
    except Exception as err:
        raise Refused("Could not search for speakers") from err
    found = found | {id for id in players(hass) if (state := hass.states.get(id)) and state.state != STATE_UNAVAILABLE}
    on = guard.speakers_on()
    asked = [id for id in on if id in found]
    tells = dict(zip(asked, await asyncio.gather(*map(guard.player.tells_volume, asked)), strict=True))
    volumes = guard.settings[CONF_SPEAKER_VOLUMES]
    ways = guard.ways()

    def view(s: FoundSpeaker) -> dict[str, Any]:
        way = guard.way(s.id)  # the one that plays, for a speaker that has two
        other = ways.get(s.id)
        return {
            "id": s.id,
            "name": s.name,
            "on": way in on,
            "found": way in found,
            "via": names.get(s.platform, ""),
            "way": way,
            "ways": [{"id": s.id, "name": "AirPlay"}, {"id": other, "name": via(other)}] if other else [],
            # Perhaps the same speaker as another one in the list, but that isn't sure
            "twin": other is None and (s.name.casefold(), not is_player(s.id)) in kinds,
            # Not known for one that is off or wasn't found
            "tellsVolume": tells.get(way),
            "normalVolume": volumes.get(way),
        }

    def via(player: str) -> str:
        return names.get(everything[player].platform, "") or "Home Assistant"

    everything = guard.known_speakers()
    known = sorted((s for s in everything.values() if s.id not in ways.values()), key=lambda s: s.name)
    integrations = await async_get_integrations(hass, {s.platform for s in everything.values() if s.platform})
    names = {domain: i.name for domain, i in integrations.items() if isinstance(i, Integration)}
    listed = [s for s in known if {s.id, ways.get(s.id)} & {*found, *on}]
    kinds = {(s.name.casefold(), is_player(s.id)) for s in listed if s.id not in ways}
    return [view(s) for s in listed]


@command("speaker", SWITCH)
async def speaker(hass: HomeAssistant, guard: Guard, connection: Connection, msg: dict[str, Any]) -> None:
    guard.set_speaker(msg["item"], msg["on"])


@command("speaker/way", {**ITEM, probatio.Required("way"): str})
async def speaker_way(hass: HomeAssistant, guard: Guard, connection: Connection, msg: dict[str, Any]) -> None:
    guard.set_speaker_way(msg["item"], msg["way"])


@command("speaker/volume", {probatio.Required("item"): str, probatio.Required("volume"): probatio.Any(None, VOLUME)})
async def speaker_volume(hass: HomeAssistant, guard: Guard, connection: Connection, msg: dict[str, Any]) -> None:
    guard.set_speaker_volume(msg["item"], msg["volume"])


@command("speaker/test", ITEM)
async def test_speaker(hass: HomeAssistant, guard: Guard, connection: Connection, msg: dict[str, Any]) -> None:
    await guard.test_speaker(msg["item"])


@command("phones")
async def list_phones(hass: HomeAssistant, guard: Guard, connection: Connection, msg: dict[str, Any]) -> list[dict[str, Any]]:
    off = guard.settings[CONF_PHONES_OFF]
    return [{"id": p.id, "name": p.name, "on": p.id not in off} for p in phones.phones(hass)]


def _check_phone(hass: HomeAssistant, id: str) -> None:
    if id not in [p.id for p in phones.phones(hass)]:
        raise Refused("Unknown phone")


@command("phone", SWITCH)
async def phone(hass: HomeAssistant, guard: Guard, connection: Connection, msg: dict[str, Any]) -> None:
    _check_phone(hass, msg["item"])
    guard.set_phone(msg["item"], msg["on"])


@command("phone/test", ITEM)
async def test_phone(hass: HomeAssistant, guard: Guard, connection: Connection, msg: dict[str, Any]) -> None:
    _check_phone(hass, msg["item"])
    try:
        await phones.send(hass, msg["item"], phones.TEST_MESSAGE)
    except TimeoutError as err:
        raise Refused("Home Assistant did not answer") from err
    except Exception as err:
        raise Refused(f"Not sent ({err})") from err


@command(
    "role",
    {probatio.Required("item"): str, probatio.Required("role"): probatio.In(ROLES), probatio.Optional("next_owner"): str},
)
async def role(hass: HomeAssistant, guard: Guard, connection: Connection, msg: dict[str, Any]) -> dict[str, Any]:
    await guard.people.set_role(msg["item"], msg["role"], msg.get("next_owner"))
    return await _settings(guard)


@command(
    "pin/save",
    {
        probatio.Optional("current"): str,
        probatio.Optional("name"): str,
        probatio.Optional("pin"): str,
        # In milliseconds; None: forever
        probatio.Optional("until"): probatio.Any(None, int),
    },
)
async def save_pin(hass: HomeAssistant, guard: Guard, connection: Connection, msg: dict[str, Any]) -> dict[str, Any]:
    changes = {k: msg[k] for k in ("name", "pin", "until") if k in msg}
    if changes.get("until") is not None:
        changes["until"] /= 1000
    await guard.people.save_pin(msg.get("current"), changes)
    return await _settings(guard)


@command("pin/remove", ITEM)
async def remove_pin(hass: HomeAssistant, guard: Guard, connection: Connection, msg: dict[str, Any]) -> dict[str, Any]:
    await guard.people.remove_pin(msg["item"])
    return await _settings(guard)


@command("apple_home")
async def apple_home_status(hass: HomeAssistant, guard: Guard, connection: Connection, msg: dict[str, Any]) -> dict[str, Any]:
    return apple_home.status(hass, guard.entry)


@command("apple_home/setup")
async def apple_home_setup(hass: HomeAssistant, guard: Guard, connection: Connection, msg: dict[str, Any]) -> dict[str, Any]:
    await apple_home.set_up(hass, guard.entry)
    return apple_home.status(hass, guard.entry)
