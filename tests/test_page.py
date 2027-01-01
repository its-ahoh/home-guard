"""What the page can ask, and who may ask it."""

from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from pyatv.conf import AppleTV, ManualService
from pyatv.const import Protocol
import pytest
from pytest_homeassistant_custom_component.common import MockConfigEntry, async_mock_service

from custom_components.home_guard import phones
from custom_components.home_guard.airplay import SpeakerError
from custom_components.home_guard.const import DOMAIN
from homeassistant.core import Context
from homeassistant.exceptions import HomeAssistantError, ServiceValidationError

from .conftest import ALARM, FRONT, door


class Page:
    def __init__(self, ws, user):
        self.ws, self.user = ws, user

    async def ask(self, command, **data):
        """The answer, or the code of what went wrong."""
        await self.ws.send_json_auto_id({"type": f"home_guard/{command}", **data})
        while (msg := await self.ws.receive_json())["type"] != "result":
            pass
        return msg["result"] if msg["success"] else msg["error"]["code"]


@pytest.fixture
async def open_page(hass, entry, hass_ws_client):
    async def open_page(name, admin=False, role=None):
        user = await hass.auth.async_create_user(name, group_ids=["system-admin" if admin else "system-users"])
        if role:
            entry.runtime_data.people.roles[user.id] = role
        token = hass.auth.async_create_access_token(await hass.auth.async_create_refresh_token(user, "http://localhost/"))
        return Page(await hass_ws_client(hass, token), user)

    return open_page


@pytest.fixture
async def owner(open_page):
    return await open_page("Alex", admin=True)


def state(hass):
    return hass.states.get(ALARM).state


async def test_the_page_is_in_the_sidebar(hass, entry, hass_client):
    panel = hass.data["frontend_panels"]["home-guard"]
    assert not panel.require_admin
    client = await hass_client()
    page = await client.get(panel.config["_panel_custom"]["module_url"])
    assert page.status == 200 and "customElements.define('home-guard-panel'" in await page.text()
    assert (await client.get("/home_guard_static/sounds/countdown-bells.wav")).status == 200
    assert await hass.config_entries.async_unload(entry.entry_id)
    assert "home-guard" not in hass.data["frontend_panels"]


async def test_the_page_follows_every_change(hass, entry, owner):
    await owner.ws.send_json_auto_id({"type": "home_guard/subscribe"})
    first = (await owner.ws.receive_json())["event"]["state"]
    assert (await owner.ws.receive_json())["success"]
    assert first["snapshot"]["state"] == "disarmed"
    assert first["sensors"] == [{"id": FRONT, "name": "front_door", "kind": "door", "place": [FRONT, "front_door"], "home": True, "away": True, "available": True}]
    assert (first["me"]["name"], first["me"]["role"], first["homeName"]) == ("Alex", "owner", "")
    assert first["defaults"] == {"leaveSeconds": 20, "countdownSeconds": 10}

    await hass.services.async_call("alarm_control_panel", "alarm_arm_away", {"entity_id": ALARM}, blocking=True)
    events = [(await owner.ws.receive_json())["event"] for _ in range(2)]
    news = {k: v for e in events for k, v in e.items()}
    assert (news["state"]["snapshot"]["state"], news["history"]["event"], news["history"]["mode"]) == ("leaving", "leaving", "away")

    # The page subscribes again when Home Guard starts again
    await hass.config_entries.async_unload(entry.entry_id)
    while not (await owner.ws.receive_json())["event"].get("stopped"):
        pass
    assert await owner.ask("subscribe") == "not_running"


async def test_members_arm_and_disarm_but_change_nothing(hass, entry, owner, open_page):
    sam = await open_page("Sam")
    assert await sam.ask("arm", mode="home") is None
    assert state(hass) == "armed_home"
    assert await sam.ask("disarm") is None
    assert state(hass) == "disarmed"
    assert [(e["event"], e["by"]) for e in await sam.ask("history")] == [("disarmed", "Sam"), ("armed", "Sam")]
    for command, data in {
        "settings": {},
        "settings/update": {"leave_seconds": 0},
        "sensor": {"item": FRONT, "mode": "home", "on": False},
        "speakers": {},
        "speaker": {"item": "pod", "on": False},
        "speaker/volume": {"item": "pod", "volume": 40},
        "speaker/test": {"item": "pod"},
        "phones": {},
        "phone": {"item": "x", "on": False},
        "phone/test": {"item": "x"},
        "role": {"item": sam.user.id, "role": "owner"},
        "pin/save": {"name": "Sam", "pin": "1234"},
        "pin/remove": {"item": "Sam"},
        "apple_home": {},
        "apple_home/setup": {},
    }.items():
        assert await sam.ask(command, **data) == "unauthorized", command


