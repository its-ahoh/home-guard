"""Builds the countdown's sound: a soft chime that comes faster and faster until the time is up.

Only needs Python itself, as sounds/make.py uses it too.
"""

from __future__ import annotations

from array import array
import io
from operator import add
from pathlib import Path
import sys
import wave

SLOWEST = 2.0  # seconds from one chime to the next at the start
FASTEST = 0.4  # and at the end
# A speaker needs some seconds to start, so the fastest pace is reached this much before the end
EARLY = 4.0
NOTE_SECONDS = 1.5  # each note has this much room in its file
FADE_SECONDS = 0.01

# Seconds between the notes of a chime; closer together when there is no time for that
GAPS = {"bells": 0.3, "marimba": 0.18, "harp": 0.14, "ping": 0, "musicbox": 0.16, "clock": 1, "heartbeat": 0.3, "sonar": 0}


def starts(total: float, until: float) -> list[tuple[float, float]]:
    """When each chime starts, and the time to the next one. Goes on at the fastest pace after `total`."""
    ramp = max(total - EARLY, total / 2, 0.001)
    found, at = [], 0.0
    while at < until:
        pause = SLOWEST * (FASTEST / SLOWEST) ** min(1, at / ramp)
        found.append((at, pause))
        at += pause
    return found


def next_start(total: float, at: float) -> float:
    """The first chime from `at` on, so that a sound never begins with a silence."""
    return next(start for start, _ in starts(total, at + SLOWEST + 0.1) if start >= at)


def countdown(notes: Path, gap: float, total: float, begin: float, seconds: float) -> bytes:
    """The part of a countdown of `total` seconds that starts at `begin` and lasts `seconds`, as a WAV file."""
    return _chimes(notes, gap, starts(total, begin + seconds), begin, seconds)


def few(notes: Path, gap: float, count: int) -> bytes:
    """`count` chimes, one each second, to try a speaker. As a WAV file."""
    return _chimes(notes, gap, [(float(at), 1.0) for at in range(count)], 0, count + 1)


def _chimes(notes: Path, gap: float, chimes: list[tuple[float, float]], begin: float, seconds: float) -> bytes:
    with wave.open(str(notes)) as file:
        params, samples = file.getparams(), array("h", file.readframes(file.getnframes()))
    if sys.byteorder == "big":
        samples.byteswap()
    rate, size = params.framerate, int(NOTE_SECONDS * params.framerate)
    count = len(samples) // size
    out = array("h", bytes(2 * int(seconds * rate)))
    fade = int(FADE_SECONDS * rate)
    for number in range(count):
        note = samples[number * size : (number + 1) * size]
        at = [start + number * min(gap, pause / count) for start, pause in chimes]
        for start, following in zip(at, [*at[1:], at[-1] + NOTE_SECONDS]):
            first = round((start - begin) * rate)
            if first < 0:  # cut off, so leave it out
                continue
            # A note stops when it is struck again: many at once would get loud
            length = min(size, round((following - start) * rate), len(out) - first)
            if length <= fade:
                continue
            part = note[:length]
            for i in range(fade):
                part[length - 1 - i] = part[length - 1 - i] * i // fade
            out[first : first + length] = array("h", map(add, out[first : first + length], part))
    if sys.byteorder == "big":
        out.byteswap()
    file = io.BytesIO()
    with wave.open(file, "wb") as wav:
        wav.setparams(params)
        wav.writeframes(out.tobytes())
    return file.getvalue()
