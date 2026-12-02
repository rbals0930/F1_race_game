import type { CarState } from '../physics/CarPhysics';
import type { SurfaceType } from '../track/types';
import { cloneGamepadSettings, findActiveGamepad, type GamepadSettings } from './GamepadConfig';

/** 브라우저별 진동 액추에이터 API 호환 인터페이스 */
interface HapticActuatorLike {
  playEffect?: (
    type: string,
    params: {
      startDelay?: number;
      duration: number;
      weakMagnitude: number;
      strongMagnitude: number;
    }
  ) => Promise<unknown> | void;
  pulse?: (value: number, duration: number) => Promise<unknown> | void;
  reset?: () => Promise<unknown> | void;
}

type GamepadWithHaptics = Gamepad & {
  vibrationActuator?: HapticActuatorLike | null;
  hapticActuators?: readonly HapticActuatorLike[] | null;
};

interface TestSequenceStep {
  kind: SurfaceType | 'kerb' | 'engine' | 'collision';
  label: string;
  activeSec: number;
  gapSec: number;
}

/** 설정 모달 '진동 테스트' 버튼용 5종 순차 시퀀스 정의 */
const TEST_STEPS: readonly TestSequenceStep[] = [
  { kind: 'engine', label: '엔진 RPM', activeSec: 0.95, gapSec: 0.22 },
  { kind: 'kerb', label: '연석', activeSec: 0.75, gapSec: 0.22 },
  { kind: 'grass', label: '잔디', activeSec: 0.85, gapSec: 0.22 },
  { kind: 'gravel', label: '자갈', activeSec: 0.85, gapSec: 0.22 },
  { kind: 'collision', label: '충돌', activeSec: 0.36, gapSec: 0.15 },
];

/**
 * Web Gamepad Haptic API(`dual-rumble`) 기반 컨트롤러 진동 피드백 제어기.
 * 엔진 RPM·스로틀 부하 연동 진동과 연석·잔디(불규칙)·자갈(불규칙) 노면 진동,
 * 기어 변속 킥, 강제동·슬립, 충돌 진동 및 5종 순차 테스트 시퀀스를 지원한다.
 */
export class GamepadHaptics {
  private settings: GamepadSettings;
  private impulseTimer = 0;
  private lastSendTime = 0;
  private isVibrating = false;
  private phaseTime = 0;

  // 블루투스 끊김 방지를 위한 지수 평활 및 상태 추적 필드
  private smoothedWeak = 0;
  private smoothedStrong = 0;
  private prevGear = 1;
  private shiftKickTimer = 0;
  private lastSentWeak = 0;
  private lastSentStrong = 0;

  // 잔디·자갈 불규칙 요철용 독립 랜덤 보간 상태
  private grassStrongTarget = 0.85;
  private grassStrongCurrent = 0.85;
  private grassStrongTimer = 0;
  private grassWeakTarget = 0.85;
  private grassWeakCurrent = 0.85;
  private grassWeakTimer = 0;

  private gravelStrongTarget = 0.9;
  private gravelStrongCurrent = 0.9;
  private gravelStrongTimer = 0;
  private gravelWeakTarget = 0.88;
  private gravelWeakCurrent = 0.88;
  private gravelWeakTimer = 0;

  // 5종 순차 진동 테스트 시퀀스 상태
  private testActive = false;
  private testStepIdx = 0;
  private testElapsed = 0;
  private testCollisionFired = false;
  private testGapStopped = false;
  private onTestStepChange: ((label: string | null) => void) | null = null;

  constructor(initialSettings: GamepadSettings) {
    this.settings = cloneGamepadSettings(initialSettings);
  }

  /** 진동 활성화 여부 및 강도 설정을 갱신한다. */
  public setSettings(next: GamepadSettings): void {
    this.settings = cloneGamepadSettings(next);
    if (!this.settings.rumbleEnabled) {
      if (this.testActive) {
        this.stopTestSequence();
      } else {
        this.stop();
      }
      return;
    }
    if (this.settings.rumbleStrength <= 0.01 && !this.testActive) {
      this.stop();
    }
  }

