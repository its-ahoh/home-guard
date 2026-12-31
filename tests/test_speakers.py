"""Speakers that Home Assistant has as a media player."""

import asyncio
import io
import wave

from homeassistant.components import media_source
from homeassistant.components.media_player import MediaPlayerEntityFeature as Feature
from homeassistant.exceptions import HomeAssistantError
import pytest

from custom_components.home_guard import speakers
from custom_components.home_guard.airplay import Order, Player, SpeakerError
from custom_components.home_guard.guard import Guard

NEST = "media_player.nest"
CAN = Feature.PLAY_MEDIA | Feature.VOLUME_SET | Feature.STOP | Feature.TURN_OFF
SIREN = Order((NEST,), "alarm-mixed", 100)
TEST = Order((NEST,), "countdown-bells", 80)
REAL_SET = Player.set


class Nest:
    """Like a Cast speaker: off when it does nothing, and then it doesn't tell its volume."""

    def __init__(self, hass, level=0.35, state="off", can=CAN):
        self.hass, self.level, self.can = hass, level, can
        self.calls, self.fetched = [], []
        self.plays = True
        self.show(state)
        for name in ("play_media", "volume_set", "media_stop", "turn_off"):
            hass.services.async_register("media_player", name, self.called)

    def show(self, state):
        self.state = state
        told = {} if state in ("off", "unavailable") else {"volume_level": self.level}
        self.hass.states.async_set(NEST, state, {"friendly_name": "Nest", "supported_features": int(self.can), **told})

    async def called(self, call):
        self.calls.append(call.service)
        if call.service == "play_media":
            media = await media_source.async_resolve_media(self.hass, call.data["media_content_id"], NEST)
            assert media.mime_type == "audio/wav"
            self.fetched.append(media.url)
            if self.plays:
                self.show("playing")
        elif call.service == "volume_set":
            self.level = call.data["volume_level"]
            self.show(self.state)
        else:
            self.show("idle" if call.service == "media_stop" else "off")


@pytest.fixture(autouse=True)
def quick(monkeypatch):
    monkeypatch.setattr(speakers, "CHECK_SECONDS", 0.005)
    monkeypatch.setattr(speakers, "ENDED_SECONDS", 0.02)
    monkeypatch.setattr(speakers, "START_SECONDS", 0.3)
    monkeypatch.setattr("custom_components.home_guard.airplay.RETRY_SECONDS", 0.01)


@pytest.fixture
def guard(hass, entry) -> Guard:
    return entry.runtime_data


@pytest.fixture
def player(guard):
    """The real one: `entry` keeps the alarm from playing by itself."""

    class Real(Player):
        set = REAL_SET

    return Real(guard._scan, guard._volumes.async_save, guard._normal_volume, guard._make_speaker)


async def until(check):
    async with asyncio.timeout(5):
        while not check():
            await asyncio.sleep(0.005)


async def test_a_speaker_that_was_off_gets_everything_back(hass, guard, player):
    nest = Nest(hass)
    saved = []
    save = player._save

    async def saving(volumes):
        saved.append((dict(volumes), nest.level))
        await save(volumes)

    player._save = saving
    await player.set(SIREN)
    await until(lambda: nest.level == 1)
    # It told its volume only while playing. That was saved before it got louder.
    assert ({NEST: -19.5}, 0.35) in saved
    await player.close()
    assert (nest.level, nest.state) == (0.35, "off")
    assert await guard._volumes.async_load() == {}


async def test_one_that_was_on_stays_on_and_is_loud_from_the_start(hass, player):
    nest = Nest(hass, state="idle")
    await player.set(SIREN)
    await until(lambda: nest.state == "playing")
    assert nest.calls[:2] == ["volume_set", "play_media"]
    await player.close()
    assert (nest.level, nest.state) == (0.35, "idle")


async def test_the_siren_starts_again_when_somebody_stops_the_speaker(hass, player):
    nest = Nest(hass)
    await player.set(SIREN)
    await until(lambda: nest.level == 1)
    nest.show("idle")
    await until(lambda: nest.calls.count("play_media") == 2)
    await player.close()
    assert nest.level == 0.35


async def test_the_volume_comes_back_after_a_crash(hass, player):
    nest = Nest(hass, level=1)
    player.recover({NEST: -19.5})
    await player.restore_rest()
    await player._restoring
    assert nest.level == 0.35


async def test_one_with_a_fixed_volume_keeps_it(hass, player):
    nest = Nest(hass, can=CAN & ~Feature.VOLUME_SET)
    await player.set(SIREN)
    await until(lambda: nest.state == "playing")
    await asyncio.sleep(0.05)
    await player.close()
    assert "volume_set" not in nest.calls


async def test_a_test_ends_and_says_what_is_wrong(hass, player):
    nest = Nest(hass)
    test = asyncio.create_task(player.test(TEST))
    await until(lambda: nest.level == 0.8)
    nest.show("idle")
    await test
    await player.close()
    assert nest.calls.count("play_media") == 1

    nest.plays = False
    with pytest.raises(SpeakerError, match="did not start"):
        await player.test(TEST)
    nest.show("unavailable")
    with pytest.raises(SpeakerError, match="Not found"):
        await player.test(TEST)
    await player.close()


async def test_a_broken_speaker_does_not_stop_the_others(hass, player):
    nest = Nest(hass)
    await player.set(Order(("media_player.gone", NEST), "alarm-mixed", 100))
    await until(lambda: nest.level == 1)
    await player.close()


async def test_only_the_speaker_can_fetch_the_sound(hass, player, hass_client_no_auth):
    nest = Nest(hass)
    client = await hass_client_no_auth()
    await player.set(SIREN)
    await until(lambda: nest.fetched)
    answer = await client.get(nest.fetched[0])
    assert (answer.status, answer.content_type) == (200, "audio/wav")
    with wave.open(io.BytesIO(await answer.read())) as sound:
        assert sound.getnframes() / sound.getframerate() >= 300
    assert (await client.head(nest.fetched[0])).status == 200
    assert (await client.get("/api/home_guard/sound/guess.wav")).status == 404
    await player.close()
    assert (await client.get(nest.fetched[0])).status == 404


async def test_the_media_browser_lists_the_sounds(hass, entry, hass_client_no_auth):
    folder = await media_source.async_browse_media(hass, "media-source://home_guard")
    assert len(folder.children) == 16
    client = await hass_client_no_auth()
    for child in folder.children:
        media = await media_source.async_resolve_media(hass, child.media_content_id, None)
        assert (await client.get(media.url)).status == 200
    with pytest.raises(HomeAssistantError):
        await media_source.async_resolve_media(hass, "media-source://home_guard/nope", None)


async def test_which_media_players_can_be_chosen(hass, entry, guard, entity_registry):
    Nest(hass)
    hass.states.async_set("media_player.radio", "off", {"supported_features": int(Feature.VOLUME_SET)})
    homepod = entity_registry.async_get_or_create("media_player", "apple_tv", "1", suggested_object_id="homepod")
    hass.states.async_set(homepod.entity_id, "idle", {"supported_features": int(CAN)})
    assert speakers.players(hass).keys() == {NEST}
    assert NEST not in guard.speakers_on()  # only when somebody chooses it
    guard.set_speaker(NEST, True)
    assert NEST in guard.speakers_on()
    hass.states.async_remove(NEST)
    assert NEST in guard.speakers_on()  # it may come back
    guard.set_speaker(NEST, False)
    assert NEST not in guard.speakers_on()
    assert NEST not in guard.known_speakers()
