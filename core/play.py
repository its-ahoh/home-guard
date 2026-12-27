"""Plays a sound on HomePods and AirPlay speakers, then puts back the volume they had before.

    play.py '{"speakers": [{"id": "...", "address": "..."}], "volume": 25, "file": "a.wav", "once": false}'

The sound loops until stdin closes. A line {"volume": 100, "file": "b.wav"} on stdin switches to another sound. With
"once" it plays one time, and the exit code says whether that worked.

One run plays on all speakers. HomePods in a stereo pair share their volume, so a second run could take the volume of
the first one's siren for the speaker's own.

pyatv's own atvremote can't do this: it sets the volume over a second channel (the remote control one) and waits for
an answer that HomePods don't always send. Without that channel, the volume goes along with the sound.
"""
import asyncio
import io
import json
import logging
import sys
import wave

import pyatv
from pyatv.const import Protocol
from pyatv.protocols.raop import extract_credentials
from pyatv.settings import MrpTunnel
from pyatv.storage.memory_storage import MemoryStorage
from pyatv.support.http import http_connect
from pyatv.support.rtsp import RtspSession

LOOP_SECONDS = 40
RETRY_SECONDS = 1
# How long the first speaker that is ready waits for the others to read their volume
READ_SECONDS = 1.5
STOP_SECONDS = 8
# For a speaker that doesn't tell its volume
NORMAL_PERCENT = 35


def decibels(percent: float) -> float:
    """AirPlay's volume scale: -30 is the lowest, 0 the loudest."""
    return percent * 0.3 - 30


