"""Plays one sound file on one HomePod or AirPlay speaker: play.py <id> <address or ""> <volume 0-100> <file.wav>

pyatv's own atvremote can't do this: it sets the volume over a second channel (the remote control one) and waits for
an answer that HomePods don't always send, then gives up before it plays anything. Without that channel, pyatv sends
the volume together with the sound.
"""
import asyncio
import sys

import pyatv
from pyatv.settings import MrpTunnel
from pyatv.storage.memory_storage import MemoryStorage


async def play(identifier: str, address: str, volume: float, file: str) -> None:
    loop = asyncio.get_running_loop()
    storage = MemoryStorage()
    found = await pyatv.scan(loop, identifier=identifier, hosts=[address] if address else None, storage=storage)
    if not found:
        sys.exit("Could not find any speaker with this id")
    settings = await storage.get_settings(found[0])
    settings.protocols.airplay.mrp_tunnel = MrpTunnel.Disable
    speaker = await pyatv.connect(found[0], loop, storage=storage)
    try:
        await speaker.audio.set_volume(volume)
        await speaker.stream.stream_file(file)
    finally:
        await asyncio.gather(*speaker.close())


if __name__ == "__main__":
    asyncio.run(play(sys.argv[1], sys.argv[2], float(sys.argv[3]), sys.argv[4]))