  /** 현재 활성 컨트롤러의 진동 액추에이터를 조회한다. */
  private getActuator(): HapticActuatorLike | null {
    const gp = findActiveGamepad() as GamepadWithHaptics | null;
    if (!gp) return null;
    return gp.vibrationActuator ?? gp.hapticActuators?.[0] ?? null;
  }

  /** 브라우저 지원 방식(`playEffect` 우선, 미지원 시 `pulse` 폴백)으로 진동을 전송한다. */
  private sendEffect(durationMs: number, weak: number, strong: number): void {
    const actuator = this.getActuator();
    if (!actuator) return;

    const w = Math.max(0, Math.min(1, weak));
    const s = Math.max(0, Math.min(1, strong));

    try {
      if (typeof actuator.playEffect === 'function') {
        const res = actuator.playEffect('dual-rumble', {
          startDelay: 0,
          duration: durationMs,
          weakMagnitude: w,
          strongMagnitude: s,
        });
        if (res && typeof (res as Promise<unknown>).catch === 'function') {
          (res as Promise<unknown>).catch(() => {});
        }
        this.isVibrating = w > 0.01 || s > 0.01;
        return;
      }

      if (typeof actuator.pulse === 'function') {
        const combined = Math.max(w, s);
        const res = actuator.pulse(combined, durationMs);
        if (res && typeof (res as Promise<unknown>).catch === 'function') {
          (res as Promise<unknown>).catch(() => {});
        }
        this.isVibrating = combined > 0.01;
      }
    } catch {
      // 진동 미지원 환경이나 권한 제한 오류는 조용히 무시한다.
    }
  }

  /** 잔디·자갈 노면용 비주기 불규칙 요철 계수를 독립 타이머로 갱신하고 부드럽게 보간한다. */
  private advanceRoughness(dt: number): void {
    // 잔디: 90~220ms / 80~200ms 완만한 불규칙 덜컹거림
    this.grassStrongTimer -= dt;
    if (this.grassStrongTimer <= 0) {
      this.grassStrongTimer = 0.09 + Math.random() * 0.13;
      this.grassStrongTarget = 0.58 + Math.random() * 0.57;
    }
    this.grassStrongCurrent += (this.grassStrongTarget - this.grassStrongCurrent) * Math.min(1, dt * 12);

    this.grassWeakTimer -= dt;
    if (this.grassWeakTimer <= 0) {
      this.grassWeakTimer = 0.08 + Math.random() * 0.12;
      this.grassWeakTarget = 0.55 + Math.random() * 0.55;
    }
    this.grassWeakCurrent += (this.grassWeakTarget - this.grassWeakCurrent) * Math.min(1, dt * 13);

    // 자갈: 65~150ms / 60~140ms 빠른 불규칙 튐 + 22% 확률 돌발 스파이크
    this.gravelStrongTimer -= dt;
    if (this.gravelStrongTimer <= 0) {
      this.gravelStrongTimer = 0.065 + Math.random() * 0.085;
      this.gravelStrongTarget =
        Math.random() < 0.22 ? 1.22 : 0.5 + Math.random() * 0.68;
    }
    this.gravelStrongCurrent +=
      (this.gravelStrongTarget - this.gravelStrongCurrent) * Math.min(1, dt * 18);

    this.gravelWeakTimer -= dt;
    if (this.gravelWeakTimer <= 0) {
      this.gravelWeakTimer = 0.06 + Math.random() * 0.08;
      this.gravelWeakTarget = 0.48 + Math.random() * 0.66;
    }
    this.gravelWeakCurrent +=
      (this.gravelWeakTarget - this.gravelWeakCurrent) * Math.min(1, dt * 18);
  }

