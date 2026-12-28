from unittest.mock import AsyncMock, patch

import pytest
from pytest_homeassistant_custom_component.common import MockConfigEntry

from custom_components.home_guard.airplay import FoundSpeaker
from custom_components.home_guard.const import DOMAIN

ALARM = "alarm_control_panel.home_guard"
FRONT = "binary_sensor.front_door"


@pytest.fixture(autouse=True)
def _custom_integrations(enable_custom_integrations):
    """Lets Home Assistant load custom_components/."""


@pytest.fixture(autouse=True)
def scan():
    """No test searches the real network."""
    with (
        patch("custom_components.home_guard.guard.pyatv.scan", AsyncMock(return_value=[])) as scan,
        patch("custom_components.home_guard.guard.zeroconf.async_get_async_instance", AsyncMock()),
        patch("homeassistant.components.zeroconf.async_setup", AsyncMock(return_value=True)),
    ):
        yield scan


def door(hass, state, id=FRONT, device_class="opening"):
    hass.states.async_set(id, state, {"device_class": device_class, "friendly_name": id.split(".")[1]})


@pytest.fixture
def played():
    with patch("custom_components.home_guard.guard.Player.set", AsyncMock()) as played:
        yield lambda: played.call_args.args[0]


@pytest.fixture
async def entry(hass, played):
    door(hass, "off")
    entry = MockConfigEntry(domain=DOMAIN, options={"leave_seconds": 20, "countdown_seconds": 10})
    entry.add_to_hass(hass)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    entry.runtime_data.speakers["pod"] = FoundSpeaker("pod", "Kitchen", True)
    entry.runtime_data.speakers["tv"] = FoundSpeaker("tv", "TV", False)
    return entry
