/**
 * Warning sound variations for recording countdown.
 * All use Web Audio API oscillators — no external files needed.
 * Each is built by the shared cue engine (one long-lived context, resumed
 * before use, scheduled `t` = now + the engine's lead).
 */
import { cueEngine } from './cue-engine';

/** V1: Rising two-tone — gentle "boop-BOOP" (440 Hz → 523 Hz) */
export const playWarningV1 = () => cueEngine.play('warning-v1', (ctx, t, out) => {
  const osc1 = ctx.createOscillator();
  const gain1 = ctx.createGain();
  osc1.connect(gain1);
  gain1.connect(out);
  osc1.type = 'sine';
  osc1.frequency.setValueAtTime(440, t);
  gain1.gain.setValueAtTime(0.12, t);
  gain1.gain.exponentialRampToValueAtTime(0.001, t + 0.25);
  osc1.start(t);
  osc1.stop(t + 0.25);

  const osc2 = ctx.createOscillator();
  const gain2 = ctx.createGain();
  osc2.connect(gain2);
  gain2.connect(out);
  osc2.type = 'sine';
  osc2.frequency.setValueAtTime(523, t + 0.28);
  gain2.gain.setValueAtTime(0.001, t);
  gain2.gain.setValueAtTime(0.12, t + 0.28);
  gain2.gain.exponentialRampToValueAtTime(0.001, t + 0.55);
  osc2.start(t + 0.28);
  osc2.stop(t + 0.55);

  osc2.onended = () => { osc1.disconnect(); gain1.disconnect(); osc2.disconnect(); gain2.disconnect(); };
  return 0.55;
});

/** V2: Triple pulse — three quick beeps at 660 Hz (original short version) */
export const playWarningV2 = () => cueEngine.play('warning-v2', (ctx, t0, out) => {
  const t = t0;
  for (let i = 0; i < 3; i++) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(out);
    osc.type = 'sine';
    osc.frequency.setValueAtTime(660, t + i * 0.18);
    gain.gain.setValueAtTime(0.001, t);
    gain.gain.setValueAtTime(0.12, t + i * 0.18);
    gain.gain.exponentialRampToValueAtTime(0.001, t + i * 0.18 + 0.1);
    osc.start(t + i * 0.18);
    osc.stop(t + i * 0.18 + 0.1);
    osc.onended = () => { osc.disconnect(); gain.disconnect(); };
  }
  return 2 * 0.18 + 0.1;
});

/** V2b: Five rising pulses — escalating pitch (554 → 740 Hz), ~1s total */
export const playWarningV2b = () => cueEngine.play('warning-v2b', (ctx, t, out) => {
  const freqs = [554, 587, 622, 660, 740]; // C#5 → D5 → Eb5 → E5 → F#5

  for (let i = 0; i < 5; i++) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(out);
    osc.type = 'sine';
    osc.frequency.setValueAtTime(freqs[i], t + i * 0.18);
    gain.gain.setValueAtTime(0.001, t);
    gain.gain.setValueAtTime(0.13, t + i * 0.18);
    gain.gain.exponentialRampToValueAtTime(0.001, t + i * 0.18 + 0.12);
    osc.start(t + i * 0.18);
    osc.stop(t + i * 0.18 + 0.12);
    osc.onended = () => { osc.disconnect(); gain.disconnect(); };
  }
  return 4 * 0.18 + 0.12;
});

/** V2c: 3+2 grouped pulses with pause — "beep-beep-beep ... beep-beep", rising */
export const playWarningV2c = () => cueEngine.play('warning-v2c', (ctx, t, out) => {
  // First group of 3, then a gap, then 2 higher
  const timings = [0, 0.16, 0.32, 0.64, 0.80];
  const freqs =   [587, 587, 660, 740, 784]; // D5, D5, E5, F#5, G5

  for (let i = 0; i < 5; i++) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(out);
    osc.type = 'sine';
    osc.frequency.setValueAtTime(freqs[i], t + timings[i]);
    gain.gain.setValueAtTime(0.001, t);
    gain.gain.setValueAtTime(0.13, t + timings[i]);
    gain.gain.exponentialRampToValueAtTime(0.001, t + timings[i] + 0.10);
    osc.start(t + timings[i]);
    osc.stop(t + timings[i] + 0.10);
    osc.onended = () => { osc.disconnect(); gain.disconnect(); };
  }
  return 0.80 + 0.10;
});

