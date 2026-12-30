#!/usr/bin/env python3
"""Physical acoustic modeling generator for offline Plush (布艺/毛绒/棉垫) UI foley samples.

Generates ultra-compact 22.05 kHz mono 16-bit PCM WAV slices (total <= 120 KB) in:
  public/assets/sounds/plush/

Acoustic synthesis approach (zero raw electronic sine/triangle beeps):
  - Cotton cushion thump: heavily damped stochastic-excited low-Q modal membrane (95-210 Hz)
    + soft air-puff sub-envelope.
  - Velvet / fleece fabric brush: time-varying granular micro-friction impulses shaped through
    multi-stage resonant bandpass & warm lowpass biquad filters (420-1850 Hz).
  - Wool-mallet on cork/softwood double-knock: inharmonic damped wood/cork bar modal bank
    excited by a broad felt-mallet impulse (soft attack, rapid high-mode damping).
"""

from __future__ import annotations

import math
import wave
from pathlib import Path

import numpy as np

PROJECT_ROOT = Path(__file__).resolve().parent.parent
OUT_DIR = PROJECT_ROOT / "public" / "assets" / "sounds" / "plush"
SR = 22050
MAX_TOTAL_BYTES = 120 * 1024


def _biquad_filter(x: np.ndarray, b0: float, b1: float, b2: float, a1: float, a2: float) -> np.ndarray:
    """Direct Form II Transposed biquad filter in pure NumPy/Python for deterministic offline synthesis."""
    y = np.empty_like(x, dtype=np.float64)
    z1 = 0.0
    z2 = 0.0
    for i in range(len(x)):
        xi = float(x[i])
        yi = b0 * xi + z1
        z1 = b1 * xi - a1 * yi + z2
        z2 = b2 * xi - a2 * yi
        y[i] = yi
    return y


def _lowpass(x: np.ndarray, cutoff_hz: float, q: float = 0.707) -> np.ndarray:
    w0 = 2.0 * math.pi * min(cutoff_hz, SR * 0.45) / SR
    cos_w0 = math.cos(w0)
    alpha = math.sin(w0) / (2.0 * max(q, 0.1))
    a0 = 1.0 + alpha
    b0 = ((1.0 - cos_w0) * 0.5) / a0
    b1 = (1.0 - cos_w0) / a0
    b2 = b0
    a1 = (-2.0 * cos_w0) / a0
    a2 = (1.0 - alpha) / a0
    return _biquad_filter(x, b0, b1, b2, a1, a2)


def _bandpass(x: np.ndarray, center_hz: float, q: float = 1.2) -> np.ndarray:
    w0 = 2.0 * math.pi * min(center_hz, SR * 0.45) / SR
    cos_w0 = math.cos(w0)
    alpha = math.sin(w0) / (2.0 * max(q, 0.1))
    a0 = 1.0 + alpha
    b0 = alpha / a0
    b1 = 0.0
    b2 = -alpha / a0
    a1 = (-2.0 * cos_w0) / a0
    a2 = (1.0 - alpha) / a0
    return _biquad_filter(x, b0, b1, b2, a1, a2)


def _highpass(x: np.ndarray, cutoff_hz: float, q: float = 0.707) -> np.ndarray:
    w0 = 2.0 * math.pi * min(cutoff_hz, SR * 0.45) / SR
    cos_w0 = math.cos(w0)
    alpha = math.sin(w0) / (2.0 * max(q, 0.1))
    a0 = 1.0 + alpha
    b0 = ((1.0 + cos_w0) * 0.5) / a0
    b1 = -(1.0 + cos_w0) / a0
    b2 = b0
    a1 = (-2.0 * cos_w0) / a0
    a2 = (1.0 - alpha) / a0
    return _biquad_filter(x, b0, b1, b2, a1, a2)


def _fade_edges(x: np.ndarray, fade_in_ms: float = 2.5, fade_out_ms: float = 8.0) -> np.ndarray:
    out = x.copy()
    n_in = min(len(out), max(1, int(SR * fade_in_ms / 1000.0)))
    n_out = min(len(out), max(1, int(SR * fade_out_ms / 1000.0)))
    out[:n_in] *= 0.5 * (1.0 - np.cos(np.linspace(0.0, math.pi, n_in)))
    out[-n_out:] *= 0.5 * (1.0 + np.cos(np.linspace(0.0, math.pi, n_out)))
    return out


def _normalize(x: np.ndarray, peak: float = 0.78) -> np.ndarray:
    # Remove DC offset first
    x = x - np.mean(x)
    m = float(np.max(np.abs(x)))
    if m < 1e-9:
        return x
    return (x / m) * peak