  /**
   * 엔진 RPM과 스로틀 부하에 연동되는 진동을 계산한다.
   * 정차 아이들 상태에서는 손 피로 방지를 위해 진동을 끄고, 레드존(12,000+ RPM)에서 변속감을 강조한다.
   */
  private computeEngineRpmTargets(
    rpm: number,
    throttle: number
  ): { weak: number; strong: number } {
    if (rpm < 4800 && throttle < 0.05) {
      return { weak: 0, strong: 0 };
    }

    const rpmNorm = Math.max(0, Math.min(1, (rpm - 4500) / 8800));
    const load = 0.55 + 0.45 * Math.max(0, Math.min(1, throttle));

    let weak = 0.26 + 0.22 * Math.pow(rpmNorm, 1.15) * load;
    if (rpmNorm > 0.85) {
      weak += ((rpmNorm - 0.85) / 0.15) * 0.06;
    }
    const strong = 0.1 + 0.12 * Math.pow(rpmNorm, 1.3) * load;

    return {
      weak: Math.min(0.6, weak),
      strong: Math.min(0.28, strong),
    };
  }

  /** 비포장(잔디/자갈) 및 연석 노면 이탈 시의 목표 듀얼 모터 강도를 계산한다. */
  private computeSurfaceTargets(
    surface: SurfaceType | 'kerb',
    speedMps: number,
    kerbIntensity: number
  ): { weak: number; strong: number } {
    let weak = 0;
    let strong = 0;

    // 1. 잔디: 저주파 중심, 비주기 불규칙 출렁임
    if (surface === 'grass' && speedMps > 1.5) {
      const vScale = Math.min(1, speedMps / 28);
      strong = Math.max(
        strong,
        Math.min(0.82, (0.52 + 0.16 * vScale) * this.grassStrongCurrent)
      );
      weak = Math.max(weak, Math.min(0.56, (0.32 + 0.12 * vScale) * this.grassWeakCurrent));
    }

    // 2. 자갈 트랩: 가장 거칠고 강력한 불규칙 요철 끌림
    if (surface === 'gravel' && speedMps > 1.0) {
      const vScale = Math.min(1, speedMps / 22);
      strong = Math.max(
        strong,
        Math.min(1.0, (0.82 + 0.18 * vScale) * this.gravelStrongCurrent)
      );
      weak = Math.max(weak, Math.min(0.95, (0.7 + 0.22 * vScale) * this.gravelWeakCurrent));
    }

    // 3. 연석: 규칙적인 6.5Hz 요철 리듬
    if (surface === 'kerb' || kerbIntensity > 0.05) {
      const effKerb = surface === 'kerb' ? Math.max(0.75, kerbIntensity) : kerbIntensity;
      const pulse = 0.76 + 0.24 * Math.sin(this.phaseTime * Math.PI * 2 * 6.5);
      weak = Math.max(weak, (0.65 + 0.2 * effKerb) * pulse);
      strong = Math.max(strong, (0.48 + 0.2 * effKerb) * pulse);
    }

    return { weak, strong };
  }

