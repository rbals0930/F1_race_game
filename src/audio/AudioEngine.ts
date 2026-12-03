import type { CarState } from '../physics/CarPhysics';

/** 마스터 / 엔진 / 효과음 채널별 볼륨 설정 (0..1) */
export interface AudioVolumeSettings {
  master: number;
  engine: number;
  sfx: number;
}

export const DEFAULT_AUDIO_VOLUMES: AudioVolumeSettings = {
  master: 0.85,
  engine: 0.85,
  sfx: 0.9,
};

const AUDIO_STORAGE_KEY = 'apex_imola_audio_volumes_v1';

function clampVolume(v: unknown, fallback: number): number {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(1, Math.round(n * 100) / 100));
}

/** 로컬 스토리지에서 저장된 오디오 볼륨 설정을 불러온다. */
export function loadAudioVolumes(): AudioVolumeSettings {
  try {
    if (typeof window === 'undefined' || !window.localStorage) {
      return { ...DEFAULT_AUDIO_VOLUMES };
    }
    const raw = window.localStorage.getItem(AUDIO_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_AUDIO_VOLUMES };
    const parsed = JSON.parse(raw) as Partial<AudioVolumeSettings>;
    return {
      master: clampVolume(parsed.master, DEFAULT_AUDIO_VOLUMES.master),
      engine: clampVolume(parsed.engine, DEFAULT_AUDIO_VOLUMES.engine),
      sfx: clampVolume(parsed.sfx, DEFAULT_AUDIO_VOLUMES.sfx),
    };
  } catch {
    return { ...DEFAULT_AUDIO_VOLUMES };
  }
}

/** 오디오 볼륨 설정을 로컬 스토리지에 영구 저장한다. */
export function saveAudioVolumes(volumes: AudioVolumeSettings): void {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return;
    window.localStorage.setItem(AUDIO_STORAGE_KEY, JSON.stringify(volumes));
  } catch {
    // 저장 불가 환경 무시
  }
}

