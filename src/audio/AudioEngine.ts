import type { CarState } from '../physics/CarPhysics';

export class AudioEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private engineOsc1: OscillatorNode | null = null;
  private engineOsc2: OscillatorNode | null = null;
  private engineFilter: BiquadFilterNode | null = null;
  private engineGain: GainNode | null = null;

  private skidGain: GainNode | null = null;
  private kerbGain: GainNode | null = null;
  private gravelGain: GainNode | null = null;

  public muted = false;
  private active = false;
  private unlocked = false;

  public unlock(): void {
    if (this.unlocked) {
      if (this.ctx && this.ctx.state === 'suspended') {
        void this.ctx.resume();
      }
      return;
    }

    try {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return;

      const ctx = new AudioCtx();
      const master = ctx.createGain();
      master.gain.value = this.muted || !this.active ? 0 : 0.25;
      master.connect(ctx.destination);

      // Engine harmonic synth
      const engineFilter = ctx.createBiquadFilter();
      engineFilter.type = 'lowpass';
      engineFilter.frequency.value = 600;

      const engineGain = ctx.createGain();
      engineGain.gain.value = 0.25;

      const osc1 = ctx.createOscillator();
      osc1.type = 'sawtooth';
      osc1.frequency.value = 95;

      const osc2 = ctx.createOscillator();
      osc2.type = 'triangle';
      osc2.frequency.value = 190;

      osc1.connect(engineFilter);
      osc2.connect(engineFilter);
      engineFilter.connect(engineGain);
      engineGain.connect(master);

      osc1.start();
      osc2.start();

      // White noise buffer for tire skid & gravel
      const bufferSize = ctx.sampleRate * 2;
      const noiseBuffer = ctx.createBuffer(1, bufferSize, ctx.sampleRate);
      const output = noiseBuffer.getChannelData(0);
      for (let i = 0; i < bufferSize; i++) {
        output[i] = Math.random() * 2 - 1;
      }

      const skidSource = ctx.createBufferSource();
      skidSource.buffer = noiseBuffer;
      skidSource.loop = true;
      const skidFilter = ctx.createBiquadFilter();
      skidFilter.type = 'bandpass';
      skidFilter.frequency.value = 1400;
      skidFilter.Q.value = 2.5;
      const skidGain = ctx.createGain();
      skidGain.gain.value = 0;
      skidSource.connect(skidFilter);
      skidFilter.connect(skidGain);
      skidGain.connect(master);
      skidSource.start();

      const gravelSource = ctx.createBufferSource();
      gravelSource.buffer = noiseBuffer;
      gravelSource.loop = true;
      const gravelFilter = ctx.createBiquadFilter();
      gravelFilter.type = 'lowpass';
      gravelFilter.frequency.value = 750;
      const gravelGain = ctx.createGain();
      gravelGain.gain.value = 0;
      gravelSource.connect(gravelFilter);
      gravelFilter.connect(gravelGain);
      gravelGain.connect(master);
      gravelSource.start();

      // Kerb rumble low oscillator
      const kerbOsc = ctx.createOscillator();
      kerbOsc.type = 'square';
      kerbOsc.frequency.value = 42;
      const kerbGain = ctx.createGain();
      kerbGain.gain.value = 0;
      kerbOsc.connect(kerbGain);
      kerbGain.connect(master);
      kerbOsc.start();

      this.ctx = ctx;
      this.masterGain = master;
      this.engineOsc1 = osc1;
      this.engineOsc2 = osc2;
      this.engineFilter = engineFilter;
      this.engineGain = engineGain;
      this.skidGain = skidGain;
      this.kerbGain = kerbGain;
      this.gravelGain = gravelGain;
      this.unlocked = true;
    } catch {
      // AudioContext unavailable in restricted headless contexts
    }
  }

  private syncMasterGain(): void {
    if (this.masterGain && this.ctx) {
      const target = this.muted || !this.active ? 0 : 0.25;
      this.masterGain.gain.setTargetAtTime(target, this.ctx.currentTime, 0.03);
    }
  }

  public setActive(active: boolean): void {
    this.active = active;
    this.syncMasterGain();
  }

  public setMuted(muted: boolean): void {
    this.muted = muted;
    this.syncMasterGain();
  }

  public toggleMute(): boolean {
    this.setMuted(!this.muted);
    return this.muted;
  }

  public update(car: CarState): void {
    if (!this.unlocked || !this.ctx || !this.engineOsc1 || !this.engineOsc2 || !this.engineFilter || !this.engineGain) {
      return;
    }

    const now = this.ctx.currentTime;
    const rpmNorm = (car.rpm - 4000) / 9500;
    const baseFreq = 68 + rpmNorm * 235;

    this.engineOsc1.frequency.setTargetAtTime(baseFreq, now, 0.025);
    this.engineOsc2.frequency.setTargetAtTime(baseFreq * 1.98, now, 0.025);
    this.engineFilter.frequency.setTargetAtTime(380 + rpmNorm * 1650 + car.throttle * 650, now, 0.03);
    this.engineGain.gain.setTargetAtTime(0.18 + car.throttle * 0.28 + rpmNorm * 0.12, now, 0.03);

    if (this.skidGain) {
      this.skidGain.gain.setTargetAtTime(car.slipRatio * 0.22, now, 0.03);
    }
    if (this.kerbGain) {
      this.kerbGain.gain.setTargetAtTime(car.kerbIntensity * 0.16, now, 0.02);
    }
    if (this.gravelGain) {
      const gravelLevel =
        car.surface === 'gravel' && car.speedMps > 3
          ? Math.min(0.32, (car.speedMps / 45) * 0.32)
          : 0;
      this.gravelGain.gain.setTargetAtTime(gravelLevel, now, 0.03);
    }
  }

  public playLightBeep(isGo: boolean): void {
    if (!this.unlocked || !this.ctx || !this.masterGain || this.muted || !this.active) return;
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = isGo ? 'triangle' : 'sine';
    osc.frequency.setValueAtTime(isGo ? 880 : 440, now);
    gain.gain.setValueAtTime(0.32, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + (isGo ? 0.35 : 0.16));
    osc.connect(gain);
    gain.connect(this.masterGain);
    osc.start(now);
    osc.stop(now + (isGo ? 0.36 : 0.18));
  }

  public playDrsChime(open: boolean): void {
    if (!this.unlocked || !this.ctx || !this.masterGain || this.muted || !this.active) return;
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(open ? 660 : 520, now);
    osc.frequency.linearRampToValueAtTime(open ? 990 : 390, now + 0.09);
    gain.gain.setValueAtTime(0.18, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.12);
    osc.connect(gain);
    gain.connect(this.masterGain);
    osc.start(now);
    osc.stop(now + 0.13);
  }

  public playCollisionThud(intensity: number): void {
    if (!this.unlocked || !this.ctx || !this.masterGain || this.muted || !this.active) return;
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(135, now);
    osc.frequency.exponentialRampToValueAtTime(42, now + 0.14);
    const vol = Math.min(0.45, Math.max(0.08, intensity * 0.4));
    gain.gain.setValueAtTime(vol, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.16);
    osc.connect(gain);
    gain.connect(this.masterGain);
    osc.start(now);
    osc.stop(now + 0.17);
  }
}
