"""Makes the sounds in this folder: python3 make.py (needs numpy). Each file is one loop; play.py repeats it."""
import pathlib
import wave

import numpy as np

RATE = 22050
TAU = 2 * np.pi


def save(name, x):
    with wave.open(str(pathlib.Path(__file__).with_name(f"{name}.wav")), "wb") as out:
        out.setparams((1, 2, RATE, 0, "NONE", ""))
        out.writeframes((np.clip(x, -1, 1) * 32767).astype("<i2").tobytes())


def seconds(length):
    return np.arange(int(length * RATE)) / RATE


# ---- countdown chimes: gentle, every 2 seconds ----
def note(t, freq, decay, overtones):
    """A struck note from t = 0. Overtones: (multiple of freq, loudness, extra decay)."""
    on = np.maximum(t, 0)
    x = sum(gain * np.exp(-on * (decay + extra)) * np.sin(TAU * freq * n * on) for n, gain, extra in [(1, 1, 0), *overtones])
    return np.where(t < 0, 0, np.minimum(1, on / 0.008) * x)


def chime(name, notes, decay, overtones, peak):
    t = seconds(8)
    x = sum(note(t - start - at, freq, decay, overtones) for start in (0, 2) for at, freq in notes)
    x = x[: 4 * RATE] + x[4 * RATE :]  # what still rings at the end goes on at the start of the next loop
    save(f"countdown-{name}", x * peak / np.abs(x).max())


chime("bells", [(0, 659.25), (0.3, 523.25)], 3.2, [(2, 0.12, 0)], 0.3)
chime("marimba", [(0, 392), (0.18, 523.25)], 8, [(4, 0.35, 14), (9.2, 0.08, 40)], 0.42)
chime("harp", [(0, 523.25), (0.14, 659.25), (0.28, 783.99)], 4.5, [(2, 0.4, 2), (3, 0.2, 5), (4, 0.1, 8)], 0.34)
chime("ping", [(0, 880)], 2.6, [(2, 0.05, 2)], 0.3)


# ---- sirens: loud, rich in overtones ----
def voice(freq):
    """Two slightly detuned voices that follow a frequency curve."""
    out = 0
    for detune, gain in ((1, 1), (1.012, 0.8)):
        phase = TAU * np.cumsum(freq * detune) / RATE
        out = out + gain * sum(level * np.sin(n * phase) for n, level in ((1, 1), (2, 0.5), (3, 0.33), (5, 0.2)))
    return np.tanh(1.6 * out)


def edges(x, ms=6):
    n = int(ms * RATE / 1000)
    x = x.copy()
    x[:n] *= np.linspace(0, 1, n)
    x[-n:] *= np.linspace(1, 0, n)
    return x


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


siren("mixed", whoop(), two_tone(3, 980.0, 740.0, 4), pulses())
siren("wail", voice(1000 - 500 * np.cos(TAU * seconds(8) / 4)))
siren("twotone", two_tone(4, 660.0, 495.0, 1))
siren("beeps", beeps())
