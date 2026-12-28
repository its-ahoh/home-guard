"""Makes the plugin's sounds: python3 sounds/make.py (needs numpy). A siren's file is one loop, which gets repeated."""
import importlib.util
import pathlib
import wave

import numpy as np

PLUGIN = pathlib.Path(__file__).parents[1] / "custom_components/home_guard"
SOUNDS = PLUGIN / "sounds"
PREVIEW_SECONDS = 12

# Loaded by itself, as the plugin needs Home Assistant
spec = importlib.util.spec_from_file_location("chime", PLUGIN / "chime.py")
chime = importlib.util.module_from_spec(spec)
spec.loader.exec_module(chime)

RATE = 22050
TAU = 2 * np.pi


def save(name, x):
    with wave.open(str(SOUNDS / f"{name}.wav"), "wb") as out:
        out.setparams((1, 2, RATE, 0, "NONE", ""))
        out.writeframes((np.clip(x, -1, 1) * 32767).astype("<i2").tobytes())


def seconds(length):
    return np.arange(int(length * RATE)) / RATE


def edges(x, ms=6, start=True):
    n = int(ms * RATE / 1000)
    x = x.copy()
    if start:
        x[:n] *= np.linspace(0, 1, n)
    x[-n:] *= np.linspace(1, 0, n)
    return x


# ---- countdown chimes: gentle ----
def note(freq, decay, overtones=(), attack=0.008):
    """A struck note. Overtones: (multiple of freq, loudness, extra decay)."""
    t = seconds(chime.NOTE_SECONDS)
    x = sum(gain * np.exp(-t * (decay + extra)) * np.sin(TAU * freq * n * t) for n, gain, extra in [(1, 1, 0), *overtones])
    return edges(np.minimum(1, t / attack) * x, 20, start=False)


def tick(freq):
    """A wooden clock."""
    return note(freq, 45, [(2.7, 0.5, 30), (5.1, 0.25, 60)], 0.001)


def thump(freq):
    """A heart: low, with enough overtones for small speakers."""
    return note(freq, 14, [(2, 0.6, 3), (3, 0.35, 6), (4, 0.15, 10)], 0.012)


def sonar():
    """A ping with its echoes."""
    t = seconds(chime.NOTE_SECONDS)
    ping = np.minimum(1, t / 0.01) * np.exp(-t * 6) * np.sin(TAU * (740 - 25 * t) * t)
    for late, gain in ((0.32, 0.4), (0.64, 0.16)):
        n = int(late * RATE)
        ping[n:] += gain * ping[:-n]
    return edges(ping, 20, start=False)


def chimes(name, notes, peak):
    """notes-<name>.wav has the notes one after another; countdown-<name>.wav is a short countdown, to listen to."""
    size, gap = int(chime.NOTE_SECONDS * RATE), int(chime.GAPS[name] * RATE)
    together = np.zeros(size + gap * len(notes))
    for i, x in enumerate(notes):
        together[i * gap : i * gap + size] += x
    save(f"notes-{name}", np.concatenate(notes) * peak / np.abs(together).max())
    whole = chime.countdown(SOUNDS / f"notes-{name}.wav", chime.GAPS[name], PREVIEW_SECONDS, 0, PREVIEW_SECONDS)
    (SOUNDS / f"countdown-{name}.wav").write_bytes(whole)


BELL = [(2, 0.12, 0)]
WOOD = [(4, 0.35, 14), (9.2, 0.08, 40)]
STRING = [(2, 0.4, 2), (3, 0.2, 5), (4, 0.1, 8)]
COMB = [(3, 0.25, 6), (6.3, 0.1, 25)]
chimes("bells", [note(f, 3.2, BELL) for f in (659.25, 523.25)], 0.3)
chimes("marimba", [note(f, 8, WOOD) for f in (392, 523.25)], 0.42)
chimes("harp", [note(f, 4.5, STRING) for f in (523.25, 659.25, 783.99)], 0.34)
chimes("ping", [note(880, 2.6, [(2, 0.05, 2)])], 0.3)
chimes("musicbox", [note(f, 5, COMB) for f in (1046.5, 1318.51, 1567.98)], 0.26)
chimes("clock", [tick(f) for f in (980, 760)], 0.42)
chimes("heartbeat", [thump(f) for f in (82, 68)], 0.6)
chimes("sonar", [sonar()], 0.3)


# ---- sirens: loud, rich in overtones ----
def voice(freq):
    """Two slightly detuned voices that follow a frequency curve."""
    out = 0
    for detune, gain in ((1, 1), (1.012, 0.8)):
        phase = TAU * np.cumsum(freq * detune) / RATE
        out = out + gain * sum(level * np.sin(n * phase) for n, level in ((1, 1), (2, 0.5), (3, 0.33), (5, 0.2)))
    return np.tanh(1.6 * out)


def gate(on, x):
    return x * np.convolve(on.astype(float), np.ones(90) / 90, "same")


def siren(name, *parts):
    x = np.concatenate([edges(p) for p in parts])
    x = np.tanh(3 * x / np.abs(x).max())
    save(f"alarm-{name}", 0.97 * x / np.abs(x).max())


def whoop():
    t = seconds(4)
    return voice(650 + 850 * ((t * 3.5) % 1))


def two_tone(length, high, low, per_second):
    t = seconds(length)
    return voice(np.where((t * per_second) % 1 < 0.5, high, low))


def pulses():
    t = seconds(3)
    on = ((t * 5) % 1 < 0.62) & (t % 1 < 0.8)
    return gate(on, 0.65 * np.tanh(2 * voice(np.full(t.size, 520.0))) + 0.45 * voice(np.where((t * 20) % 1 < 0.5, 2700.0, 3100.0)))


def beeps():
    """No pauses: three beeps and a pause mean fire, four mean carbon monoxide."""
    t = seconds(4)
    return gate((t * 4) % 1 < 0.55, voice(np.where((t * 2) % 1 < 0.5, 2400.0, 2900.0)))


def horn():
    """Long blasts of an air horn: a chord."""
    t = seconds(4)
    return gate(t % 1 < 0.82, sum(voice(np.full(t.size, f)) for f in (415.3, 523.25, 622.25)))


def buzzer():
    t = seconds(4)
    return gate((t * 2) % 1 < 0.7, voice(np.full(t.size, 370.0)) + 0.6 * voice(np.full(t.size, 1480.0)))


def laser():
    t = seconds(4)
    return voice(2600 * 0.25 ** ((t * 4) % 1))


siren("mixed", whoop(), two_tone(3, 980.0, 740.0, 4), pulses())
siren("wail", voice(1000 - 500 * np.cos(TAU * seconds(8) / 4)))
siren("twotone", two_tone(4, 660.0, 495.0, 1))
siren("beeps", beeps())
siren("yelp", voice(1100 - 550 * np.cos(TAU * seconds(4) * 3)))
siren("horn", horn())
siren("buzzer", buzzer())
siren("laser", laser())