def _cushion_thump(n: int, rng: np.random.Generator, base_hz: float = 135.0, decay_ms: float = 26.0) -> np.ndarray:
    """Damped stuffed-cotton cushion thump: filtered noise impulse exciting low-Q cloth modes."""
    t = np.arange(n, dtype=np.float64) / SR
    # Soft finger-pad impact impulse (blurred Gaussian burst, ~4ms wide)
    impact = np.exp(-0.5 * ((t - 0.0045) / 0.0022) ** 2) * (0.65 + 0.35 * rng.normal(0.0, 1.0, n))
    # Two heavily damped cushion body modes (cotton stuffing absorbs highs fast)
    env1 = np.exp(-t / (decay_ms / 1000.0)) * (1.0 - np.exp(-t / 0.0025))
    env2 = np.exp(-t / (decay_ms * 0.55 / 1000.0)) * (1.0 - np.exp(-t / 0.0018))
    # Slight pitch drop as cotton compresses
    phase1 = 2.0 * math.pi * (base_hz * t + (base_hz * 0.32) * (0.018 * (1.0 - np.exp(-t / 0.018))))
    phase2 = 2.0 * math.pi * (base_hz * 1.72 * t)
    body = 0.62 * env1 * np.sin(phase1) + 0.24 * env2 * np.sin(phase2)
    # Filtered cotton-puff noise body
    puff = _lowpass(rng.normal(0.0, 1.0, n) * env1, 460.0, q=0.8)
    raw = _lowpass(impact * 0.45 + body + puff * 0.55, 680.0, q=0.72)
    return _highpass(raw, 42.0, q=0.7)


def _fabric_brush(
    n: int,
    rng: np.random.Generator,
    center_hz: float = 950.0,
    peak_pos: float = 0.38,
    width_ratio: float = 0.28,
) -> np.ndarray:
    """Granular plush/velvet fiber-friction rustle with organic micro-grain texture."""
    t = np.linspace(0.0, 1.0, n, dtype=np.float64)
    # Asymmetric soft brush envelope
    env = np.exp(-0.5 * ((t - peak_pos) / max(width_ratio, 0.08)) ** 2)
    # Micro-fiber slip-stick modulation (soft granular amplitude ripple)
    grain = 0.68 + 0.32 * _lowpass(rng.normal(0.0, 1.0, n), 140.0, q=0.7)
    noise = rng.normal(0.0, 1.0, n) * env * np.clip(grain, 0.25, 1.35)
    # Dual warm cloth formants (velvet mid-body + gentle air whisper)
    band1 = _bandpass(noise, center_hz, q=1.15)
    band2 = _bandpass(noise, center_hz * 0.52, q=0.95)
    warm = _lowpass(band1 * 0.72 + band2 * 0.55, 1850.0, q=0.7)
    return _highpass(warm, 140.0, q=0.7)


def _wool_mallet_cork(n: int, rng: np.random.Generator, f0: float, offset_s: float = 0.0) -> np.ndarray:
    """Soft wool-mallet strike on warm cork/softwood bar (organic modal decay, zero electronic beep)."""
    t = np.arange(n, dtype=np.float64) / SR - offset_s
    out = np.zeros(n, dtype=np.float64)
    active = t >= 0.0
    ta = t[active]
    if len(ta) == 0:
        return out

    # Modal frequencies of softwood/cork resonator (slightly inharmonic, strongly damped overtones)
    modes = [
        (1.00, 1.00, 0.068),
        (2.04, 0.26, 0.024),
        (3.11, 0.08, 0.011),
    ]
    sig = np.zeros_like(ta)
    for ratio, amp, tau in modes:
        attack = 1.0 - np.exp(-ta / 0.0045)
        decay = np.exp(-ta / tau)
        # Subtle organic pitch settle
        sig += amp * attack * decay * np.sin(2.0 * math.pi * f0 * ratio * ta)

    # Wool mallet contact puff (soft felt transient at strike)
    mallet_env = np.exp(-ta / 0.009) * (1.0 - np.exp(-ta / 0.0018))
    mallet_noise = _bandpass(rng.normal(0.0, 1.0, len(ta)) * mallet_env, 760.0, q=0.9) * 0.42
    out[active] = _lowpass(sig + mallet_noise, 1380.0, q=0.72)
    return out


