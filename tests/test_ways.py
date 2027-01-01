"""One speaker that can play in two ways: with AirPlay, and as a media player of Home Assistant."""

from unittest.mock import AsyncMock, patch

from homeassistant.helpers import device_registry as dr
from pyatv.conf import AppleTV, ManualService
from pyatv.const import DeviceModel, OperatingSystem, Protocol
from pyatv.interface import DeviceInfo
import pytest

from custom_components.home_guard import airplay
from custom_components.home_guard.airplay import FoundSpeaker
from custom_components.home_guard.alarm import TRIGGERED
from custom_components.home_guard.people import Refused
from tests.test_page import open_page, owner  # noqa: F401

AIR = "AABBCCDDEE01"
SONOS = "media_player.den"


@pytest.fixture
def guard(entry):
    return entry.runtime_data


@pytest.fixture
def add(hass, entry, device_registry, entity_registry):
    def add(name, mac, device="one", label="Den", features=512 | 4):
        found = device_registry.async_get_or_create(
            config_entry_id=entry.entry_id,
            identifiers={("sonos", device)},
            connections={(dr.CONNECTION_NETWORK_MAC, mac)} if mac else set(),
        )
        made = entity_registry.async_get_or_create(
            "media_player", "sonos", name, suggested_object_id=name, device_id=found.id
        )
        hass.states.async_set(made.entity_id, "idle", {"friendly_name": label, "supported_features": features, "volume_level": 0.3})
        return made.entity_id

    return add


@pytest.fixture
def den(guard, add):
    """A Sonos with AirPlay."""
    guard.speakers[AIR] = FoundSpeaker(AIR, "Den", False)
    assert add("den", "aa:bb:cc:dd:ee:01") == SONOS


def test_a_mac_address_is_the_same_in_every_way_of_writing():
    assert {airplay.mac(t) for t in ("AA:BB:CC:DD:EE:01", "aabbccddee01", "AA-BB-CC-DD-EE-01")} == {"aabbccddee01"}
    assert {airplay.mac(t) for t in (None, "", "00:00:00:00:00:00", "RINCON_123", "a")} == {None}


async def test_it_plays_in_only_one_way(guard, den):
    assert guard.ways() == {AIR: SONOS}
    guard.set_speaker(AIR, True)
    assert {AIR, SONOS} & {*guard.speakers_on()} == {AIR}
    guard.set_speaker_way(AIR, SONOS)
    assert {AIR, SONOS} & {*guard.speakers_on()} == {SONOS}
    # Off and on again keeps the choice
    guard.set_speaker(AIR, False)
    assert not {AIR, SONOS} & {*guard.speakers_on()}
    guard.set_speaker(AIR, True)
    assert {AIR, SONOS} & {*guard.speakers_on()} == {SONOS}
    guard.set_speaker_way(AIR, AIR)
    assert {AIR, SONOS} & {*guard.speakers_on()} == {AIR}


async def test_both_were_on_before_it_was_known_to_be_one(guard, den):
    guard.change_settings(speakers_on=[AIR, SONOS])
    assert {AIR, SONOS} & {*guard.speakers_on()} == {AIR}
    guard.set_speaker(AIR, False)
    assert not {AIR, SONOS} & {*guard.speakers_on()}


async def test_the_way_that_was_on_stays(guard, den):
    guard.change_settings(speakers_on=[SONOS])
    assert guard.way(AIR) == SONOS
    assert SONOS in guard.speakers_on()


async def test_a_homepod_can_have_two_ways_too(guard, den):
    guard.speakers[AIR] = FoundSpeaker(AIR, "Den", True)
    assert AIR in guard.speakers_on()
    guard.set_speaker_way(AIR, SONOS)
    assert {AIR, SONOS} & {*guard.speakers_on()} == {SONOS}
    guard.set_speaker(AIR, False)
    assert not {AIR, SONOS} & {*guard.speakers_on()}