  /**
   * 매 시뮬레이션 프레임마다 엔진 RPM, 노면(잔디/자갈/연석), 기어 변속, 제동·슬립에 따른
   * 연속 진동을 지수 평활(EMA)로 보간하고, 중첩(overlap) 주기로 끊김 없이 전송한다.
   */
  public updateContinuous(dt: number, state: CarState): void {
    this.phaseTime = (this.phaseTime + dt) % 1000;
    this.advanceRoughness(dt);

    // 기어 변속 시 짧은 토크 킥 감지
    if (
      state.gear !== this.prevGear &&
      state.gear >= 1 &&
      this.prevGear >= 1 &&
      state.speedMps > 8
    ) {
      this.shiftKickTimer = 0.055;
    }
    this.prevGear = state.gear;

    if (this.impulseTimer > 0) {
      this.impulseTimer = Math.max(0, this.impulseTimer - dt);
      return;
    }

    if (!this.settings.rumbleEnabled || this.settings.rumbleStrength <= 0.01) {
      if (this.isVibrating) this.stop();
      return;
    }

    const engine = this.computeEngineRpmTargets(state.rpm, state.throttle);
    const terrain = this.computeSurfaceTargets(
      state.surface,
      state.speedMps,
      state.kerbIntensity
    );

    let weak = Math.max(engine.weak, terrain.weak);
    let strong = Math.max(engine.strong, terrain.strong);

    // 타이어 슬립 및 강제동 피드백
    if (state.slipRatio > 0.08) {
      weak = Math.min(1.0, weak + state.slipRatio * 0.28);
      strong = Math.min(1.0, strong + state.slipRatio * 0.12);
    }
    if (state.brake > 0.65 && state.speedMps > 18) {
      weak = Math.min(1.0, weak + (state.brake - 0.65) * 0.35);
    }

    // 기어 변속 토크 킥
    if (this.shiftKickTimer > 0) {
      this.shiftKickTimer = Math.max(0, this.shiftKickTimer - dt);
      weak = Math.max(weak, 0.42);
      strong = Math.max(strong, 0.32);
    }

    // 지수 평활(EMA) 보간
    const wRate = weak > this.smoothedWeak ? 16 : 10;
    const sRate = strong > this.smoothedStrong ? 16 : 10;
    this.smoothedWeak += (weak - this.smoothedWeak) * Math.min(1, dt * wRate);
    this.smoothedStrong += (strong - this.smoothedStrong) * Math.min(1, dt * sRate);

    const outWeak = this.smoothedWeak * this.settings.rumbleStrength;
    const outStrong = this.smoothedStrong * this.settings.rumbleStrength;

    if (outWeak < 0.02 && outStrong < 0.02) {
      if (this.isVibrating) {
        this.stop();
      }
      return;
    }

    // 변화 폭에 따라 75ms / 120ms 간격으로 200ms 중첩 지속시간을 보내 블루투스 끊김 방지
    const now = performance.now();
    const delta = Math.max(
      Math.abs(outWeak - this.lastSentWeak),
      Math.abs(outStrong - this.lastSentStrong)
    );
    const minInterval = delta >= 0.07 ? 75 : 120;
    if (now - this.lastSendTime < minInterval) return;

    this.lastSendTime = now;
    this.lastSentWeak = outWeak;
    this.lastSentStrong = outStrong;
    this.sendEffect(200, outWeak, outStrong);
  }

  /** 차량 또는 가드레일 충돌 시 단발성 강한 충격 진동을 출력한다. */
  public triggerCollision(intensity: number): void {
    if (!this.settings.rumbleEnabled || this.settings.rumbleStrength <= 0.01) return;

    const clamped = Math.max(0.15, Math.min(1, intensity));
    const duration = Math.round(130 + clamped * 170);
    const strong = clamped * this.settings.rumbleStrength;
    const weak = Math.min(1, clamped * 0.85) * this.settings.rumbleStrength;

    this.impulseTimer = duration / 1000;
    this.lastSendTime = performance.now();
    this.lastSentWeak = weak;
    this.lastSentStrong = strong;
    this.sendEffect(duration, weak, strong);
  }

  /** 현재 5종 순차 진동 테스트가 실행 중인지 반환한다. */
  public isTestSequenceActive(): boolean {
    return this.testActive;
  }

  /** 엔진 RPM 스윕 → 연석 → 잔디 → 자갈 → 충돌 순으로 5종 진동을 체험하는 테스트 시퀀스를 시작하거나 중단한다. */
  public startOrToggleTestSequence(onStepChange?: (label: string | null) => void): void {
    if (this.testActive) {
      this.stopTestSequence();
      return;
    }

    this.stopMotorOnly();
    this.testActive = true;
    this.testStepIdx = 0;
    this.testElapsed = 0;
    this.testCollisionFired = false;
    this.testGapStopped = false;
    this.lastSendTime = 0;
    this.onTestStepChange = onStepChange ?? null;
    this.onTestStepChange?.(TEST_STEPS[0].label);
  }