def synthesize_all() -> dict[str, np.ndarray]:
    rng = np.random.default_rng(20261225)
    samples: dict[str, np.ndarray] = {}

    # 1. tap / button: finger pressing into plush cotton cushion + whisper fleece micro-brush
    n_tap = int(SR * 0.078)
    tap = _cushion_thump(n_tap, rng, base_hz=148.0, decay_ms=22.0) * 0.85
    tap += _fabric_brush(n_tap, rng, center_hz=880.0, peak_pos=0.22, width_ratio=0.18) * 0.42
    samples["tap.wav"] = _normalize(_fade_edges(tap, 2.0, 10.0), peak=0.76)

    # 2. toggle-on: padded felt snap-button press-in (soft cushion + gentle upward cork-felt click)
    n_on = int(SR * 0.115)
    on = _cushion_thump(n_on, rng, base_hz=165.0, decay_ms=24.0) * 0.65
    on += _fabric_brush(n_on, rng, center_hz=1040.0, peak_pos=0.32, width_ratio=0.2) * 0.45
    on += _wool_mallet_cork(n_on, rng, f0=370.0, offset_s=0.016) * 0.52
    samples["toggle-on.wav"] = _normalize(_fade_edges(on, 2.0, 14.0), peak=0.74)

    # 3. toggle-off: soft settling release into fleece cushion
    n_off = int(SR * 0.110)
    off = _cushion_thump(n_off, rng, base_hz=124.0, decay_ms=28.0) * 0.78
    off += _fabric_brush(n_off, rng, center_hz=720.0, peak_pos=0.42, width_ratio=0.24) * 0.44
    off += _wool_mallet_cork(n_off, rng, f0=275.0, offset_s=0.012) * 0.34
    samples["toggle-off.wav"] = _normalize(_fade_edges(off, 2.0, 16.0), peak=0.72)

    # 4. tab-switch: delicate velvet/fleece fingertip brush swish
    n_tab = int(SR * 0.096)
    tab = _fabric_brush(n_tab, rng, center_hz=1120.0, peak_pos=0.40, width_ratio=0.24) * 0.85
    tab += _cushion_thump(n_tab, rng, base_hz=155.0, decay_ms=16.0) * 0.32
    samples["tab-switch.wav"] = _normalize(_fade_edges(tab, 3.0, 16.0), peak=0.68)

    # 5. modal-open: soft fluffy pillow puff-open & blanket unfold
    n_open = int(SR * 0.165)
    m_open = _fabric_brush(n_open, rng, center_hz=780.0, peak_pos=0.38, width_ratio=0.26) * 0.82
    m_open += _cushion_thump(n_open, rng, base_hz=112.0, decay_ms=42.0) * 0.65
    samples["modal-open.wav"] = _normalize(_fade_edges(m_open, 5.0, 22.0), peak=0.72)

    # 6. modal-close: gentle downward cloth tuck & cushion settle
    n_close = int(SR * 0.135)
    m_close = _fabric_brush(n_close, rng, center_hz=590.0, peak_pos=0.35, width_ratio=0.25) * 0.75
    m_close += _cushion_thump(n_close, rng, base_hz=98.0, decay_ms=34.0) * 0.72
    samples["modal-close.wav"] = _normalize(_fade_edges(m_close, 4.0, 22.0), peak=0.68)

    # 7. success / bookmark / themePreview: warm felt-mallet double-knock on soft cork/wood (G4 -> D5)
    n_ok = int(SR * 0.255)
    ok = _fabric_brush(n_ok, rng, center_hz=860.0, peak_pos=0.10, width_ratio=0.09) * 0.24
    ok += _wool_mallet_cork(n_ok, rng, f0=392.0, offset_s=0.008) * 0.85
    ok += _wool_mallet_cork(n_ok, rng, f0=587.33, offset_s=0.078) * 0.76
    samples["success.wav"] = _normalize(_fade_edges(ok, 2.5, 24.0), peak=0.74)

    # 8. error: gentle double muffled cotton cushion pat
    n_err = int(SR * 0.165)
    err = np.zeros(n_err, dtype=np.float64)
    n_pat = int(SR * 0.068)
    pat1 = _cushion_thump(n_pat, rng, base_hz=128.0, decay_ms=22.0)
    pat2 = _cushion_thump(n_pat, rng, base_hz=106.0, decay_ms=26.0)
    err[:n_pat] += pat1 * 0.85
    offset = int(SR * 0.078)
    err[offset : offset + n_pat] += pat2 * 0.78
    err += _fabric_brush(n_err, rng, center_hz=640.0, peak_pos=0.45, width_ratio=0.32) * 0.22
    samples["error.wav"] = _normalize(_fade_edges(err, 2.0, 18.0), peak=0.72)

    return samples


def write_wav_16bit(path: Path, data: np.ndarray) -> int:
    path.parent.mkdir(parents=True, exist_ok=True)
    pcm = np.clip(data * 32767.0, -32768, 32767).astype(np.int16)
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(SR)
        wf.writeframes(pcm.tobytes())
    return path.stat().st_size


def main() -> None:
    samples = synthesize_all()
    total_bytes = 0
    for name, audio in samples.items():
        dest = OUT_DIR / name
        size = write_wav_16bit(dest, audio)
        total_bytes += size
        rms = float(np.sqrt(np.mean(audio ** 2)))
        # Compute spectral centroid to verify warm muffled fabric character (< 1600 Hz)
        spec = np.abs(np.fft.rfft(audio))
        freqs = np.fft.rfftfreq(len(audio), 1.0 / SR)
        centroid = float(np.sum(freqs * spec) / max(float(np.sum(spec)), 1e-9))
        print(f"[plush-sounds] {name:16s} {size:6,d} B | dur={len(audio)/SR*1000:5.1f}ms | rms={rms:.3f} | centroid={centroid:6.1f} Hz")

    print(f"[plush-sounds] Total size: {total_bytes:,d} B (budget: {MAX_TOTAL_BYTES:,d} B)")
    if total_bytes > MAX_TOTAL_BYTES:
        raise SystemExit(f"Total plush sound pack size {total_bytes} exceeds budget {MAX_TOTAL_BYTES}!")


if __name__ == "__main__":
    main()
