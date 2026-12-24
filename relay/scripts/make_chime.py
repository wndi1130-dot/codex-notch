"""Writes src-tauri/sounds/chime.wav: the short two-note "띠링" Relay plays when a session
newly needs the user's answer. Plain sine bells, no outside files: run it again to change the sound.

    python scripts/make_chime.py
"""
import math
import os
import struct
import wave

RATE = 44100
LENGTH = 0.95  # seconds
PEAK = 0.32    # about -10 dBFS: noticeable, not startling


def bell(t, start, freq, decay):
    """One bell note: a fundamental plus a faint, faster-fading inharmonic partial."""
    x = t - start
    if x < 0:
        return 0.0
    attack = min(1.0, x / 0.004)  # 4 ms, so the note starts without a click
    body = math.sin(2 * math.pi * freq * x) * math.exp(-x / decay)
    shimmer = 0.28 * math.sin(2 * math.pi * freq * 2.76 * x) * math.exp(-x / (decay * 0.35))
    return attack * (body + shimmer)


def sample(t):
    # "띠" (E6) then "링" (A6), a fourth higher, ringing a little longer.
    v = 0.8 * bell(t, 0.0, 1318.5, 0.16) + bell(t, 0.11, 1760.0, 0.30)
    fade = min(1.0, (LENGTH - t) / 0.08)  # last 80 ms fade to silence
    return v * max(fade, 0.0)


def main():
    raw = [sample(i / RATE) for i in range(int(RATE * LENGTH))]
    scale = PEAK / max(abs(v) for v in raw)
    frames = b"".join(struct.pack("<h", int(round(v * scale * 32767))) for v in raw)
    out = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "src-tauri", "sounds", "chime.wav")
    os.makedirs(os.path.dirname(out), exist_ok=True)
    with wave.open(out, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(RATE)
        w.writeframes(frames)
    print(os.path.normpath(out), len(frames) + 44, "bytes")


if __name__ == "__main__":
    main()