  /** 실행 중인 진동 테스트 시퀀스를 즉시 중단하고 모터를 정지한다. */
  public stopTestSequence(): void {
    const wasActive = this.testActive;
    const cb = this.onTestStepChange;
    this.testActive = false;
    this.testStepIdx = 0;
    this.testElapsed = 0;
    this.testCollisionFired = false;
    this.testGapStopped = false;
    this.onTestStepChange = null;
    this.stopMotorOnly();
    if (wasActive) {
      cb?.(null);
    }
  }

  /** 설정 모달이 열려 있는 동안 5종 테스트 시퀀스의 각 단계를 시간에 맞춰 재생한다. */
  public updateTestSequence(dt: number): void {
    if (!this.testActive) return;

    this.phaseTime = (this.phaseTime + dt) % 1000;
    this.advanceRoughness(dt);

    const step = TEST_STEPS[this.testStepIdx];
    if (!step) {
      this.stopTestSequence();
      return;
    }

    this.testElapsed += dt;
    const str = Math.max(0.5, this.settings.rumbleStrength);

    if (this.testElapsed < step.activeSec) {
      if (step.kind === 'collision') {
        if (!this.testCollisionFired) {
          this.testCollisionFired = true;
          this.sendEffect(280, 0.85 * str, 1.0 * str);
        }
        return;
      }

      let targets: { weak: number; strong: number };
      if (step.kind === 'engine') {
        const progress = Math.min(1, this.testElapsed / step.activeSec);
        const simRpm = 5000 + progress * 8400;
        targets = this.computeEngineRpmTargets(simRpm, 1.0);
      } else {
        targets = this.computeSurfaceTargets(
          step.kind,
          26,
          step.kind === 'kerb' ? 0.9 : 0
        );
      }

      this.smoothedWeak += (targets.weak - this.smoothedWeak) * Math.min(1, dt * 18);
      this.smoothedStrong += (targets.strong - this.smoothedStrong) * Math.min(1, dt * 18);

      const now = performance.now();
      if (now - this.lastSendTime >= 70) {
        this.lastSendTime = now;
        this.sendEffect(180, this.smoothedWeak * str, this.smoothedStrong * str);
      }
      return;
    }

    if (this.testElapsed < step.activeSec + step.gapSec) {
      if (!this.testGapStopped) {
        this.testGapStopped = true;
        this.stopMotorOnly();
      }
      return;
    }

    this.testStepIdx += 1;
    this.testElapsed = 0;
    this.testCollisionFired = false;
    this.testGapStopped = false;
    this.lastSendTime = 0;

    if (this.testStepIdx >= TEST_STEPS.length) {
      this.stopTestSequence();
      return;
    }
    this.onTestStepChange?.(TEST_STEPS[this.testStepIdx].label);
  }

  /** 모터 출력 및 보간 상태만 정지한다 (테스트 시퀀스 플래그는 유지). */
  private stopMotorOnly(): void {
    this.impulseTimer = 0;
    this.isVibrating = false;
    this.smoothedWeak = 0;
    this.smoothedStrong = 0;
    this.shiftKickTimer = 0;
    this.lastSentWeak = 0;
    this.lastSentStrong = 0;

    const actuator = this.getActuator();
    if (!actuator) return;

    try {
      if (typeof actuator.reset === 'function') {
        const res = actuator.reset();
        if (res && typeof (res as Promise<unknown>).catch === 'function') {
          (res as Promise<unknown>).catch(() => {});
        }
        return;
      }
      this.sendEffect(10, 0, 0);
      this.isVibrating = false;
    } catch {
      // 무시
    }
  }

  /** 메뉴 진입·일시정지·컨트롤러 해제 시 진행 중인 진동을 즉시 정지한다. */
  public stop(): void {
    this.stopMotorOnly();
  }
}