async def test_a_shared_screen_needs_a_pin(hass, entry, owner, open_page):
    wall = await open_page("Wall", role="shared")
    await owner.ask("pin/save", name="Guest", pin="1234")
    await wall.ask("arm", mode="home")
    assert await wall.ask("disarm") == "pin_needed"
    assert await wall.ask("disarm", pin="9999") == "wrong_pin"
    assert state(hass) == "armed_home"
    # Leaving would pause the alarm
    await wall.ask("arm", mode="away")
    assert state(hass) == "armed_away"

    # The same rule for the ordinary card of Home Assistant
    async def card(**data):
        await hass.services.async_call(
            "alarm_control_panel", "alarm_disarm", {"entity_id": ALARM, **data}, blocking=True, context=Context(user_id=wall.user.id)
        )

    with pytest.raises(ServiceValidationError):
        await card()
    await card(code="1234")
    assert state(hass) == "disarmed"
    history = await owner.ask("history")
    assert [e["event"] for e in history] == ["disarmed", "armed", "wrong_pin", "armed"]
    assert history[0]["by"] == "Guest"

    await wall.ask("arm", mode="home")
    assert await wall.ask("disarm", pin="1234") is None
    assert state(hass) == "disarmed"


async def test_settings(hass, entry, owner, played):
    answer = await owner.ask(
        "settings/update",
        home_name=" Maple ",
        leave_seconds=0,
        countdown_seconds=0,
        countdown_sound="harp",
        alarm_sound="wail",
        alarm_volume=60,
    )
    assert (answer["sounds"], answer["volumes"]) == ({"countdown": "harp", "alarm": "wail"}, {"countdown": 25, "alarm": 60})
    assert entry.options["home_name"] == "Maple"
    assert await owner.ask("settings/update", home_name=" ") == "refused"
    assert await owner.ask("settings/update", alarm_volume=0) == "invalid_format"
    assert await owner.ask("settings/update", alarm_sound="nothing") == "invalid_format"

    await owner.ask("sensor", item=FRONT, mode="away", on=False)
    await owner.ask("speaker", item="pod", on=False)
    await owner.ask("speaker", item="tv", on=True)
    await owner.ask("arm", mode="away")
    assert state(hass) == "armed_away"
    assert await owner.ask("sensor", item=FRONT, mode="away", on=True) == "refused"
    door(hass, "on")
    await hass.async_block_till_done()
    assert state(hass) == "armed_away"
    door(hass, "on", "binary_sensor.window", "window")
    await hass.async_block_till_done()
    assert state(hass) == "triggered"
    assert (played().speakers, played().sound, played().volume) == (("tv",), "alarm-wail", 60)


async def test_a_search_takes_what_both_ways_find(entry, owner, scan):
    def device(id, name):
        config = AppleTV("10.0.0.1", name)
        config.add_service(ManualService(id, Protocol.RAOP, 7000, {}))
        return config

    scan.side_effect = [[device("a", "Attic")], [device("a", "Attic"), device("b", "Bath")]]
    assert [s["name"] for s in await owner.ask("speakers")] == ["Attic", "Bath", "Kitchen"]


async def test_speakers(entry, owner):
    assert [(s["name"], s["on"], s["found"]) for s in await owner.ask("speakers")] == [("Kitchen", True, False)]
    assert await owner.ask("speaker", item="nothing", on=True) == "refused"
    with patch.object(entry.runtime_data.player, "test", AsyncMock()) as test:
        assert await owner.ask("speaker/test", item="tv") == "refused"  # it is off
        assert await owner.ask("speaker/test", item="pod") is None
        assert (test.call_args.args[0].speakers, test.call_args.args[0].volume) == (("pod",), 40)
        test.side_effect = SpeakerError("Not reached")
        assert await owner.ask("speaker/test", item="pod") == "refused"