def looped(file: str, seconds: float) -> bytes:
    """The sound repeated until it is at least this long, as a WAV file."""
    with wave.open(file) as sound:
        params, frames = sound.getparams(), sound.readframes(sound.getnframes())
    out = io.BytesIO()
    with wave.open(out, "wb") as longer:
        longer.setparams(params)
        longer.writeframes(frames * max(1, -int(-seconds * params.framerate // params.nframes)))
    return out.getvalue()


class Speaker:
    def __init__(self, id: str, address: str = "") -> None:
        self.id, self.address = id, address
        self.config = None
        self.storage = MemoryStorage()
        self.before = None  # its own volume, in decibels
        self.changed = False

    async def find(self) -> None:
        if self.config:
            return
        hosts = [self.address] if self.address else None
        found = await pyatv.scan(asyncio.get_running_loop(), identifier=self.id, hosts=hosts, storage=self.storage)
        if not found:
            raise LookupError("Could not find any speaker with this id")
        (await self.storage.get_settings(found[0])).protocols.airplay.mrp_tunnel = MrpTunnel.Disable
        self.config = found[0]

    async def connect(self):
        return await pyatv.connect(self.config, asyncio.get_running_loop(), storage=self.storage)

    async def volume(self):
        """Its volume in decibels, or None when it doesn't tell."""
        service = self.config.get_service(Protocol.RAOP) or self.config.get_service(Protocol.AirPlay)
        connection = await http_connect(str(self.config.address), service.port)
        try:
            info = await RtspSession(connection).info()
        finally:
            connection.close()
        return info.get("initialVolume")

    async def play(self, percent: float, sound: bytes) -> None:
        device = await self.connect()
        try:
            self.changed = True
            await device.audio.set_volume(percent)
            await device.stream.stream_file(io.BytesIO(sound))
        finally:
            await asyncio.gather(*device.close())

    async def restore(self, volume: float) -> None:
        """Sets the volume without a sound. Right after a sound the speaker can refuse once or twice."""
        while self.changed:
            try:
                device = await self.connect()
                try:
                    raop = device.stream.get(Protocol.RAOP)
                    client, context = await raop.playback_manager.setup(raop.core.service)
                    context.credentials = extract_credentials(raop.core.service)
                    try:
                        await client.initialize(raop.core.service.properties)
                        await client.set_volume(volume)
                        self.changed = False
                    finally:
                        await raop.playback_manager.teardown()
                finally:
                    await asyncio.gather(*device.close())
            except Exception:
                await asyncio.sleep(0.5)


class Player:
    def __init__(self, speakers: list) -> None:
        self.speakers = [Speaker(**s) for s in speakers]
        self.unread = {s.id for s in self.speakers}
        self.all_read = asyncio.Event()
        self.level = None  # decibels that this run has set
        self.first = None  # the first volume that was read
        self.tasks = []
        self.turn = 0  # goes up when a sound ends: closing a stream can hide that its task was cancelled

    async def play(self, volume: float, file: str, once: bool = False) -> list:
        """Starts the sound on every speaker, instead of the one that plays now."""
        await self.silence()
        sound = looped(file, 0 if once else LOOP_SECONDS)
        self.tasks = [asyncio.create_task(self.keep_playing(s, volume, sound, once)) for s in self.speakers]
        return self.tasks

    async def keep_playing(self, speaker: Speaker, volume: float, sound: bytes, once: bool) -> None:
        turn = self.turn
        while turn == self.turn:
            try:
                await speaker.find()
                if not speaker.changed:
                    await self.read_volume(speaker)
                self.level = decibels(volume)
                await speaker.play(volume, sound)
                if once:
                    return
            except Exception as err:
                if turn != self.turn:
                    return
                if once:
                    raise
                report(speaker, err)
                await asyncio.sleep(RETRY_SECONDS)

    async def read_volume(self, speaker: Speaker) -> None:
        """Remembers the speaker's own volume. A speaker that can't tell it still has to play the siren."""
        try:
            volume = await asyncio.wait_for(speaker.volume(), READ_SECONDS)
        except Exception as err:
            report(speaker, err)
            volume = None
        if volume is not None and self.level is not None and abs(volume - self.level) < 0.1:
            volume = self.first  # a late one of a stereo pair: this is the sound's volume, not its own
        if volume is not None:
            speaker.before = volume
            if self.first is None:
                self.first = volume
        self.unread.discard(speaker.id)
        if not self.unread:
            self.all_read.set()
        try:
            await asyncio.wait_for(self.all_read.wait(), READ_SECONDS)
        except asyncio.TimeoutError:
            pass

    async def silence(self) -> None:
        self.turn += 1
        for task in self.tasks:
            task.cancel()
        if self.tasks:
            await asyncio.wait(self.tasks, timeout=2)

    async def stop(self) -> None:
        await self.silence()
        # One that didn't tell its volume may be half of a stereo pair, so it gets the volume of another speaker
        other = decibels(NORMAL_PERCENT) if self.first is None else self.first
        restoring = (s.restore(other if s.before is None else s.before) for s in self.speakers)
        try:
            await asyncio.wait_for(asyncio.gather(*restoring), STOP_SECONDS)
        except asyncio.TimeoutError:
            print("Could not put the volume back", file=sys.stderr)


def reason(err: BaseException) -> str:
    err = err.__cause__ or err
    return f"{type(err).__name__}: {err}"


def report(speaker: Speaker, err: BaseException) -> None:
    print(f"{speaker.id}: {reason(err)}", file=sys.stderr, flush=True)


async def main(speakers: list, volume: float, file: str, once: bool = False) -> int:
    loop = asyncio.get_running_loop()
    lines = asyncio.StreamReader()
    await loop.connect_read_pipe(lambda: asyncio.StreamReaderProtocol(lines), sys.stdin)
    player = Player(speakers)
    playing = asyncio.gather(*await player.play(volume, file, once), return_exceptions=True)
    failed = None
    try:
        if once:
            closed = asyncio.create_task(lines.read())
            await asyncio.wait([playing, closed], return_when=asyncio.FIRST_COMPLETED)
            if playing.done():
                failed = next((r for r in playing.result() if isinstance(r, Exception)), None)
        else:
            while line := await lines.readline():
                await player.play(**json.loads(line))
    finally:
        await player.stop()
    if failed:
        print(reason(failed), file=sys.stderr)
    return 1 if failed else 0


if __name__ == "__main__":
    logging.getLogger("pyatv").setLevel(logging.CRITICAL)  # what matters is reported here
    sys.exit(asyncio.run(main(**json.loads(sys.argv[1]))))