/** V3: Sweep down — smooth descending "wooo" (1200 → 400 Hz) */
export const playWarningV3 = () => cueEngine.play('warning-v3', (ctx, t, out) => {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.connect(gain);
  gain.connect(out);
  osc.type = 'sine';
  osc.frequency.setValueAtTime(1200, t);
  osc.frequency.exponentialRampToValueAtTime(400, t + 0.8);
  gain.gain.setValueAtTime(0.12, t);
  gain.gain.setValueAtTime(0.12, t + 0.4);
  gain.gain.exponentialRampToValueAtTime(0.001, t + 0.9);
  osc.start(t);
  osc.stop(t + 0.9);

  osc.onended = () => { osc.disconnect(); gain.disconnect(); };
  return 0.9;
});

/** V4: Wave/siren — rising-falling "woo-OO-oo" sweep */
export const playWarningV4 = () => cueEngine.play('warning-v4', (ctx, t, out) => {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.connect(gain);
  gain.connect(out);
  osc.type = 'sine';
  osc.frequency.setValueAtTime(500, t);
  osc.frequency.exponentialRampToValueAtTime(1000, t + 0.4);
  osc.frequency.exponentialRampToValueAtTime(450, t + 0.9);
  gain.gain.setValueAtTime(0.10, t);
  gain.gain.setValueAtTime(0.12, t + 0.35);
  gain.gain.exponentialRampToValueAtTime(0.001, t + 1.0);
  osc.start(t);
  osc.stop(t + 1.0);

  osc.onended = () => { osc.disconnect(); gain.disconnect(); };
  return 1.0;
});

/** V5: Ring/bell — layered harmonics with shimmer decay */
export const playWarningV5 = () => cueEngine.play('warning-v5', (ctx, t, out) => {
  // Bell = fundamental + inharmonic partials
  const partials = [523, 1318, 1570, 2102]; // C5 + shimmer overtones
  const volumes = [0.10, 0.06, 0.04, 0.03];
  const decays =  [1.2, 0.8, 0.6, 0.4];

  partials.forEach((freq, i) => {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(out);
    osc.type = 'sine';
    osc.frequency.setValueAtTime(freq, t);
    gain.gain.setValueAtTime(volumes[i], t);
    gain.gain.exponentialRampToValueAtTime(0.001, t + decays[i]);
    osc.start(t);
    osc.stop(t + decays[i]);
    osc.onended = () => { osc.disconnect(); gain.disconnect(); };
  });
  return 1.2;
});

/** V6: Warble — vibrato ring, like a soft phone alert */
export const playWarningV6 = () => cueEngine.play('warning', (ctx, t, out) => {
  // Main tone
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.connect(gain);
  gain.connect(out);
  osc.type = 'sine';
  osc.frequency.setValueAtTime(660, t);

  // LFO modulates the main frequency for warble
  const lfo = ctx.createOscillator();
  const lfoGain = ctx.createGain();
  lfo.connect(lfoGain);
  lfoGain.connect(osc.frequency);
  lfo.type = 'sine';
  lfo.frequency.setValueAtTime(8, t);   // 8 Hz wobble rate
  lfoGain.gain.setValueAtTime(30, t);   // ±30 Hz pitch deviation

  gain.gain.setValueAtTime(0.12, t);
  gain.gain.setValueAtTime(0.12, t + 0.8);
  gain.gain.exponentialRampToValueAtTime(0.001, t + 1.2);

  lfo.start(t);
  osc.start(t);
  lfo.stop(t + 1.2);
  osc.stop(t + 1.2);

  osc.onended = () => { osc.disconnect(); gain.disconnect(); lfo.disconnect(); lfoGain.disconnect(); };
  return 1.2;
});

/**
 * Default — warble (V6) chosen as the production warning sound.
 */
export const playWarningSound = playWarningV6;