async def test_roles_and_pins(entry, owner, open_page, hass_admin_user):
    entry.runtime_data.people.roles[hass_admin_user.id] = "member"
    sam = await open_page("Sam")
    assert await owner.ask("role", item=owner.user.id, role="member") == "refused"
    answer = await owner.ask("role", item=owner.user.id, role="member", next_owner=sam.user.id)
    assert {p["name"]: p["role"] for p in answer["people"] if p["id"] != hass_admin_user.id} == {"Alex": "member", "Sam": "owner"}
    assert await owner.ask("settings") == "unauthorized"
    answer = await sam.ask("pin/save", name="Guest", pin="1234", until=2_000_000_000_000)
    assert answer["pins"] == [{"name": "Guest", "until": 2_000_000_000_000}]
    answer = await sam.ask("pin/save", current="Guest", name="Visitor", until=None)
    assert answer["pins"] == [{"name": "Visitor", "until": None}]
    assert (await sam.ask("pin/remove", item="Visitor"))["pins"] == []


async def test_everything_is_there_after_a_restart(hass, entry, owner, open_page):
    sam = await open_page("Sam")
    await owner.ask("role", item=sam.user.id, role="shared")
    await owner.ask("pin/save", name="Guest", pin="1234")
    await owner.ask("arm", mode="home")
    await hass.config_entries.async_reload(entry.entry_id)
    await hass.async_block_till_done()
    assert await sam.ask("disarm") == "pin_needed"
    assert await sam.ask("disarm", pin="1234") is None
    assert [e["event"] for e in await sam.ask("history")] == ["disarmed", "armed"]


async def test_removing_home_guard_forgets_everything(hass, entry, owner, hass_storage):
    await owner.ask("arm", mode="home")
    await hass.async_block_till_done()
    await hass.config_entries.async_remove(entry.entry_id)
    await hass.async_block_till_done()
    assert not [key for key in hass_storage if key.startswith(DOMAIN)]


# ---------- phones ----------


def add_phone(hass, name, user, **options):
    MockConfigEntry(domain="mobile_app", data={"device_name": name, "user_id": user.id}).add_to_hass(hass)
    return async_mock_service(hass, "notify", f"mobile_app_{name.lower()}", **options)


async def test_phones_get_the_door_and_a_button(hass, entry, owner, open_page):
    wall = await open_page("Wall", role="shared")
    alex, tablet, off = (add_phone(hass, n, p.user) for n, p in (("Alex", owner), ("Tablet", wall), ("Old", owner)))
    assert await owner.ask("phone", item="mobile_app_old", on=False) is None
    assert [(p["name"], p["on"]) for p in await owner.ask("phones")] == [("Alex", True), ("Old", False), ("Tablet", True)]

    await owner.ask("arm", mode="home")
    door(hass, "on")
    await hass.async_block_till_done(wait_background_tasks=True)
    (message,) = [c.data for c in alex]
    assert message["title"] == "front_door opened"
    assert message["data"]["url"] == message["data"]["clickAction"] == "/home-guard"
    (button,) = message["data"]["actions"]
    assert button["title"] == "Disarm"
    assert "actions" not in tablet[0].data["data"]
    assert off == []

    def press(action, user):
        hass.bus.async_fire("mobile_app_notification_action", {"action": action}, context=Context(user_id=user and user.id))
        return hass.async_block_till_done()

    # An old one, somebody who needs a PIN, and nobody
    await press("HOME_GUARD_DISARM_old", owner.user)
    await press(button["action"], wall.user)
    await press(button["action"], None)
    assert state(hass) == "pending"
    await press(button["action"], owner.user)
    assert state(hass) == "disarmed"
    assert hass.states.get(ALARM).attributes["changed_by"] == "Alex"

    # The same button does nothing in the next alarm
    door(hass, "off")
    await owner.ask("arm", mode="home")
    door(hass, "on")
    await hass.async_block_till_done()
    await press(button["action"], owner.user)
    assert state(hass) == "pending"


async def test_a_phone_that_fails_is_tried_again(hass, entry, owner, monkeypatch):
    monkeypatch.setattr(phones, "RETRY_SECONDS", 0)
    monkeypatch.setattr(phones, "RETRY_AT_MOST", 0)
    calls = []

    async def notify(call):
        calls.append(call)
        if len(calls) < 3:
            raise HomeAssistantError("offline")

    hass.services.async_register("notify", "mobile_app_alex", notify)
    await owner.ask("arm", mode="home")
    door(hass, "on")
    await hass.async_block_till_done(wait_background_tasks=True)
    assert len(calls) == 3


async def test_a_test_message(hass, entry, owner):
    sent = add_phone(hass, "Alex", owner.user)
    assert await owner.ask("phone/test", item="mobile_app_alex") is None
    assert sent[0].data["title"] == "Home Guard test"
    assert await owner.ask("phone/test", item="persistent_notification") == "refused"


