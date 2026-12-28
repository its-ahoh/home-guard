from datetime import timedelta

import pytest
from pytest_homeassistant_custom_component.common import async_fire_time_changed

from custom_components.home_guard.const import DOMAIN
from homeassistant.core import Context
from homeassistant.exceptions import ServiceValidationError
from homeassistant.util import dt as dt_util

from .conftest import ALARM, FRONT, door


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
    assert hass.states.get(ALARM).attributes["open"] == []
    assert entry.runtime_data.watched("home") == []


async def test_the_countdown_accessory_is_only_on_in_a_countdown(hass, entry):
    countdown = "binary_sensor.home_guard_security_countdown"
    assert hass.states.get(countdown).state == "off"
    await call(hass, "alarm_arm_home")
    door(hass, "on")
    await hass.async_block_till_done()
    assert hass.states.get(countdown).state == "on"
    # It looks like a door in Apple Home, but it isn't one of ours
    assert entry.runtime_data.watched("home") == [FRONT]
    await wait(hass, 11)
    assert hass.states.get(countdown).state == "off"


async def test_a_search_asks_the_network_when_home_assistant_knows_nothing_yet(hass, entry, scan):
    pod = object()
    scan.reset_mock()
    scan.side_effect = [[], [pod]]
    assert await entry.runtime_data._scan(identifier="pod") == [pod]
    assert [("aiozc" in c.kwargs, c.kwargs["identifier"]) for c in scan.call_args_list] == [(True, "pod"), (False, "pod")]


MOTION = "binary_sensor.hall_motion"
SOMEBODY = "binary_sensor.hall_occupancy"


async def move(hass, state, id=MOTION, device_class="motion"):
    door(hass, state, id, device_class)
    await hass.async_block_till_done()


def alarm(hass):
    return hass.states.get(ALARM).state


async def test_movement_only_counts_in_away(hass, entry):
    guard = entry.runtime_data
    await move(hass, "off")
    await move(hass, "off", SOMEBODY, "occupancy")
    assert guard.watched("home") == [FRONT]
    assert guard.watched("away") == [FRONT, MOTION, SOMEBODY]

    await call(hass, "alarm_arm_home")
    await move(hass, "on")
    await move(hass, "on", SOMEBODY, "occupancy")
    assert alarm(hass) == "armed_home"
    await call(hass, "alarm_disarm")

    # Somebody walks out, and the sensors stay on for a while after that
    await call(hass, "alarm_arm_away")
    await wait(hass, 21)
    assert alarm(hass) == "armed_away"
    await move(hass, "off")
    await move(hass, "off", SOMEBODY, "occupancy")
    assert alarm(hass) == "armed_away"
    await move(hass, "on")
    assert alarm(hass) == "pending"
    assert guard.history[-1]["event"] == "countdown"
    assert guard.history[-1]["kind"] == "motion"
    # Movement would flood the history, so only the countdown is in it
    assert not [e for e in guard.history if e["event"].startswith("sensor_")]


async def test_movement_that_began_while_leaving_does_not_start_the_alarm(hass, entry):
    await move(hass, "off")
    await call(hass, "alarm_arm_away")
    await move(hass, "on")
    await wait(hass, 21)
    assert alarm(hass) == "armed_away"
    await move(hass, "off")
    await move(hass, "on")
    assert alarm(hass) == "pending"


async def test_each_mode_has_its_own_sensors(hass, entry):
    guard = entry.runtime_data
    await move(hass, "off")
    guard.set_watch(MOTION, "home", True)
    guard.set_watch(FRONT, "home", False)
    guard.set_watch(MOTION, "away", False)
    await hass.async_block_till_done()
    assert (guard.watched("home"), guard.watched("away")) == ([MOTION], [FRONT])

    await call(hass, "alarm_arm_home")
    door(hass, "on")
    await hass.async_block_till_done()
    assert alarm(hass) == "armed_home"
    await move(hass, "on")
    assert alarm(hass) == "pending"
    await call(hass, "alarm_disarm")
    door(hass, "off")
    await move(hass, "off")

    # The choice and the kind are still known after a restart
    assert await hass.config_entries.async_unload(entry.entry_id)
    hass.states.async_set(MOTION, "unavailable")
    assert await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()
    guard = entry.runtime_data
    assert (guard.watched("home"), guard.kind(MOTION)) == ([MOTION], "motion")

    await call(hass, "alarm_arm_away")
    await wait(hass, 21)
    await move(hass, "on")
    assert alarm(hass) == "armed_away"
    door(hass, "on")
    await hass.async_block_till_done()
    assert alarm(hass) == "pending"


async def test_a_sensor_that_was_switched_off_before_modes_stays_off(hass, entry):
    guard = entry.runtime_data
    guard.change_settings(sensors_off=[FRONT])
    assert guard.watched("home") == guard.watched("away") == []
    guard.set_watch(FRONT, "away", True)
    assert (guard.watched("home"), guard.watched("away")) == ([], [FRONT])


async def test_movement_is_not_an_open_door(hass, entry):
    await move(hass, "on")
    assert hass.states.get(ALARM).attributes["open"] == []
