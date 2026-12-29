from array import array
import asyncio
import io
import time
from unittest.mock import AsyncMock, Mock
import wave

from pyatv.conf import AppleTV, ManualService
from pyatv.const import DeviceModel, OperatingSystem, Protocol
from pyatv.interface import DeviceInfo
import pytest

from custom_components.home_guard import airplay, chime
from custom_components.home_guard.airplay import Order, Player, SpeakerError, decibels

CHIME = Order(("left", "right"), "countdown-bells", 25)
SIREN = Order(("left", "right"), "alarm-mixed", 100)


class Room:
    """Fake speakers. "left" and "right" share their volume, like HomePods in a stereo pair."""

    def __init__(self):
        self.level = -20.0
        self.playing = {}
        self.most = 0
        self.broken = {}
        self.restore_seconds = 0
        self.saved = []  # what was written, with the level at that moment
        self.normal = {}

    async def save(self, volumes):
        self.saved.append((dict(volumes), self.level))

    def player(self):
        return Player(None, self.save, self.normal.get, self.speaker)

    def speaker(self, id, scan):
        room = self

        class Fake(airplay.Speaker):
            async def find(self):
                if err := room.broken.get(id):
                    raise err

            async def volume(self):
                return room.level

            async def play(self, percent, sound):
                self.changed = True
                room.level = decibels(percent)
                room.playing[id] = percent
                try:
                    await asyncio.sleep(0.01 if len(sound) < 1_000_000 else 60)
                finally:
                    del room.playing[id]

            async def restore(self, volume):
                await asyncio.sleep(room.restore_seconds)
                room.level = volume
                self.changed = False

        return Fake(id, scan)


@pytest.fixture
def room(monkeypatch):
    monkeypatch.setattr(airplay, "RETRY_SECONDS", 0.01)
    return Room()


async def until(check):
    async with asyncio.timeout(5):
        while not check():
            await asyncio.sleep(0.005)


async def test_chime_then_siren_then_own_volume(room):
    player = room.player()
    await player.set(CHIME)
    await until(lambda: room.playing == {"left": 25, "right": 25})
    await player.set(SIREN)
    await until(lambda: room.playing == {"left": 100, "right": 100})
    await player.close()
    assert (room.playing, room.level) == ({}, -20.0)


async def test_a_siren_during_the_restore_is_not_turned_down(room):
    player = room.player()
    room.restore_seconds = 0.2
    await player.set(CHIME)
    await until(lambda: len(room.playing) == 2)
    await player.set(None)
    await player.set(SIREN)
    await asyncio.sleep(0.3)
    assert room.level == decibels(100)
    await player.close()
    assert room.level == -20.0


async def test_a_new_alarm_just_after_another_keeps_the_own_volume(room):
    player = room.player()
    await player.set(SIREN)
    await until(lambda: len(room.playing) == 2)
    await player.close()
    room.level = decibels(100)  # what a HomePod still tells for some seconds
    await player.set(SIREN)
    await until(lambda: len(room.playing) == 2)
    await player.close()
    assert room.level == -20.0

    # Somebody changed it in between
    room.level = -12.0
    await player.set(SIREN)
    await until(lambda: len(room.playing) == 2)
    await player.close()
    assert room.level == -12.0


async def test_the_last_order_wins(room):
    player = room.player()
    await asyncio.gather(player.set(CHIME), player.set(SIREN), player.set(None))
    await player.close()
    assert (room.playing, room.level) == ({}, -20.0)


async def test_one_broken_speaker_does_not_stop_the_other(room):
    player = room.player()
    room.broken["left"] = LookupError("gone")
    await player.set(SIREN)
    await until(lambda: room.playing == {"right": 100})
    room.broken.clear()
    await until(lambda: len(room.playing) == 2)
    await player.close()
    assert room.level == -20.0


async def test_test_plays_once(room):
    player = room.player()
    await player.test(CHIME)
    await player.close()
    assert room.level == -20.0


@pytest.mark.parametrize(
    ("err", "said"),
    [(LookupError(), "Not found"), (OSError("status 403"), "Refused"), (OSError("no route"), "did not play")],
)
async def test_test_says_what_is_wrong(room, err, said):
    player = room.player()
    room.broken["right"] = err
    with pytest.raises(SpeakerError, match=said):
        await player.test(CHIME)
    await player.close()


