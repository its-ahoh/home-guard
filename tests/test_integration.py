from datetime import timedelta
from unittest.mock import AsyncMock, patch

import pytest
from pytest_homeassistant_custom_component.common import MockConfigEntry, async_fire_time_changed

from custom_components.home_guard.airplay import FoundSpeaker
from custom_components.home_guard.const import DOMAIN
from homeassistant.core import Context
from homeassistant.exceptions import HomeAssistantError, ServiceValidationError
from homeassistant.util import dt as dt_util

ALARM = "alarm_control_panel.home_guard"
FRONT = "binary_sensor.front_door"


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


async def call(hass, service, context=None):
    await hass.services.async_call("alarm_control_panel", service, {"entity_id": ALARM}, blocking=True, context=context)
    await hass.async_block_till_done()


async def wait(hass, seconds):
    """Lets the timers of Home Assistant run out."""
    async_fire_time_changed(hass, dt_util.utcnow() + timedelta(seconds=seconds))
    await hass.async_block_till_done()


def state(hass):
    return hass.states.get(ALARM).state


async def test_setup_from_the_screen(hass):
    result = await hass.config_entries.flow.async_init(DOMAIN, context={"source": "user"})
    assert result["type"] == "form"
    result = await hass.config_entries.flow.async_configure(result["flow_id"], {})
    await hass.async_block_till_done()
    assert result["type"] == "create_entry"
    assert state(hass) == "disarmed"


async def test_the_whole_alarm(hass, entry, played):
    await call(hass, "alarm_arm_away")
    assert state(hass) == "arming"
    await wait(hass, 21)
    assert state(hass) == "armed_away"
    assert played() is None

    door(hass, "on")
    await hass.async_block_till_done()
    assert state(hass) == "pending"
    assert hass.states.get(ALARM).attributes["tripped_by"] == "front_door"
    assert (played().speakers, played().sound, played().volume) == (("pod",), "countdown-bells", 25)
    with pytest.raises(ServiceValidationError):
        await call(hass, "alarm_arm_home")

    await wait(hass, 11)
    assert state(hass) == "triggered"
    assert (played().sound, played().volume) == ("alarm-mixed", 100)

    await call(hass, "alarm_disarm")
    assert state(hass) == "disarmed"
    assert played() is None


async def test_who_did_it(hass, entry, hass_admin_user):
    await call(hass, "alarm_arm_home", Context(user_id=hass_admin_user.id))
    assert hass.states.get(ALARM).attributes["changed_by"] == hass_admin_user.name
    await call(hass, "alarm_disarm")
    assert hass.states.get(ALARM).attributes["changed_by"] is None


async def test_a_sensor_that_stops_responding(hass, entry):
    await call(hass, "alarm_arm_home")
    door(hass, "unavailable")
    await hass.async_block_till_done()
    assert state(hass) == "armed_home"
    assert hass.states.get(ALARM).attributes["not_responding"] == ["front_door"]
    door(hass, "on")
    await hass.async_block_till_done()
    assert state(hass) == "pending"


async def test_new_doors_count_and_other_sensors_do_not(hass, entry):
    await call(hass, "alarm_arm_home")
    door(hass, "on", "binary_sensor.hall", "motion")
    await hass.async_block_till_done()
    assert state(hass) == "armed_home"
    door(hass, "on", "binary_sensor.window", "window")
    await hass.async_block_till_done()
    assert state(hass) == "pending"


async def test_after_a_restart_a_door_opened_meanwhile_counts(hass, entry, played):
    await call(hass, "alarm_arm_home")
    assert await hass.config_entries.async_unload(entry.entry_id)
    door(hass, "unavailable")
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    assert state(hass) == "armed_home"
    door(hass, "on")
    await hass.async_block_till_done()
    assert state(hass) == "pending"

    # The siren starts again too
    await wait(hass, 11)
    assert await hass.config_entries.async_unload(entry.entry_id)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    assert state(hass) == "triggered"
    assert (played().sound, played().speakers) == ("alarm-mixed", ("pod",))


async def test_a_removed_sensor_is_forgotten_at_the_next_start(hass, entry):
    door(hass, "on")
    await hass.async_block_till_done()
    assert await hass.config_entries.async_unload(entry.entry_id)
    hass.states.async_remove(FRONT)
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    attributes = hass.states.get(ALARM).attributes
    assert (attributes["open"], attributes["watched"]) == ([], [])


async def test_settings(hass, entry, played):
    await call(hass, "alarm_arm_home")
    result = await hass.config_entries.options.async_init(entry.entry_id)
    assert (result["type"], result["reason"]) == ("abort", "disarm_first")
    await call(hass, "alarm_disarm")

    result = await hass.config_entries.options.async_init(entry.entry_id)
    result = await hass.config_entries.options.async_configure(
        result["flow_id"],
        {
            "leave_seconds": 0,
            "countdown_seconds": 0,
            "sensors_off": [FRONT],
            "speakers": ["tv"],
            "countdown_sound": "harp",
            "countdown_volume": 30,
            "alarm_sound": "wail",
            "alarm_volume": 60,
        },
    )
    assert result["type"] == "create_entry"
    await hass.async_block_till_done()

    await call(hass, "alarm_arm_away")
    assert state(hass) == "armed_away"
    door(hass, "on")
    await hass.async_block_till_done()
    assert state(hass) == "armed_away"
    door(hass, "on", "binary_sensor.window", "window")
    await hass.async_block_till_done()
    assert state(hass) == "triggered"
    assert (played().speakers, played().sound, played().volume) == (("tv",), "alarm-wail", 60)


async def test_the_test_button_says_when_there_is_no_speaker(hass, entry):
    entry.runtime_data.speakers.clear()
    with pytest.raises(HomeAssistantError, match="No speaker"):
        await hass.services.async_call(
            "button", "press", {"entity_id": "button.home_guard_test_speakers"}, blocking=True
        )


async def test_a_search_asks_the_network_when_home_assistant_knows_nothing_yet(hass, entry, scan):
    pod = object()
    scan.reset_mock()
    scan.side_effect = [[], [pod]]
    assert await entry.runtime_data._scan(identifier="pod") == [pod]
    assert [("aiozc" in c.kwargs, c.kwargs["identifier"]) for c in scan.call_args_list] == [(True, "pod"), (False, "pod")]
