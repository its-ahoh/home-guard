"""Plays sounds on HomePods and AirPlay speakers with pyatv, then puts back the volume they had before.

pyatv's own remote control can't do this: it sets the volume over a second channel and waits for an answer that
HomePods don't always send. Without that channel, the volume goes along with the sound.
"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable, Collection, Iterable, Mapping
from dataclasses import dataclass
import io
import logging
from pathlib import Path
import re
import time
from typing import Any
import wave

import pyatv
from pyatv.const import OperatingSystem, Protocol
from pyatv.interface import BaseConfig
from pyatv.protocols.raop import extract_credentials
from pyatv.settings import MrpTunnel
from pyatv.storage.memory_storage import MemoryStorage
from pyatv.support.http import http_connect
from pyatv.support.rtsp import RtspSession

from . import chime

_LOGGER = logging.getLogger(__name__)

SOUNDS_DIR = Path(__file__).parent / "sounds"

# A countdown is sent in parts of at most this long, and goes on for a while in case the siren is late
PART_SECONDS = 120
EXTRA_SECONDS = 20
RETRY_SECONDS = 1
# How long the first speaker that is ready waits for the others to read their volume
READ_SECONDS = 3
SILENCE_SECONDS = 2
RESTORE_SECONDS = 8
# A HomePod can still tell the sound's volume some seconds after it got its own back
SETTLE_SECONDS = 30
TEST_SECONDS = 30
TEST_CHIMES = 2

# Finds speakers: all of them, or the one with this id
type Scan = Callable[..., Awaitable[list[BaseConfig]]]
# The speakers whose volume we changed, with their own volume in decibels. None: it doesn't tell.
type Volumes = dict[str, float | None]


@dataclass(frozen=True)
class Order:
    """What to play, and where."""

    speakers: tuple[str, ...]
    sound: str
    volume: int
    # For a countdown: its length, and when it ends in seconds since 1970
    seconds: float = 0
    ends_at: float = 0


@dataclass(frozen=True)
class FoundSpeaker:
    id: str
    name: str
    homepod: bool
    platform: str = ""  # for a media player: the integration it comes from


class SpeakerError(Exception):
    """A test that failed, with a message for the person."""


def speaker_id(config: BaseConfig) -> str | None:
    """The id of RAOP, which every speaker here has. `config.identifier` depends on which services answered the search."""
    raop = config.get_service(Protocol.RAOP)
    return raop.identifier if raop else None


def mac(text: str | None) -> str | None:
    """A MAC address in one way of writing, or None when it isn't one."""
    digits = re.sub("[:-]", "", text or "").lower()
    return digits if re.fullmatch("[0-9a-f]{12}", digits) and int(digits, 16) else None


def macs_from(config: BaseConfig) -> set[str]:
    """What tells that this is the same speaker as one that Home Assistant has in another way."""
    texts = (speaker_id(config), config.device_info.mac)
    return {found for text in texts if (found := mac(text))}


def speakers_from(found: Iterable[BaseConfig]) -> list[FoundSpeaker]:
    """Leaves out Macs, and TVs that can't play a sound file (no RAOP)."""
    speakers = [
        FoundSpeaker(id, c.name, c.device_info.model_str.startswith("HomePod"))
        for c in found
        if (id := speaker_id(c)) and c.device_info.operating_system != OperatingSystem.MacOS
    ]
    return sorted(speakers, key=lambda s: s.name)


def decibels(percent: float) -> float:
    """AirPlay's volume scale: -30 is the lowest, 0 the loudest."""
    return percent * 0.3 - 30