# ---------- Apple Home ----------


async def test_apple_home_gets_only_home_guard(hass, entry, owner):
    assert await owner.ask("apple_home") == {"bridge": None}

    async def add(domain, context, data):
        assert (domain, context["source"]) == ("homekit", "import")
        MockConfigEntry(domain="homekit", title="Home Guard:21070", data=data).add_to_hass(hass)
        return {"type": "create_entry"}

    with patch.object(hass.config_entries.flow, "async_init", AsyncMock(side_effect=add)) as init:
        for _ in range(2):
            assert await owner.ask("apple_home/setup") == {"bridge": "Home Guard:21070"}
    assert init.await_count == 1
    chosen = init.call_args.kwargs["data"]["filter"]
    assert chosen["include_domains"] == []
    assert chosen["include_entities"] == [ALARM, "binary_sensor.home_guard_security_countdown"]


async def test_apple_home_leaves_a_bridge_that_takes_every_alarm_alone(hass, entry, owner):
    bridge = MockConfigEntry(
        domain="homekit",
        title="My Bridge",
        data={"filter": {"include_domains": ["alarm_control_panel"]}},
    )
    bridge.add_to_hass(hass)
    # Its insides belong to HomeKit: the code must not come along
    bridge.runtime_data = SimpleNamespace(pairing_qr=b"secret")
    with (
        patch.object(hass.config_entries, "async_reload", AsyncMock()) as reload,
        patch.object(hass.config_entries.flow, "async_init", AsyncMock()) as init,
    ):
        assert await owner.ask("apple_home") == {"bridge": "My Bridge"}
        assert await owner.ask("apple_home/setup") == {"bridge": "My Bridge"}
    assert not reload.called and not init.called


async def test_apple_home_makes_its_own_bridge_when_another_leaves_the_alarm_out(hass, entry, owner):
    MockConfigEntry(domain="homekit", data={"filter": {"include_domains": ["light"]}}).add_to_hass(hass)
    assert await owner.ask("apple_home") == {"bridge": None}


async def test_the_owner_sets_the_volume_of_a_speaker_that_does_not_tell_it(hass, entry, owner):
    guard = entry.runtime_data
    with (
        patch.object(guard, "search_speakers", AsyncMock(return_value={"pod", "tv"})),
        patch.object(guard.player, "tells_volume", AsyncMock(return_value=False)),
    ):
        assert await owner.ask("speaker/volume", item="pod", volume=40) is None
        views = {s["id"]: (s["tellsVolume"], s["normalVolume"]) for s in await owner.ask("speakers")}
    assert views == {"pod": (False, 40), "tv": (None, None)}  # the TV is off
    assert guard._normal_volume("pod") == 40
    assert await owner.ask("speaker/volume", item="pod", volume=None) is None
    assert guard._normal_volume("pod") is None
    assert await owner.ask("speaker/volume", item="nope", volume=40) != 40
    assert await owner.ask("speaker/volume", item="pod", volume=0) == "invalid_format"


async def test_an_open_page_can_tell_that_it_is_old(hass, entry, owner):
    await owner.ws.send_json_auto_id({"type": "home_guard/subscribe"})
    while (msg := await owner.ws.receive_json())["type"] != "event":
        pass
    version = msg["event"]["state"]["pageVersion"]
    assert version
    assert hass.data["frontend_panels"]["home-guard"].config["_panel_custom"]["module_url"].endswith(f"?v={version}")


async def test_a_media_player_can_be_a_speaker(hass, entry, owner):
    nest = "media_player.nest"
    hass.states.async_set(nest, "off", {"friendly_name": "Nest", "supported_features": 512})
    with patch.object(entry.runtime_data, "search_speakers", AsyncMock(return_value={"pod"})):
        assert await owner.ask("speaker", item=nest, on=True) is None
        with patch.object(entry.runtime_data.player, "tells_volume", AsyncMock(return_value=True)):
            views = {s["id"]: s for s in await owner.ask("speakers")}
        assert (views[nest]["name"], views[nest]["on"], views[nest]["found"]) == ("Nest", True, True)
        assert views["pod"]["via"] == ""
        hass.states.async_set(nest, "unavailable")
        views = {s["id"]: s for s in await owner.ask("speakers")}
        assert (views[nest]["on"], views[nest]["found"]) == (True, False)