async def test_the_alarm_ends_a_test(room):
    player = room.player()
    room.broken["left"] = None
    real = airplay.test_sound
    try:
        airplay.test_sound = lambda name: bytes(1_000_000)  # a test that lasts
        test = asyncio.create_task(player.test(CHIME))
        await until(lambda: len(room.playing) == 2)
        await player.set(SIREN)
        with pytest.raises(SpeakerError, match="alarm is on"):
            await test
        await until(lambda: room.playing == {"left": 100, "right": 100})
        with pytest.raises(SpeakerError, match="Disarm first"):
            await player.test(CHIME)
    finally:
        airplay.test_sound = real
    await player.close()
    assert room.level == -20.0


@pytest.mark.parametrize("name", chime.GAPS)
def test_a_test_is_three_chimes(name):
    with wave.open(io.BytesIO(airplay.test_sound(f"countdown-{name}"))) as sound:
        rate, samples = sound.getframerate(), array("h", sound.readframes(sound.getnframes()))
    assert len(samples) == 4 * rate
    # Loud at the start of the first three seconds; by the fourth the last one fades away
    peaks = [max(map(abs, samples[s * rate : s * rate + rate // 2])) for s in range(4)]
    assert min(peaks[:3]) > 1000
    assert max(map(abs, samples[-rate // 10 :])) < peaks[2] / 4


def test_every_sound_is_there():
    from custom_components.home_guard.const import ALARM_SOUNDS, COUNTDOWN_SOUNDS

    names = {f"{kind}-{s}" for s in COUNTDOWN_SOUNDS for kind in ("countdown", "notes")} | {f"alarm-{s}" for s in ALARM_SOUNDS}
    assert chime.GAPS.keys() == COUNTDOWN_SOUNDS.keys()
    assert {f.stem for f in airplay.SOUNDS_DIR.glob("*.wav")} == names


async def test_the_volume_comes_back_when_the_speaker_has_a_new_address(monkeypatch):
    """The siren lost the connection just before somebody disarmed."""
    monkeypatch.setattr(airplay.pyatv, "connect", AsyncMock(side_effect=[OSError("gone"), OSError("stop here")]))
    monkeypatch.setattr(airplay.MemoryStorage, "get_settings", AsyncMock())
    scan = AsyncMock(return_value=[Mock()])
    speaker = airplay.Speaker("left", scan)
    speaker.changed = True
    with pytest.raises(TimeoutError):
        await asyncio.wait_for(speaker.restore(-20), 0.8)
    assert scan.await_count == 2


def test_a_speaker_keeps_its_id_whichever_services_answer():
    def device(*protocols, model=DeviceModel.HomePodMini, os=OperatingSystem.TvOS):
        config = AppleTV("10.0.0.1", "Kitchen", device_info=DeviceInfo({DeviceInfo.MODEL: model, DeviceInfo.OPERATING_SYSTEM: os}))
        for protocol in protocols:
            id = "AABBCCDDEEFF" if protocol is Protocol.RAOP else "AA:BB:CC:DD:EE:FF"
            config.add_service(ManualService(id, protocol, 7000, {}))
        return config

    pod = [airplay.FoundSpeaker("AABBCCDDEEFF", "Kitchen", True)]
    assert airplay.speakers_from([device(Protocol.AirPlay, Protocol.RAOP)]) == pod
    assert airplay.speakers_from([device(Protocol.RAOP)]) == pod
    assert airplay.speakers_from([device(Protocol.AirPlay)]) == []
    assert airplay.speakers_from([device(Protocol.RAOP, os=OperatingSystem.MacOS)]) == []


@pytest.mark.parametrize("total", [5, 10, 30, 600])
def test_a_countdown_gets_faster_until_its_end(total):
    pauses = [pause for _, pause in chime.starts(total, total)]
    assert pauses == sorted(pauses, reverse=True)
    assert (pauses[0], pauses[-1]) == (chime.SLOWEST, pytest.approx(chime.FASTEST))


def played(order, now):
    """The length in seconds, the loudest sample, and when the first sound comes."""
    with wave.open(io.BytesIO(airplay.countdown_part(order, now))) as file:
        samples = memoryview(file.readframes(file.getnframes())).cast("h")
        first = next(i for i, x in enumerate(samples) if abs(x) > 500)
        return len(samples) / file.getframerate(), max(map(abs, samples)) / 32767, first / file.getframerate()


@pytest.mark.parametrize("name", chime.GAPS)
def test_a_countdown_starts_at_once_and_stays_soft(name):
    order = Order(("left",), f"countdown-{name}", 25, 30, ends_at=1030)
    for now, seconds in ((1000, 50), (1000.5, 49), (1020, 30), (1035, 20)):
        length, loudest, first = played(order, now)
        assert length == pytest.approx(seconds, abs=1.6)
        assert loudest < 0.7
        assert first < 0.1


def test_a_long_countdown_is_sent_in_parts():
    order = Order(("left",), "countdown-ping", 25, 600, ends_at=1600)
    assert played(order, 1000)[0] == airplay.PART_SECONDS


async def test_a_countdown_plays_on_every_speaker(room):
    player = room.player()
    order = Order(("left", "right"), "countdown-bells", 25, 30, time.time() + 30)
    await player.set(order)
    await until(lambda: room.playing == {"left": 25, "right": 25})
    await player.set(SIREN)
    await until(lambda: room.playing == {"left": 100, "right": 100})
    await player.close()
    assert room.level == -20.0


class Two(Room):
    """Speakers that each have a volume of their own. One that is None here doesn't tell it."""

    def __init__(self, **levels):
        super().__init__()
        self.levels = levels

    def speaker(self, id, scan):
        room, fake = self, super().speaker(id, scan)

        async def volume():
            return None if id in room.silent else room.levels[id]

        async def play(percent, sound):
            fake.changed = True
            room.levels[id] = decibels(percent)
            room.playing[id] = percent
            try:
                await asyncio.sleep(60)
            finally:
                del room.playing[id]

        async def restore(volume):
            if id in room.gone:
                await asyncio.sleep(60)
            room.levels[id] = volume
            fake.changed = False

        fake.volume, fake.play, fake.restore = volume, play, restore
        return fake

    silent = frozenset()
    gone = frozenset()


async def siren(room, player):
    await player.set(SIREN)
    await until(lambda: len(room.playing) == 2)


async def test_a_speaker_that_does_not_tell_its_volume_is_left_alone(room):
    two = Two(left=-20.0, right=-9.0)
    two.silent = {"right"}
    player = two.player()
    await siren(two, player)
    await player.close()
    assert two.levels == {"left": -20.0, "right": decibels(100)}
    assert two.saved[-1][0] == {}


async def test_a_speaker_that_does_not_tell_its_volume_gets_the_one_the_owner_chose(room):
    two = Two(left=-20.0, right=-9.0)
    two.silent = {"right"}
    two.normal = {"left": 90, "right": 40}  # left tells its own, so 90 is not used
    player = two.player()
    await siren(two, player)
    await player.close()
    assert two.levels == {"left": -20.0, "right": decibels(40)}


async def test_the_volume_is_saved_before_it_changes(room):
    player = room.player()
    await siren(room, player)
    assert room.saved[0][1] == -20.0
    assert room.saved[-1][0] == {"left": -20.0, "right": -20.0}
    await player.close()
    assert room.saved[-1][0] == {}


async def test_the_own_volume_survives_a_crash_during_the_siren(room):
    two = Two(left=-20.0, right=-9.0)
    first = two.player()
    await siren(two, first)
    saved = two.saved[-1][0]
    await first._silence()  # the end, without putting anything back
    assert two.levels == {"left": 0, "right": 0}

    # The siren goes on after the restart
    second = two.player()
    second.recover(saved)
    await siren(two, second)
    await second.close()
    assert two.levels == {"left": -20.0, "right": -9.0}

    # Or the alarm is off by then
    two.levels = {"left": 0, "right": 0}
    third = two.player()
    third.recover(saved)
    await third.restore_rest()
    await third._restoring
    assert two.levels == {"left": -20.0, "right": -9.0}
    assert two.saved[-1][0] == {}


async def test_a_speaker_that_was_gone_gets_its_volume_later(room, monkeypatch):
    monkeypatch.setattr(airplay, "RESTORE_SECONDS", 0.05)
    two = Two(left=-20.0, right=-9.0)
    player = two.player()
    await siren(two, player)
    two.gone = {"right"}
    await player.close()
    assert two.levels == {"left": -20.0, "right": 0}
    assert two.saved[-1][0] == {"right": -9.0}
    two.gone = frozenset()
    await player.restore_rest()
    await player._restoring
    assert two.levels == {"left": -20.0, "right": -9.0}


async def test_the_siren_plays_when_the_volume_can_not_be_saved(room):
    room.save = AsyncMock(side_effect=OSError("disk full"))
    player = room.player()
    await siren(room, player)
    await player.close()
    assert room.level == -20.0


async def test_whether_a_speaker_tells_its_volume(room):
    two = Two(left=-20.0, right=-9.0)
    two.silent = {"right"}
    player = two.player()
    assert [await player.tells_volume(i) for i in ("left", "right")] == [True, False]
    two.broken["left"] = OSError("gone")
    assert not await player.tells_volume("left")
