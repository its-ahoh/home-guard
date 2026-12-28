"""Puts the alarm in Apple Home with Home Assistant's own HomeKit Bridge."""

from __future__ import annotations

import base64
import socket
from typing import Any

from homeassistant.config_entries import SOURCE_IMPORT, ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers import entity_registry as er

from .people import Refused

HOMEKIT = "homekit"
FIRST_PORT = 21070


def _entities(hass: HomeAssistant, entry: ConfigEntry) -> dict[str, str]:
    """Entity ids of the alarm and the countdown, by platform."""
    return {e.domain: e.entity_id for e in er.async_entries_for_config_entry(er.async_get(hass), entry.entry_id)}


def _bridge(hass: HomeAssistant, entry: ConfigEntry) -> ConfigEntry | None:
    """The HomeKit Bridge that names our alarm, whoever made it."""
    alarm = _entities(hass, entry).get("alarm_control_panel")
    for bridge in hass.config_entries.async_entries(HOMEKIT, include_ignore=False):
        settings = {**bridge.data, **bridge.options}
        if alarm and alarm in settings.get("filter", {}).get("include_entities", []):
            return bridge
    return None


def status(hass: HomeAssistant, entry: ConfigEntry) -> dict[str, Any]:
    """state: none, starting, waiting (with the code to scan) or paired."""
    if not (bridge := _bridge(hass, entry)):
        return {"state": "none"}
    data = getattr(bridge, "runtime_data", None)
    driver = getattr(getattr(data, "homekit", None), "driver", None)
    if driver is None:
        return {"state": "starting"}
    if driver.state.paired:
        return {"state": "paired"}
    if not (qr := data.pairing_qr):
        return {"state": "starting"}
    image = "data:image/svg+xml;base64," + base64.b64encode(qr).decode()
    return {"state": "waiting", "code": driver.state.pincode.decode(), "qr": image}


def _free_port(taken: set[int]) -> int:
    for port in range(FIRST_PORT, FIRST_PORT + 100):
        with socket.socket() as test:
            try:
                test.bind(("", port))
            except OSError:
                continue
        if port not in taken:
            return port
    raise Refused("No free port for the HomeKit Bridge")


async def set_up(hass: HomeAssistant, entry: ConfigEntry) -> None:
    """Makes a HomeKit Bridge with only the alarm and its countdown."""
    if _bridge(hass, entry):
        return
    ours = _entities(hass, entry)
    bridges = hass.config_entries.async_entries(HOMEKIT)
    port = await hass.async_add_executor_job(_free_port, {b.data.get("port") for b in bridges})
    result = await hass.config_entries.flow.async_init(
        HOMEKIT,
        context={"source": SOURCE_IMPORT},
        data={
            "name": "Home Guard",
            "port": port,
            "mode": "bridge",
            "filter": {
                "include_domains": [],
                "include_entities": sorted(ours.values()),
                "exclude_domains": [],
                "exclude_entities": [],
            },
            "entity_config": {},
        },
    )
    if result["type"] != "create_entry":
        raise Refused("Home Assistant could not start its HomeKit Bridge. Add it in Settings > Devices & services.")