def looped(file: Path, seconds: float) -> bytes:
    """The sound repeated until it is at least this long, as a WAV file."""
    with wave.open(str(file)) as sound:
        params, frames = sound.getparams(), sound.readframes(sound.getnframes())
    out = io.BytesIO()
    with wave.open(out, "wb") as longer:
        longer.setparams(params)
        longer.writeframes(frames * max(1, -int(-seconds * params.framerate // params.nframes)))
    return out.getvalue()


def test_sound(name: str) -> bytes:
    """A few chimes of this countdown, as a WAV file. Enough to hear that a speaker works."""
    name = name.removeprefix("countdown-")
    return chime.few(SOUNDS_DIR / f"notes-{name}.wav", chime.GAPS[name], TEST_CHIMES)


def countdown_part(order: Order, now: float) -> bytes:
    """What is left of the countdown, as a WAV file. It comes faster and faster."""
    name = order.sound.removeprefix("countdown-")
    begin = chime.next_start(order.seconds, min(order.seconds, max(0, order.seconds - (order.ends_at - now))))
    seconds = min(PART_SECONDS, order.seconds - begin + EXTRA_SECONDS)
    return chime.countdown(SOUNDS_DIR / f"notes-{name}.wav", chime.GAPS[name], order.seconds, begin, seconds)


async def _nothing() -> None:
    pass


class Speaker:
    """One HomePod or AirPlay speaker."""

    loop_seconds = 40  # the siren is sent in parts of this length

    def __init__(self, id: str, scan: Scan | None) -> None:
        self.id = id
        self._scan = scan
        self.config: BaseConfig | None = None  # its address and services, from the last search
        self._storage = MemoryStorage()
        self.before: float | None = None  # its own volume, in decibels. None: not known
        self.changed = False
        # Saves `before`, for a speaker that finds it out only while it plays
        self.learned: Callable[[], Awaitable[None]] = _nothing

    async def find(self) -> None:
        if self.config:
            return
        found = await self._scan(identifier=self.id, storage=self._storage)
        if not found:
            raise LookupError("Not found on the network")
        self.config = found[0]

    async def _connect(self) -> Any:
        await self.find()
        assert self.config
        (await self._storage.get_settings(self.config)).protocols.airplay.mrp_tunnel = MrpTunnel.Disable
        try:
            return await pyatv.connect(self.config, asyncio.get_running_loop(), storage=self._storage)
        except Exception:
            self.config = None  # it may have a new address, so the next try looks for it again
            raise

    async def volume(self) -> float | None:
        """Its volume in decibels, or None when it doesn't tell."""
        assert self.config
        service = self.config.get_service(Protocol.RAOP) or self.config.get_service(Protocol.AirPlay)
        connection = await http_connect(str(self.config.address), service.port)
        try:
            info = await RtspSession(connection).info()
        finally:
            connection.close()
        return info.get("initialVolume")

    async def tells_volume(self) -> bool:
        return await self.volume() is not None

    async def play(self, percent: float, sound: bytes) -> None:
        device = await self._connect()
        try:
            self.changed = True
            _LOGGER.debug("Speaker %s starts at %s%%", self.id, percent)
            await device.audio.set_volume(percent)
            await device.stream.stream_file(io.BytesIO(sound))
        finally:
            await asyncio.gather(*device.close())

    async def restore(self, volume: float) -> None:
        """Sets the volume without a sound. Right after a sound the speaker can refuse once or twice."""
        while self.changed:
            try:
                device = await self._connect()
                try:
                    raop = device.stream.get(Protocol.RAOP)
                    client, context = await raop.playback_manager.setup(raop.core.service)
                    context.credentials = extract_credentials(raop.core.service)
                    try:
                        await client.initialize(raop.core.service.properties)
                        await client.set_volume(volume)
                        self.changed = False
                        _LOGGER.debug("Speaker %s has its volume back: %s dB", self.id, volume)
                    finally:
                        await raop.playback_manager.teardown()
                finally:
                    await asyncio.gather(*device.close())
            except Exception as err:  # noqa: BLE001 - whatever it is, the next try may work
                _LOGGER.debug("Speaker %s did not take its volume back: %s", self.id, reason(err))
                await asyncio.sleep(0.5)

    async def rest(self) -> None:
        """After the last sound, when its volume is back."""


class Player:
    """Plays one sound at a time, on several speakers.

    There is only one Player. HomePods in a stereo pair share their volume, so a second one could take the volume of
    the first one's siren for the speaker's own.
    """

    def __init__(
        self,
        scan: Scan,
        save: Callable[[Volumes], Awaitable[None]],
        normal: Callable[[str], int | None],
        make_speaker: Callable[[str, Scan], Speaker] = Speaker,
    ) -> None:
        """`save` keeps the volumes for `recover`. `normal` is what the owner chose, in percent."""
        self._scan = scan
        self._save = save
        self._normal = normal
        self._kept: Volumes = {}
        self._make_speaker = make_speaker
        self._speakers: dict[str, Speaker] = {}
        self._wanted: Order | None = None
        self._playing: Order | None = None
        self._lock = asyncio.Lock()
        self._test_lock = asyncio.Lock()
        self._tasks: list[asyncio.Task[None]] = []
        self._restoring: asyncio.Task[None] | None = None
        self._turn = 0  # goes up when a sound ends: closing a stream can hide that its task was cancelled
        self._unread: set[str] = set()
        self._all_read = asyncio.Event()
        self._level: float | None = None  # decibels set by us
        self._restored_at = -float(SETTLE_SECONDS)

    def found(self, configs: Iterable[BaseConfig]) -> None:
        """Remembers where speakers are, so that a sound doesn't have to wait for a search."""
        for config in configs:
            if id := speaker_id(config):
                self._speaker(id).config = config

    def _speaker(self, id: str) -> Speaker:
        if id not in self._speakers:
            speaker = self._speakers[id] = self._make_speaker(id, self._scan)

            async def learned() -> None:
                await self._keep({**self._kept, id: speaker.before})

            speaker.learned = learned
        return self._speakers[id]

    def recover(self, volumes: Mapping[str, float | None]) -> None:
        """Takes over the volumes that were saved before Home Assistant stopped without putting them back."""
        for id, volume in volumes.items():
            speaker = self._speaker(id)
            speaker.before, speaker.changed = volume, True
        self._kept = dict(volumes)

    @property
    def waiting(self) -> Collection[str]:
        """Speakers that don't have their own volume back."""
        return self._kept.keys()

    async def restore_rest(self) -> None:
        """Tries again for speakers that still don't have their own volume back."""
        async with self._lock:
            busy = self._restoring and not self._restoring.done()
            if not (self._wanted or self._playing or self._tasks or busy) and self._kept:
                self._restore()

    async def tells_volume(self, id: str) -> bool:
        speaker = self._speaker(id)
        try:
            async with asyncio.timeout(READ_SECONDS):
                await speaker.find()
                return await speaker.tells_volume()
        except Exception as err:  # noqa: BLE001
            _LOGGER.debug("Speaker %s does not tell its volume: %s", id, reason(err))
            return False

    async def set(self, order: Order | None) -> None:
        """Repeats this sound from now on, instead of the one that plays now. None: silence."""
        self._wanted = order
        async with self._lock:
            if self._wanted == self._playing:  # another call was faster, or nothing changed
                return
            self._playing = self._wanted
            if self._wanted and self._wanted.speakers:
                await self._play(self._wanted, once=False)
            else:
                await self._silence()
                self._restore()

    async def test(self, order: Order) -> None:
        """Plays a few chimes of a countdown on every speaker. Raises SpeakerError when one of them fails."""
        async with self._test_lock:
            async with self._lock:
                if self._wanted:
                    raise SpeakerError("Disarm first")
                tasks = await self._play(order, once=True)
            _, late = await asyncio.wait(tasks, timeout=TEST_SECONDS)
            async with self._lock:
                if self._wanted:
                    raise SpeakerError("The alarm is on")
                await self._silence()
                self._restore()
        if late:
            raise SpeakerError(f"No answer in {TEST_SECONDS} seconds")
        for task in tasks:
            if not task.cancelled() and (err := task.exception()):
                raise SpeakerError(problem(err)) from err

    async def close(self) -> None:
        """Stops the sound and waits until the speakers have their own volume back."""
        await self.set(None)
        if self._restoring:
            await asyncio.wait([self._restoring])

    async def _play(self, order: Order, once: bool) -> list[asyncio.Task[None]]:
        if self._restoring and not self._restoring.done():
            self._restoring.cancel()
            await asyncio.wait([self._restoring], timeout=SILENCE_SECONDS)
        await self._silence()
        settled = asyncio.get_running_loop().time() - self._restored_at >= SETTLE_SECONDS
        if settled:
            for speaker in self._speakers.values():
                if not speaker.changed:
                    speaker.before = None
            if not any(s.changed for s in self._speakers.values()):
                self._level = None
        speakers = [self._speaker(id) for id in order.speakers]
        self._unread = {s.id for s in speakers if not s.changed}
        self._all_read = asyncio.Event()
        loop = asyncio.get_running_loop()
        sounds: dict[float, bytes] = {}
        for seconds in {s.loop_seconds for s in speakers}:
            if once:
                sounds[seconds] = await loop.run_in_executor(None, test_sound, order.sound)
            elif not order.ends_at:
                sounds[seconds] = await loop.run_in_executor(None, looped, SOUNDS_DIR / f"{order.sound}.wav", seconds)
        self._tasks = [
            asyncio.create_task(self._keep_playing(s, order, sounds.get(s.loop_seconds), once)) for s in speakers
        ]
        return self._tasks

    async def _keep_playing(self, speaker: Speaker, order: Order, sound: bytes | None, once: bool) -> None:
        """Without a `sound` it is a countdown, which depends on the time that is left."""
        turn, said = self._turn, ""
        while turn == self._turn:
            try:
                await speaker.find()
                if not speaker.changed:
                    await self._read_volume(speaker)
                    await self._keep({**self._kept, speaker.id: speaker.before})
                part = sound or await asyncio.get_running_loop().run_in_executor(None, countdown_part, order, time.time())
                self._level = decibels(order.volume)
                await speaker.play(order.volume, part)
                if once:
                    return
            except Exception as err:
                if turn != self._turn:
                    return
                if once:
                    raise
                if said != (said := reason(err)):  # once, not every second
                    _LOGGER.warning("Speaker %s: %s", speaker.id, said)
                await asyncio.sleep(RETRY_SECONDS)

    async def _read_volume(self, speaker: Speaker) -> None:
        """Remembers the speaker's own volume. A speaker that can't tell it still has to play the siren."""
        try:
            volume = await asyncio.wait_for(speaker.volume(), READ_SECONDS)
        except Exception as err:  # noqa: BLE001
            _LOGGER.debug("Speaker %s does not tell its volume: %s", speaker.id, reason(err))
            volume = None
        _LOGGER.debug("Speaker %s is at %s dB", speaker.id, volume)
        if volume is not None and self._level is not None and abs(volume - self._level) < 0.1:
            # This is the sound's volume, not its own: a new alarm just after another, or a late one of a stereo pair.
            # The other one of the pair puts the volume of both back.
            volume = speaker.before
        speaker.before = volume
        self._unread.discard(speaker.id)
        if not self._unread:
            self._all_read.set()
        try:
            await asyncio.wait_for(self._all_read.wait(), READ_SECONDS)
        except TimeoutError:
            pass

    async def _keep(self, volumes: Volumes) -> None:
        """Saves the volumes before a speaker gets another one. If that fails, the siren still has to play."""
        if volumes == self._kept:
            return
        self._kept = volumes
        try:
            await self._save(volumes)
        except Exception:
            _LOGGER.exception("Could not save the volume of the speakers")

    async def _silence(self) -> None:
        self._turn += 1
        for task in self._tasks:
            task.cancel()
        if self._tasks:
            await asyncio.wait(self._tasks, timeout=SILENCE_SECONDS)
        self._tasks = []

    def _restore(self) -> None:
        self._restoring = asyncio.create_task(self._restore_all())

    async def _restore_all(self) -> None:
        """Each speaker gets back exactly the volume it had. One that didn't tell it gets the one the owner chose."""
        restoring = []
        for speaker in self._speakers.values():
            if not speaker.changed:
                continue
            volume = speaker.before
            if volume is None and (percent := self._normal(speaker.id)) is not None:
                volume = decibels(percent)
            if volume is None:
                speaker.changed = False  # nobody knows it, so it stays as it is
            else:
                restoring.append(speaker.restore(volume))
        try:
            await asyncio.wait_for(asyncio.gather(*restoring), RESTORE_SECONDS)
        except TimeoutError:
            _LOGGER.warning("Could not put the volume of the speakers back yet")
        self._restored_at = asyncio.get_running_loop().time()
        await asyncio.gather(*(s.rest() for s in self._speakers.values()))
        await self._keep({s.id: s.before for s in self._speakers.values() if s.changed})


def reason(err: BaseException) -> str:
    err = err.__cause__ or err
    return f"{type(err).__name__}: {err}"


def problem(err: BaseException) -> str:
    """Why a test failed, for the person."""
    if isinstance(err, LookupError):
        return "Not found on the network"
    text = reason(err)
    if any(word in text.lower() for word in ("authenticat", "credentials", "password", "forbidden", "401", "403", "470")):
        return "Refused. In the Home app: Home Settings > Speakers & TV > Anyone On the Same Network"
    return f"It did not play ({text[:120]})"