export class AudioEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private engineBus: GainNode | null = null;
  private sfxBus: GainNode | null = null;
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
  private volumes: AudioVolumeSettings = loadAudioVolumes();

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
      master.gain.value = this.muted || !this.active ? 0 : 0.3 * this.volumes.master;
      master.connect(ctx.destination);

      // 엔진·효과음(SFX) 출력 버스 분리
      const engineBus = ctx.createGain();
      engineBus.gain.value = this.volumes.engine;
      engineBus.connect(master);

      const sfxBus = ctx.createGain();
      sfxBus.gain.value = this.volumes.sfx;
      sfxBus.connect(master);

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
      engineGain.connect(engineBus);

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
      skidGain.connect(sfxBus);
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
      gravelGain.connect(sfxBus);
      gravelSource.start();

      // Kerb rumble low oscillator
      const kerbOsc = ctx.createOscillator();
      kerbOsc.type = 'square';
      kerbOsc.frequency.value = 42;
      const kerbGain = ctx.createGain();
      kerbGain.gain.value = 0;
      kerbOsc.connect(kerbGain);
      kerbGain.connect(sfxBus);
      kerbOsc.start();

      this.ctx = ctx;
      this.masterGain = master;
      this.engineBus = engineBus;
      this.sfxBus = sfxBus;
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

  private syncVolumeGains(): void {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    if (this.masterGain) {
      const target = this.muted || !this.active ? 0 : 0.3 * this.volumes.master;
      this.masterGain.gain.setTargetAtTime(target, now, 0.03);
    }
    if (this.engineBus) {
      this.engineBus.gain.setTargetAtTime(this.volumes.engine, now, 0.03);
    }
    if (this.sfxBus) {
      this.sfxBus.gain.setTargetAtTime(this.volumes.sfx, now, 0.03);
    }
  }

  /** 현재 채널별 오디오 볼륨 설정 사본을 반환한다. */
  public getVolumes(): AudioVolumeSettings {
    return { ...this.volumes };
  }

  /** 마스터/엔진/효과음 볼륨을 업데이트하고 영구 저장한다. */
  public setVolumes(next: Partial<AudioVolumeSettings>): AudioVolumeSettings {
    this.volumes = {
      master: clampVolume(next.master, this.volumes.master),
      engine: clampVolume(next.engine, this.volumes.engine),
      sfx: clampVolume(next.sfx, this.volumes.sfx),
    };
    saveAudioVolumes(this.volumes);
    this.syncVolumeGains();
    return { ...this.volumes };
  }

  public setActive(active: boolean): void {
    this.active = active;
    this.syncVolumeGains();
  }

  public setMuted(muted: boolean): void {
    this.muted = muted;
    this.syncVolumeGains();
  }

  public toggleMute(): boolean {
    this.setMuted(!this.muted);
    return this.muted;
  }

  /** 설정 모달에서 로비/일시정지 여부와 무관하게 현재 볼륨을 미리 들어볼 수 있는 테스트 신호음을 재생한다. */
  public playTestTone(): void {
    this.unlock();
    if (!this.unlocked || !this.ctx || this.muted) return;
    const now = this.ctx.currentTime;
    const level = Math.max(0.02, 0.3 * this.volumes.master * Math.max(0.25, this.volumes.sfx));
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(520, now);
    osc.frequency.setValueAtTime(780, now + 0.09);
    gain.gain.setValueAtTime(level, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.24);
    osc.connect(gain);
    gain.connect(this.ctx.destination);
    osc.start(now);
    osc.stop(now + 0.25);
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
    if (!this.unlocked || !this.ctx || !this.sfxBus || this.muted || !this.active) return;
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = isGo ? 'triangle' : 'sine';
    osc.frequency.setValueAtTime(isGo ? 880 : 440, now);
    gain.gain.setValueAtTime(0.32, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + (isGo ? 0.35 : 0.16));
    osc.connect(gain);
    gain.connect(this.sfxBus);
    osc.start(now);
    osc.stop(now + (isGo ? 0.36 : 0.18));
  }

  public playDrsChime(open: boolean): void {
    if (!this.unlocked || !this.ctx || !this.sfxBus || this.muted || !this.active) return;
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(open ? 660 : 520, now);
    osc.frequency.linearRampToValueAtTime(open ? 990 : 390, now + 0.09);
    gain.gain.setValueAtTime(0.18, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.12);
    osc.connect(gain);
    gain.connect(this.sfxBus);
    osc.start(now);
    osc.stop(now + 0.13);
  }

  public playCollisionThud(intensity: number): void {
    if (!this.unlocked || !this.ctx || !this.sfxBus || this.muted || !this.active) return;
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
    gain.connect(this.sfxBus);
    osc.start(now);
    osc.stop(now + 0.17);
  }

  /** 피트스톱 타이어 탈거·장착 시 공압 휠건(Wheel Gun) 효과음을 재생한다. */
  public playWheelGun(): void {
    if (!this.unlocked || !this.ctx || !this.sfxBus || this.muted || !this.active) return;
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const filter = this.ctx.createBiquadFilter();
    const gain = this.ctx.createGain();
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(1150, now);
    osc.frequency.linearRampToValueAtTime(2150, now + 0.09);
    osc.frequency.exponentialRampToValueAtTime(860, now + 0.24);
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(1750, now);
    filter.Q.setValueAtTime(2.2, now);
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(0.26, now + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.25);
    osc.connect(filter);
    filter.connect(gain);
    gain.connect(this.sfxBus);
    osc.start(now);
    osc.stop(now + 0.26);
  }

  /** F1 레이스 엔지니어 무전 수신 시작 시 짧은 듀얼 톤 비프음을 재생한다. */
  public playRadioBeep(): void {
    if (!this.unlocked || !this.ctx || !this.sfxBus || this.muted || !this.active) return;
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(1420, now);
    osc.frequency.setValueAtTime(1860, now + 0.045);
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(0.14, now + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.095);
    osc.connect(gain);
    gain.connect(this.sfxBus);
    osc.start(now);
    osc.stop(now + 0.1);
  }
}
