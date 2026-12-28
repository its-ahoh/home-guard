"""Alerts on phones and tablets with the Home Assistant app. They name the door, and have a button to disarm."""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from dataclasses import dataclass
import logging
from typing import Any

from homeassistant.core import CoreState, HomeAssistant
from homeassistant.exceptions import HomeAssistantError
from homeassistant.util import slugify

from .const import PANEL_URL

_LOGGER = logging.getLogger(__name__)

PREFIX = "mobile_app_"
RETRY_SECONDS = 3  # then twice as long each time
RETRY_AT_MOST = 60
ANSWER_SECONDS = 10
DISARM_ACTION = "HOME_GUARD_DISARM_"

# The countdown gets through a Focus. The alarm also makes a sound when the phone is muted.
COUNTDOWN = {"ttl": 0, "priority": "high", "push": {"sound": "default", "interruption-level": "time-sensitive"}}
ALARM = {
    "ttl": 0,
    "priority": "high",
    "channel": "alarm_stream",
    "push": {"sound": {"name": "default", "critical": 1, "volume": 1.0}, "interruption-level": "critical"},
}


@dataclass(frozen=True)
class Phone:
    id: str  # its action in Home Assistant: notify.<id>
    name: str
    user_id: str | None


def phones(hass: HomeAssistant) -> list[Phone]:
    """Home Assistant has one notify action for each phone with its app."""
    entries = {slugify(PREFIX + e.data.get("device_name", "")): e for e in hass.config_entries.async_entries("mobile_app")}
    found = []
    for id in hass.services.async_services_for_domain("notify"):
        if id.startswith(PREFIX):
            data = entries[id].data if id in entries else {}
            name = data.get("device_name") or id.removeprefix(PREFIX).replace("_", " ").capitalize()
            found.append(Phone(id, name, data.get("user_id")))
    return sorted(found, key=lambda p: p.name)


def alarm_message(event: str, door: str, seconds: int, incident: str | None) -> dict[str, Any]:
    if event == "countdown":
        title, text, how = f"{door} opened", f"Countdown started. Disarm within {seconds} seconds.", COUNTDOWN
    else:
        title, text, how = f"ALARM: {door} opened", "The alarm is going off.", ALARM
    # iOS opens "url", Android "clickAction". The alarm replaces the message about its countdown.
    page = f"/{PANEL_URL}"
    disarm = {"action": f"{DISARM_ACTION}{incident}", "title": "Disarm", "destructive": True, "authenticationRequired": True}
    return {"title": title, "message": text, "data": {**how, "tag": "home_guard", "url": page, "clickAction": page, "actions": [disarm]}}


TEST_MESSAGE = {"title": "Home Guard test", "message": "Alerts reach this phone.", "data": COUNTDOWN}


def without_button(message: dict[str, Any]) -> dict[str, Any]:
    """For shared screens, which need a PIN."""
    return {**message, "data": {k: v for k, v in message["data"].items() if k != "actions"}}


async def send(hass: HomeAssistant, phone: str, message: dict[str, Any]) -> None:
    async with asyncio.timeout(ANSWER_SECONDS):
        await hass.services.async_call("notify", phone, message, blocking=True)


async def send_all(
    hass: HomeAssistant, targets: Callable[[], dict[str, dict[str, Any]]], wanted: Callable[[], bool]
) -> None:
    """Sends to every phone, and tries again while `wanted` holds. `targets` gives the message for each phone.

    Just after a start, Home Assistant doesn't know its phones yet, so this waits for them.
    """
    done: set[str] = set()
    pause = RETRY_SECONDS

    async def one(id: str, message: dict[str, Any]) -> None:
        try:
            await send(hass, id, message)
        except TimeoutError:
            _LOGGER.warning("%s did not answer", id)  # it may have arrived, so don't send it twice
        except HomeAssistantError as err:
            _LOGGER.warning("Could not send to %s: %s", id, err)
            return
        done.add(id)

    while wanted():
        await asyncio.gather(*(one(id, message) for id, message in targets().items() if id not in done))
        if hass.state is CoreState.running and done >= targets().keys():
            return
        await asyncio.sleep(pause)
        pause = min(RETRY_AT_MOST, pause * 2)