async def test_the_way_can_not_change_during_an_alarm(guard, den):
    guard.set_speaker(AIR, True)
    guard.alarm.snapshot.state = TRIGGERED
    with pytest.raises(Refused, match="Disarm first"):
        guard.set_speaker_way(AIR, SONOS)
    assert AIR in guard.speakers_on()


async def test_test_uses_the_chosen_way(guard, den):
    guard.set_speaker(AIR, True)
    guard.set_speaker_way(AIR, SONOS)
    with patch.object(guard.player, "test", AsyncMock()) as test:
        await guard.test_speaker(AIR)
    assert test.call_args.args[0].speakers == (SONOS,)


async def test_without_a_sure_sign_they_stay_apart(guard, add):
    """Two speakers in one room can have the same name. Taken for one, only one of them would play."""
    guard.speakers[AIR] = FoundSpeaker(AIR, "Den", False)
    add("den", None)
    assert guard.ways() == {}
    guard.change_settings(speakers_on=[AIR, SONOS])
    assert {AIR, SONOS} <= {*guard.speakers_on()}


async def test_the_zones_of_one_device_stay_apart(guard, den, add):
    add("den_zone_2", "aa:bb:cc:dd:ee:01")
    assert guard.ways() == {}


async def test_a_search_remembers_the_address(guard, scan, add):
    """The id of an AirPlay speaker isn't always its address."""
    config = AppleTV(
        "10.0.0.1",
        "Den",
        device_info=DeviceInfo(
            {DeviceInfo.MODEL: DeviceModel.Unknown, DeviceInfo.OPERATING_SYSTEM: OperatingSystem.Unknown, DeviceInfo.MAC: "AA:BB:CC:DD:EE:01"}
        ),
    )
    config.add_service(ManualService("den-id", Protocol.RAOP, 7000, {}))
    add("den", "aa:bb:cc:dd:ee:01")
    scan.return_value = [config]
    await guard.search_speakers()
    assert guard.ways() == {"den-id": SONOS}
    saved = guard._to_save()
    assert saved["macs"] == {"den-id": ["aabbccddee01"]}
    # An older version of Home Guard has to be able to read these
    assert all(s.keys() == {"id", "name", "homepod"} for s in saved["speakers"])


async def test_the_page_lists_it_once(guard, owner, den, add):  # noqa: F811
    guard.speakers["AABBCCDDEE02"] = FoundSpeaker("AABBCCDDEE02", "Bath", False)
    add("bath", None, device="two", label="bath")
    with (
        patch.object(guard, "search_speakers", AsyncMock(return_value={AIR, "AABBCCDDEE02"})),
        patch.object(guard.player, "tells_volume", AsyncMock(side_effect=lambda id: id != SONOS)),
    ):
        views = {s["id"]: s for s in await owner.ask("speakers")}
        assert SONOS not in views
        assert [w["id"] for w in views[AIR]["ways"]] == [AIR, SONOS]
        assert (views[AIR]["on"], views[AIR]["way"], views[AIR]["twin"]) == (False, AIR, False)
        # These only have the same name
        assert views["AABBCCDDEE02"]["twin"] and views["media_player.bath"]["twin"]
        assert views["AABBCCDDEE02"]["ways"] == views["media_player.bath"]["ways"] == []

        await owner.ask("speaker", item=AIR, on=True)
        await owner.ask("speaker/way", item=AIR, way=SONOS)
        await owner.ask("speaker/volume", item=AIR, volume=30)
        view = {s["id"]: s for s in await owner.ask("speakers")}[AIR]
        assert (view["on"], view["way"], view["tellsVolume"], view["normalVolume"]) == (True, SONOS, False, 30)
        assert guard._normal_volume(SONOS) == guard._normal_volume(AIR) == 30
        assert await owner.ask("speaker/way", item=AIR, way="media_player.bath") == "refused"


async def test_only_an_owner_chooses_the_way(open_page, den):  # noqa: F811
    member = await open_page("Sam")
    assert await member.ask("speaker/way", item=AIR, way=SONOS) == "unauthorized"
