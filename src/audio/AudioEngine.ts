import type { CarState } from '../physics/CarPhysics';

/** 마스터 / 엔진 / 효과음 채널 및 팀 라디오 음성 설정 */
export interface AudioVolumeSettings {
  master: number;
  engine: number;
  sfx: number;
  radioVoice: boolean;
}

export const DEFAULT_AUDIO_VOLUMES: AudioVolumeSettings = {
  master: 0.85,
  engine: 0.85,
  sfx: 0.9,
  radioVoice: true,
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
      radioVoice:
        typeof parsed.radioVoice === 'boolean'
          ? parsed.radioVoice
          : DEFAULT_AUDIO_VOLUMES.radioVoice,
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
  private rainGain: GainNode | null = null;
  private wetSprayGain: GainNode | null = null;
  private wetSprayFilter: BiquadFilterNode | null = null;
  private noiseBuffer: AudioBuffer | null = null;
  private radioStartBuffer: AudioBuffer | null = null;
  private radioStartLoadPromise: Promise<AudioBuffer | null> | null = null;
  private activeRadioStartSource: AudioBufferSourceNode | null = null;
  private radioSpeechTimer: number | null = null;
  private radioCloseTimer: number | null = null;
  private podiumAudioTimer: number | null = null;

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

      // 빗소리(Rain Ambience) 루프 채널
      const rainSource = ctx.createBufferSource();
      rainSource.buffer = noiseBuffer;
      rainSource.loop = true;
      const rainFilter = ctx.createBiquadFilter();
      rainFilter.type = 'bandpass';
      rainFilter.frequency.value = 1150;
      rainFilter.Q.value = 0.6;
      const rainGain = ctx.createGain();
      rainGain.gain.value = 0;
      rainSource.connect(rainFilter);
      rainFilter.connect(rainGain);
      rainGain.connect(sfxBus);
      rainSource.start();

      // 젖은 노면 타이어 배수음(Wet Spray) 루프 채널
      const wetSpraySource = ctx.createBufferSource();
      wetSpraySource.buffer = noiseBuffer;
      wetSpraySource.loop = true;
      const wetSprayFilter = ctx.createBiquadFilter();
      wetSprayFilter.type = 'bandpass';
      wetSprayFilter.frequency.value = 1100;
      wetSprayFilter.Q.value = 1.1;
      const wetSprayGain = ctx.createGain();
      wetSprayGain.gain.value = 0;
      wetSpraySource.connect(wetSprayFilter);
      wetSprayFilter.connect(wetSprayGain);
      wetSprayGain.connect(sfxBus);
      wetSpraySource.start();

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
      this.rainGain = rainGain;
      this.wetSprayGain = wetSprayGain;
      this.wetSprayFilter = wetSprayFilter;
      this.noiseBuffer = noiseBuffer;
      this.unlocked = true;
      void this.loadRadioStartBuffer();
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

  /** 마스터/엔진/효과음 볼륨 및 팀 라디오 음성 설정을 업데이트하고 영구 저장한다. */
  public setVolumes(next: Partial<AudioVolumeSettings>): AudioVolumeSettings {
    this.volumes = {
      master: clampVolume(next.master, this.volumes.master),
      engine: clampVolume(next.engine, this.volumes.engine),
      sfx: clampVolume(next.sfx, this.volumes.sfx),
      radioVoice:
        typeof next.radioVoice === 'boolean' ? next.radioVoice : this.volumes.radioVoice,
    };
    if (!this.volumes.radioVoice) {
      this.stopRadioVoice();
    }
    saveAudioVolumes(this.volumes);
    this.syncVolumeGains();
    return { ...this.volumes };
  }

  public setActive(active: boolean): void {
    this.active = active;
    if (!active) {
      this.stopRadioVoice();
    }
    this.syncVolumeGains();
  }

  public setMuted(muted: boolean): void {
    this.muted = muted;
    if (muted) {
      this.stopRadioVoice();
      this.stopPodiumAudio();
    }
    this.syncVolumeGains();
  }

  /** 예약된 포디움 샴페인 효과음 타이머를 중단한다. */
  public stopPodiumAudio(): void {
    if (this.podiumAudioTimer !== null) {
      window.clearTimeout(this.podiumAudioTimer);
      this.podiumAudioTimer = null;
    }
  }

  /** 재생 중인 팀 라디오 효과음·음성 합성 및 예약 타이머를 즉시 중단한다. */
  public stopRadioVoice(): void {
    if (this.radioSpeechTimer !== null) {
      window.clearTimeout(this.radioSpeechTimer);
      this.radioSpeechTimer = null;
    }
    if (this.radioCloseTimer !== null) {
      window.clearTimeout(this.radioCloseTimer);
      this.radioCloseTimer = null;
    }
    if (this.activeRadioStartSource) {
      try {
        this.activeRadioStartSource.stop();
      } catch {
        // 이미 종료된 노드 예외 무시
      }
      try {
        this.activeRadioStartSource.disconnect();
      } catch {
        // 연결 해제 예외 무시
      }
      this.activeRadioStartSource = null;
    }
    try {
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
    } catch {
      // 일부 브라우저 컨텍스트의 speechSynthesis 예외 무시
    }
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

  public update(car: CarState, rainIntensity = 0): void {
    if (!this.unlocked || !this.ctx || !this.engineOsc1 || !this.engineOsc2 || !this.engineFilter || !this.engineGain) {
      return;
    }

    const now = this.ctx.currentTime;
    if (car.retired) {
      this.engineGain.gain.setTargetAtTime(0, now, 0.06);
      if (this.skidGain) this.skidGain.gain.setTargetAtTime(0, now, 0.05);
      if (this.kerbGain) this.kerbGain.gain.setTargetAtTime(0, now, 0.05);
      if (this.gravelGain) this.gravelGain.gain.setTargetAtTime(0, now, 0.05);
      if (this.wetSprayGain) this.wetSprayGain.gain.setTargetAtTime(0, now, 0.05);
      if (this.rainGain) {
        this.rainGain.gain.setTargetAtTime(Math.max(0, Math.min(1, rainIntensity)) * 0.16, now, 0.08);
      }
      return;
    }

    const rpmNorm = Math.max(0, Math.min(1.15, (car.rpm - 4000) / 9500));
    const throttle = Math.max(0, Math.min(1, car.throttle));
    const slip = Math.max(0, Math.min(1, car.slipRatio));
    const kerb = Math.max(0, Math.min(1, car.kerbIntensity));
    const baseFreq = 68 + rpmNorm * 235;

    this.engineOsc1.frequency.setTargetAtTime(baseFreq, now, 0.025);
    this.engineOsc2.frequency.setTargetAtTime(baseFreq * 1.98, now, 0.025);
    this.engineFilter.frequency.setTargetAtTime(380 + rpmNorm * 1650 + throttle * 650, now, 0.03);
    this.engineGain.gain.setTargetAtTime(0.18 + throttle * 0.28 + rpmNorm * 0.12, now, 0.03);

    const wet = Math.max(0, Math.min(1, car.trackWetness ?? 0));
    if (this.skidGain) {
      this.skidGain.gain.setTargetAtTime(slip * 0.22 * (1 - wet * 0.45), now, 0.03);
    }
    if (this.kerbGain) {
      this.kerbGain.gain.setTargetAtTime(kerb * 0.16, now, 0.02);
    }
    if (this.gravelGain) {
      const gravelLevel =
        car.surface === 'gravel' && car.speedMps > 3
          ? Math.min(0.32, (car.speedMps / 45) * 0.32)
          : 0;
      this.gravelGain.gain.setTargetAtTime(gravelLevel, now, 0.03);
    }
    if (this.rainGain) {
      const rainLevel = Math.max(0, Math.min(1, rainIntensity)) * 0.16;
      this.rainGain.gain.setTargetAtTime(rainLevel, now, 0.08);
    }
    if (this.wetSprayGain && this.wetSprayFilter) {
      const sprayLevel =
        wet > 0.08 && car.speedMps > 5
          ? wet *
            Math.min(1, car.speedMps / 72) *
            (car.surface === 'asphalt' || car.surface === 'kerb' ? 0.24 : 0.1)
          : 0;
      const sprayFreq = 750 + Math.min(1, car.speedMps / 85) * 1500;
      this.wetSprayFilter.frequency.setTargetAtTime(sprayFreq, now, 0.05);
      this.wetSprayGain.gain.setTargetAtTime(sprayLevel, now, 0.05);
    }
  }

  /** 피트스톱 QTE 시퀀스 입력 및 타이밍 바 판정 피드백 효과음을 재생한다. */
  public playQteFeedback(result: 'hit' | 'perfect' | 'good' | 'bad'): void {
    if (!this.unlocked || !this.ctx || !this.sfxBus || this.muted || !this.active) return;
    const now = this.ctx.currentTime;
    if (result === 'hit') {
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(660, now);
      osc.frequency.linearRampToValueAtTime(880, now + 0.06);
      gain.gain.setValueAtTime(0.16, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.08);
      osc.connect(gain);
      gain.connect(this.sfxBus);
      osc.start(now);
      osc.stop(now + 0.09);
    } else if (result === 'perfect') {
      for (const [idx, freq] of [880, 1320].entries()) {
        const osc = this.ctx.createOscillator();
        const gain = this.ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(freq, now + idx * 0.05);
        gain.gain.setValueAtTime(0.2, now + idx * 0.05);
        gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.05 + 0.18);
        osc.connect(gain);
        gain.connect(this.sfxBus);
        osc.start(now + idx * 0.05);
        osc.stop(now + idx * 0.05 + 0.19);
      }
    } else if (result === 'good') {
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(740, now);
      gain.gain.setValueAtTime(0.18, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.14);
      osc.connect(gain);
      gain.connect(this.sfxBus);
      osc.start(now);
      osc.stop(now + 0.15);
    } else {
      const osc = this.ctx.createOscillator();
      const filter = this.ctx.createBiquadFilter();
      const gain = this.ctx.createGain();
      osc.type = 'sawtooth';
      osc.frequency.setValueAtTime(180, now);
      osc.frequency.linearRampToValueAtTime(125, now + 0.18);
      filter.type = 'lowpass';
      filter.frequency.setValueAtTime(620, now);
      gain.gain.setValueAtTime(0.2, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.2);
      osc.connect(filter);
      filter.connect(gain);
      gain.connect(this.sfxBus);
      osc.start(now);
      osc.stop(now + 0.21);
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

  /** 무전 송수신 전후에 짧은 치직(스퀠치) 노이즈를 출력한다. */
  private playRadioSquelch(durationSec: number, gainPeak: number, bypassActive = false): void {
    if (!this.unlocked || !this.ctx || !this.noiseBuffer || this.muted) return;
    if (!bypassActive && !this.active) return;

    const now = this.ctx.currentTime;
    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    const filter = this.ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(1850, now);
    filter.Q.setValueAtTime(2.4, now);

    const gain = this.ctx.createGain();
    const outLevel = bypassActive
      ? gainPeak * Math.max(0.25, this.volumes.master * Math.max(0.3, this.volumes.sfx))
      : gainPeak;
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(Math.max(0.002, outLevel), now + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.001, now + durationSec);

    src.connect(filter);
    filter.connect(gain);
    gain.connect(bypassActive || !this.sfxBus ? this.ctx.destination : this.sfxBus);
    src.start(now, Math.random() * 0.8, durationSec + 0.02);
  }

  /** Vite BASE_URL을 반영한 라디오 시작 효과음 MP3 경로를 반환한다. */
  private getRadioStartUrl(): string {
    const env = (import.meta as unknown as { env?: { BASE_URL?: string } }).env;
    const base = env?.BASE_URL ?? '/';
    return `${base}audio/radio-start.mp3`;
  }

  /** 라디오 시작 효과음(MP3)을 비동기로 불러와 AudioBuffer로 디코딩·캐시한다. */
  private loadRadioStartBuffer(): Promise<AudioBuffer | null> {
    if (this.radioStartBuffer) {
      return Promise.resolve(this.radioStartBuffer);
    }
    if (this.radioStartLoadPromise) {
      return this.radioStartLoadPromise;
    }
    if (!this.ctx || typeof window === 'undefined' || typeof fetch !== 'function') {
      return Promise.resolve(null);
    }

    const ctx = this.ctx;
    this.radioStartLoadPromise = fetch(this.getRadioStartUrl())
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.arrayBuffer();
      })
      .then((arr) => ctx.decodeAudioData(arr))
      .then((decoded) => {
        this.radioStartBuffer = decoded;
        return decoded;
      })
      .catch(() => {
        this.radioStartLoadPromise = null;
        return null;
      });

    return this.radioStartLoadPromise;
  }

  /** 디코딩된 라디오 시작 MP3 버퍼를 재생하고 재생 길이(초)를 반환한다. */
  private playBufferedRadioStart(buffer: AudioBuffer, bypassActive: boolean): number {
    if (!this.unlocked || !this.ctx || this.muted) return 0;
    if (!bypassActive && !this.active) return 0;

    if (this.activeRadioStartSource) {
      try {
        this.activeRadioStartSource.stop();
      } catch {
        // 무시
      }
      try {
        this.activeRadioStartSource.disconnect();
      } catch {
        // 무시
      }
      this.activeRadioStartSource = null;
    }

    const source = this.ctx.createBufferSource();
    source.buffer = buffer;

    const gain = this.ctx.createGain();
    const outLevel = bypassActive
      ? Math.max(0.08, 0.72 * this.volumes.master * Math.max(0.35, this.volumes.sfx))
      : 0.78;
    gain.gain.value = outLevel;

    const dest = bypassActive || !this.sfxBus ? this.ctx.destination : this.sfxBus;
    source.connect(gain);
    gain.connect(dest);
    source.onended = () => {
      if (this.activeRadioStartSource === source) {
        this.activeRadioStartSource = null;
      }
    };
    this.activeRadioStartSource = source;
    source.start(this.ctx.currentTime);
    return buffer.duration;
  }

  /** 오디오 파일 로드 실패 시 사용하는 폴백 합성 무전 비프음과 스퀠치 노이즈를 재생한다. */
  private playSynthRadioBeep(
    tone: 'info' | 'warn' | 'urgent' = 'info',
    bypassActive = false
  ): void {
    if (!this.unlocked || !this.ctx || this.muted) return;
    if (!bypassActive && !this.active) return;
    const dest = bypassActive || !this.sfxBus ? this.ctx.destination : this.sfxBus;
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = 'sine';
    const f1 = tone === 'urgent' ? 1520 : 1420;
    const f2 = tone === 'urgent' ? 2040 : 1860;
    osc.frequency.setValueAtTime(f1, now);
    osc.frequency.setValueAtTime(f2, now + 0.045);
    const peak = bypassActive
      ? Math.max(0.02, 0.16 * this.volumes.master * Math.max(0.25, this.volumes.sfx))
      : 0.16;
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(peak, now + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.1);
    osc.connect(gain);
    gain.connect(dest);
    osc.start(now);
    osc.stop(now + 0.11);

    this.playRadioSquelch(0.06, 0.09, bypassActive);
  }

  /** F1 레이스 엔지니어 무전 수신 시작 효과음(MP3 우선, 미로드 시 합성 폴백)을 재생한다. */
  public playRadioBeep(
    tone: 'info' | 'warn' | 'urgent' = 'info',
    bypassActive = false
  ): void {
    if (!this.unlocked || !this.ctx || this.muted) return;
    if (!bypassActive && !this.active) return;
    if (this.radioStartBuffer) {
      this.playBufferedRadioStart(this.radioStartBuffer, bypassActive);
    } else {
      this.playSynthRadioBeep(tone, bypassActive);
      void this.loadRadioStartBuffer();
    }
  }

  /** 무전 송신 종료 시 짧은 하강 클로즈 비프와 스퀠치 컷을 재생한다. */
  private playRadioCloseBeep(bypassActive = false): void {
    if (!this.unlocked || !this.ctx || this.muted) return;
    if (!bypassActive && !this.active) return;
    const dest = bypassActive || !this.sfxBus ? this.ctx.destination : this.sfxBus;
    const now = this.ctx.currentTime;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(1320, now);
    osc.frequency.setValueAtTime(980, now + 0.035);
    const peak = bypassActive
      ? Math.max(0.015, 0.11 * this.volumes.master * Math.max(0.25, this.volumes.sfx))
      : 0.11;
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.linearRampToValueAtTime(peak, now + 0.008);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.075);
    osc.connect(gain);
    gain.connect(dest);
    osc.start(now);
    osc.stop(now + 0.08);

    this.playRadioSquelch(0.045, 0.07, bypassActive);
  }

  /** 팀 라디오 무전 수신 시작 효과음(MP3)과 함께 엔지니어 한국어 음성(TTS)을 순차 재생한다. */
  public playRadioMessage(
    text?: string,
    tone: 'info' | 'warn' | 'urgent' = 'info',
    bypassActive = false
  ): void {
    if (this.muted) return;
    if (!bypassActive && !this.active) return;

    this.stopRadioVoice();

    const startPlayback = (buffer: AudioBuffer | null): void => {
      if (this.muted) return;
      if (!bypassActive && !this.active) return;

      let dur = 0.14;
      if (buffer) {
        dur = this.playBufferedRadioStart(buffer, bypassActive);
      } else {
        this.playSynthRadioBeep(tone, bypassActive);
      }

      if (
        this.volumes.radioVoice &&
        text &&
        typeof window !== 'undefined' &&
        'speechSynthesis' in window
      ) {
        const delayMs = buffer
          ? Math.round(Math.min(0.95, Math.max(0.25, dur * 0.82)) * 1000)
          : 90;
        this.radioSpeechTimer = window.setTimeout(() => {
          this.radioSpeechTimer = null;
          if (this.muted || (!bypassActive && !this.active)) return;
          try {
            const synth = window.speechSynthesis;
            synth.cancel();
            const utter = new SpeechSynthesisUtterance(text);
            utter.lang = 'ko-KR';
            const koVoice = synth.getVoices().find((v) => v.lang.toLowerCase().startsWith('ko'));
            if (koVoice) {
              utter.voice = koVoice;
            }
            utter.rate = tone === 'urgent' ? 1.18 : 1.12;
            utter.pitch = 0.96;
            utter.volume = Math.max(
              0.12,
              Math.min(1, this.volumes.master * Math.max(0.35, this.volumes.sfx))
            );
            utter.onend = () => {
              this.playRadioCloseBeep(bypassActive);
            };
            synth.speak(utter);
          } catch {
            // 음성 합성 미지원 환경에서는 비프음만 재생
          }
        }, delayMs);
      } else if (text) {
        const closeDelayMs = Math.round(dur * 1000) + 120;
        this.radioCloseTimer = window.setTimeout(() => {
          this.radioCloseTimer = null;
          this.playRadioCloseBeep(bypassActive);
        }, closeDelayMs);
      }
    };

    if (this.radioStartBuffer) {
      startPlayback(this.radioStartBuffer);
    } else {
      void this.loadRadioStartBuffer().then((buf) => startPlayback(buf));
    }
  }

  /** 설정 모달 오디오 탭에서 팀 라디오 효과음 및 음성을 미리 테스트한다. */
  public playRadioTest(): void {
    this.unlock();
    this.playRadioMessage('라디오 체크, 들리십니까? 피트 전략 준비 완료했습니다.', 'info', true);
  }

  /** 포디움 세리머니 진입 시 시상식 팡파레 브라스 코드와 2.2초 후 샴페인 팝·분사 효과음을 재생한다. */
  public playPodiumFanfare(): void {
    this.unlock();
    if (!this.unlocked || !this.ctx || this.muted) return;

    this.stopPodiumAudio();
    const ctx = this.ctx;
    const now = ctx.currentTime;
    const baseGain = Math.max(0.03, 0.24 * this.volumes.master * Math.max(0.3, this.volumes.sfx));

    // C5 -> E5 -> G5 -> C6 승리의 브라스 팡파레 아르페지오 & 화음
    const notes: Array<{ freq: number; delay: number; dur: number; peak: number }> = [
      { freq: 523.25, delay: 0.0, dur: 0.26, peak: 0.72 },
      { freq: 659.25, delay: 0.16, dur: 0.26, peak: 0.76 },
      { freq: 783.99, delay: 0.32, dur: 0.3, peak: 0.82 },
      { freq: 1046.5, delay: 0.5, dur: 1.35, peak: 1.0 },
      { freq: 783.99, delay: 0.5, dur: 1.3, peak: 0.65 },
      { freq: 523.25, delay: 0.5, dur: 1.3, peak: 0.65 },
    ];

    for (const n of notes) {
      const osc = ctx.createOscillator();
      const filter = ctx.createBiquadFilter();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(n.freq, now + n.delay);
      filter.type = 'lowpass';
      filter.frequency.setValueAtTime(2600, now + n.delay);

      gain.gain.setValueAtTime(0.001, now + n.delay);
      gain.gain.linearRampToValueAtTime(baseGain * n.peak, now + n.delay + 0.03);
      gain.gain.exponentialRampToValueAtTime(0.001, now + n.delay + n.dur);

      osc.connect(filter);
      filter.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + n.delay);
      osc.stop(now + n.delay + n.dur + 0.03);
    }

    // 2.2초 시점 샴페인 코르크 팝 + 쉬이익 스프레이 효과음
    this.podiumAudioTimer = window.setTimeout(() => {
      this.podiumAudioTimer = null;
      if (!this.unlocked || !this.ctx || this.muted) return;
      const t = this.ctx.currentTime;
      const popLevel = Math.max(0.03, 0.26 * this.volumes.master * Math.max(0.3, this.volumes.sfx));

      const popOsc = this.ctx.createOscillator();
      const popGain = this.ctx.createGain();
      popOsc.type = 'sine';
      popOsc.frequency.setValueAtTime(210, t);
      popOsc.frequency.exponentialRampToValueAtTime(62, t + 0.09);
      popGain.gain.setValueAtTime(popLevel, t);
      popGain.gain.exponentialRampToValueAtTime(0.001, t + 0.11);
      popOsc.connect(popGain);
      popGain.connect(this.ctx.destination);
      popOsc.start(t);
      popOsc.stop(t + 0.12);

      if (this.noiseBuffer) {
        const spraySrc = this.ctx.createBufferSource();
        spraySrc.buffer = this.noiseBuffer;
        const hp = this.ctx.createBiquadFilter();
        hp.type = 'highpass';
        hp.frequency.setValueAtTime(2400, t);
        const sprayGain = this.ctx.createGain();
        sprayGain.gain.setValueAtTime(0.001, t + 0.05);
        sprayGain.gain.linearRampToValueAtTime(popLevel * 0.55, t + 0.16);
        sprayGain.gain.exponentialRampToValueAtTime(0.001, t + 1.15);
        spraySrc.connect(hp);
        hp.connect(sprayGain);
        sprayGain.connect(this.ctx.destination);
        spraySrc.start(t + 0.04, 0, 1.2);
      }
    }, 2200);
  }
}
