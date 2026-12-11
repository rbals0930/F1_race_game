import type { DrivingAssistLevel } from '../input/DrivingAssistConfig';
import type { ControlInput } from '../input/InputManager';
import { TrackSpline } from '../track/TrackSpline';
import type { SurfaceType, TeamDef, TrackProjection } from '../track/types';

// 3D 차량 메시(CarMeshBuilder.ts)의 실제 휠베이스 및 윤거/타이어 반폭과 일치시킨 물리 제원
const FRONT_AXLE_Z = 1.65;
const REAR_AXLE_Z = -1.55;
const WHEELBASE = FRONT_AXLE_Z - REAR_AXLE_Z; // 3.20m
const MAX_STEER_RAD = 0.24; // 일반 F1 서킷 기준 전 구간 공통 최대 조향각 (~13.8도)
const CAR_MASS = 798; // kg (최소 규정 중량 기준)
const CAR_IZ = 1050; // kg·m^2 (고속 요 스파이크 억제와 경쾌한 턴인의 균형 관성)

/** 파체카(Pacejka) 방식 매직 포뮬러 정규화 타이어 횡력 곡선: 피크 이후 과슬립 시 그립이 감쇄해 자연 언더스티어를 유발한다. */
function pacejkaForceNorm(alpha: number, B: number, C: number, E: number): number {
  const bx = B * alpha;
  return Math.sin(C * Math.atan(bx - E * (bx - Math.atan(bx))));
}
const CAR_HALF_WIDTH = 1.16;
const CAR_HALF_LENGTH = 2.68;
const CAR_CENTER_FWD_OFFSET = 0.25;
const BARRIER_WALL_OFFSET = 30.3;
/** 본선과 피트레인을 구분하는 콘크리트 피트월 물리·메시 공통 제원 */
export const PIT_WALL_START_S = -185;
export const PIT_WALL_END_S = 25;
export const PIT_WALL_EXTRA = 2.2;
export const PIT_WALL_HALF_THICK = 0.22;
const FRONT_WING_DURABILITY_MULT = 1.5; // 프론트윙 내구도 +50% 상향
const BASE_TIRE_WEAR_RATE = 0.00038 * 1.3; // 타이어 기본 마모 속도 +30% 상향

interface WheelSpec {
  readonly lx: number;
  readonly lz: number;
  readonly halfWidth: number;
  readonly isFront: boolean;
}

const WHEEL_SPECS: readonly WheelSpec[] = [
  { lx: -0.95, lz: FRONT_AXLE_Z, halfWidth: 0.17, isFront: true },
  { lx: 0.95, lz: FRONT_AXLE_Z, halfWidth: 0.17, isFront: true },
  { lx: -0.98, lz: REAR_AXLE_Z, halfWidth: 0.21, isFront: false },
  { lx: 0.98, lz: REAR_AXLE_Z, halfWidth: 0.21, isFront: false },
];

const SURFACE_PRIORITY: Record<SurfaceType, number> = {
  asphalt: 0,
  kerb: 1,
  grass: 2,
  gravel: 3,
};

export type TireCompound = 'soft' | 'medium' | 'hard' | 'intermediate' | 'wet';

/** 4바퀴 개별 타이어 온도 (°C) */
export interface WheelTemps {
  fl: number;
  fr: number;
  rl: number;
  rr: number;
}

/** 주행 중 발생 가능한 대처형 머신 트러블 종류 */
export type MachineTroubleKind =
  | 'none'
  | 'gearbox_stuck'
  | 'brake_fade'
  | 'engine_overheat'
  | 'drs_stuck_closed'
  | 'drs_stuck_open';

/** 차량의 현재 머신 트러블 상태 */
export interface MachineTroubleState {
  kind: MachineTroubleKind;
  severity: number; // 0..1
  remainingSec: number;
  stuckGear: number;
}

/** 타이어 컴파운드별 적정 온도 창 및 블랭킷 출차 온도 (°C) */
export const TIRE_TEMP_WINDOWS: Record<
  TireCompound,
  { minOpt: number; maxOpt: number; overheat: number; blanket: number }
> = {
  soft: { minOpt: 85, maxOpt: 105, overheat: 118, blanket: 72 },
  medium: { minOpt: 90, maxOpt: 110, overheat: 122, blanket: 72 },
  hard: { minOpt: 95, maxOpt: 115, overheat: 126, blanket: 72 },
  intermediate: { minOpt: 55, maxOpt: 80, overheat: 96, blanket: 52 },
  wet: { minOpt: 45, maxOpt: 70, overheat: 86, blanket: 45 },
};

/**
 * 4바퀴 타이어 온도와 컴파운드 적정 창을 비교해
 * 전·후륜 그립 배율과 과열 마모 배율을 계산한다.
 */
export function computeTireThermalFactors(
  temps: WheelTemps,
  compound: TireCompound
): { frontGripMult: number; rearGripMult: number; avgGripMult: number; wearMult: number } {
  const win = TIRE_TEMP_WINDOWS[compound];
  const evalWheel = (t: number): { grip: number; wear: number } => {
    if (t < win.minOpt) {
      const coldRatio = Math.max(0, Math.min(1, (win.minOpt - t) / 45));
      return { grip: 1 - 0.14 * coldRatio, wear: 0.92 };
    }
    if (t <= win.maxOpt) {
      return { grip: 1.0, wear: 1.0 };
    }
    const overRatio = Math.max(
      0,
      Math.min(1, (t - win.maxOpt) / Math.max(10, win.overheat - win.maxOpt + 12))
    );
    return { grip: 1 - 0.18 * overRatio, wear: 1 + 0.55 * overRatio };
  };

  const fl = evalWheel(temps.fl);
  const fr = evalWheel(temps.fr);
  const rl = evalWheel(temps.rl);
  const rr = evalWheel(temps.rr);
  const frontGripMult = (fl.grip + fr.grip) * 0.5;
  const rearGripMult = (rl.grip + rr.grip) * 0.5;
  const avgGripMult = (frontGripMult + rearGripMult) * 0.5;
  const wearMult = (fl.wear + fr.wear + rl.wear + rr.wear) * 0.25;
  return { frontGripMult, rearGripMult, avgGripMult, wearMult };
}

export const TIRE_COMPOUND_SPECS: Record<
  TireCompound,
  { gripMult: number; wearMult: number; label: string; short: string; color: string }
> = {
  soft: { gripMult: 1.045, wearMult: 1.65, label: 'SOFT', short: 'S', color: '#ef4444' },
  medium: { gripMult: 1.0, wearMult: 1.0, label: 'MEDIUM', short: 'M', color: '#facc15' },
  hard: { gripMult: 0.965, wearMult: 0.62, label: 'HARD', short: 'H', color: '#f8fafc' },
  intermediate: {
    gripMult: 0.955,
    wearMult: 1.05,
    label: 'INTER',
    short: 'I',
    color: '#22c55e',
  },
  wet: { gripMult: 0.905, wearMult: 0.95, label: 'WET', short: 'W', color: '#3b82f6' },
};

/** 타이어 내구도(1.0 -> 0.15)에 비례한 그립 배율을 계산한다(30% 미만 절벽 급감 포함). */
export function computeTireLifeGrip(tireLife: number): number {
  const life = Math.max(0.15, Math.min(1.0, tireLife));
  return life >= 0.3
    ? 0.78 + 0.22 * ((life - 0.3) / 0.7)
    : 0.78 - 0.2 * Math.pow(Math.min(1, (0.3 - life) / 0.15), 1.4);
}

/** 노면 젖음도와 타이어 컴파운드 조합에 따른 그립·제동·마모·수막현상 보정 계수 */
export interface WetTireFactors {
  gripMult: number;
  brakeMult: number;
  tcsMult: number;
  wearMult: number;
  aquaplaning: number; // 0..1
  mismatch: boolean;
}

/**
 * 현재 노면 젖음도(0.0~1.0)와 차속에 맞춰 5종 타이어(S/M/H/I/W)의
 * 실제 접지력·제동력·과열 마모 배율·수막현상 강도를 계산한다.
 */
export function computeWetTireFactors(
  compound: TireCompound,
  wetness: number,
  speedMps: number
): WetTireFactors {
  const w = Math.max(0, Math.min(1, wetness));
  const v = Math.max(0, speedMps);

  if (compound === 'soft' || compound === 'medium' || compound === 'hard') {
    if (w <= 0.001) {
      return {
        gripMult: 1.0,
        brakeMult: 1.0,
        tcsMult: 1.0,
        wearMult: 1.0,
        aquaplaning: 0,
        mismatch: false,
      };
    }

    let gripMult: number;
    let brakeMult: number;
    let tcsMult: number;
    if (w <= 0.18) {
      gripMult = 1 - w * 0.35;
      brakeMult = 1 - w * 0.3;
      tcsMult = 1 - w * 0.28;
    } else {
      const u = (w - 0.18) / 0.82;
      gripMult = Math.max(0.36, 0.937 - 0.577 * Math.pow(u, 0.82));
      brakeMult = Math.max(0.42, 0.946 - 0.52 * u);
      tcsMult = Math.max(0.45, 0.95 - 0.5 * u);
    }

    let aquaplaning = 0;
    if (w > 0.3 && v > 32) {
      aquaplaning = Math.min(1, ((w - 0.3) / 0.55) * ((v - 32) / 42));
      gripMult *= 1 - aquaplaning * 0.22;
      brakeMult *= 1 - aquaplaning * 0.14;
    }

    return {
      gripMult,
      brakeMult,
      tcsMult,
      wearMult: 1.0,
      aquaplaning,
      mismatch: w >= 0.25,
    };
  }

  if (compound === 'intermediate') {
    if (w < 0.2) {
      const dryU = (0.2 - w) / 0.2;
      return {
        gripMult: 0.95 - dryU * 0.11,
        brakeMult: 0.94 - dryU * 0.06,
        tcsMult: 0.94 - dryU * 0.06,
        wearMult: 1.0 + dryU * 1.65,
        aquaplaning: 0,
        mismatch: w < 0.12,
      };
    }
    if (w <= 0.65) {
      const midDist = Math.abs(w - 0.42) / 0.23;
      const grip = 0.97 - midDist * 0.025;
      return {
        gripMult: grip,
        brakeMult: 0.935 - midDist * 0.015,
        tcsMult: 0.94 - midDist * 0.015,
        wearMult: 1.0,
        aquaplaning: 0,
        mismatch: false,
      };
    }
    const heavyU = (w - 0.65) / 0.35;
    const aquaplaning = v > 42 ? Math.min(0.65, heavyU * ((v - 42) / 40)) : 0;
    return {
      gripMult: Math.max(0.62, (0.94 - heavyU * 0.2) * (1 - aquaplaning * 0.16)),
      brakeMult: Math.max(0.68, 0.92 - heavyU * 0.16),
      tcsMult: Math.max(0.7, 0.92 - heavyU * 0.15),
      wearMult: 1.0,
      aquaplaning,
      mismatch: w >= 0.72,
    };
  }

  // 풀 웨트(wet) 타이어
  if (w < 0.6) {
    const dryU = (0.6 - w) / 0.6;
    return {
      gripMult: 0.93 - dryU * 0.17,
      brakeMult: 0.91 - dryU * 0.12,
      tcsMult: 0.92 - dryU * 0.1,
      wearMult: 1.0 + Math.pow(dryU, 1.35) * 2.5,
      aquaplaning: 0,
      mismatch: w < 0.3,
    };
  }
  const wetOver = w - 0.6;
  return {
    gripMult: 0.93 - wetOver * 0.1,
    brakeMult: 0.9 - wetOver * 0.08,
    tcsMult: 0.92 - wetOver * 0.06,
    wearMult: 1.0,
    aquaplaning: 0,
    mismatch: false,
  };
}

export interface CarState {
  x: number;
  y: number;
  z: number;
  yaw: number; // radians, forward = (sin(yaw), 0, cos(yaw))
  pitch: number;
  roll: number; // rad (+ = 좌측 들림/우측 기울기, - = 우측 들림/좌측 기울기)
  bounceY: number; // 연석 등 서스펜션 수직 바운스 변위 (m)
  prevX: number;
  prevY: number;
  prevZ: number;
  prevYaw: number;
  prevPitch: number;
  prevRoll: number;
  prevBounceY: number;
  prevSteerAngle: number;
  prevWheelSpinAngle: number;
  vx: number;
  vz: number;
  speedMps: number;
  forwardSpeed: number;
  lateralSpeed: number;
  yawRate: number; // rad/s (+ = 좌회전, - = 우회전)
  steerAngle: number;
  rpm: number;
  gear: number; // -1 = R, 0 = N, 1..8
  autoGear: boolean;
  throttle: number;
  brake: number;
  surface: SurfaceType;
  slipRatio: number; // 0..1 for skid SFX
  kerbIntensity: number; // 0..1 for kerb SFX
  /** 연석 위험도 (0..1: low 연석 <= 0.45, high 소시지 연석 >= 0.7) */
  kerbSeverity: number;
  wallImpactIntensity: number; // 0..1 for haptic rumble on barrier collision
  wheelSpinAngle: number;

  // Race & Simcade telemetry
  tireCompound: TireCompound;
  tireLife: number; // 1.0 -> 0.30 floor (Quick) / 0.15 floor (Full)
  tireDirt: number; // 0..1 (그래블·잔디 이탈 시 일시 타이어 오염도)
  dirtyAir: number; // 0..1 (앞차 후류로 인한 코너 다운포스 손실 강도)
  trackWetness: number; // 0..1 (현재 노면 젖음도)
  trackTempC: number; // 노면 온도 (°C)
  wheelTemps: WheelTemps; // 4바퀴 개별 타이어 온도 (°C)
  brakeTempC: number; // 브레이크 디스크 온도 (°C)
  engineTempC: number; // 파워유닛 냉각/오일 온도 (°C)
  machineTrouble: MachineTroubleState;
  aquaplaning: number; // 0..1 (수막현상 강도)
  frontWingDamage: number; // 0.0 -> 0.40 cap
  chassisDamage: number; // 0.0 -> 1.0 (Full Race 치명 손상 시 DNF)
  retired: boolean;
  drsActive: boolean;
  drsArmed: boolean;
  slipstream: number; // 0..1
  cumulativeDistance: number; // continuous meters from start line (negative behind grid)
  trackLimitWarnings: number;
  penaltySeconds: number;
  finished: boolean;
  finishTime: number | null;

  // Lap & Sector timing
  lap: number;
  currentLapTime: number;
  lastLapTime: number | null;
  bestLapTime: number | null;
  sectorTimes: [number | null, number | null, number | null];
  bestSectorTimes: [number | null, number | null, number | null];
  lastCompletedSectors: [number | null, number | null, number | null];
  lapSummaryHoldTimer: number;
  currentLapInvalid: boolean;
  currentSectorStart: number;
  lastSectorIdx: number;
  trackProgressT: number;
  splineIndex: number;
  lateralOffset: number;
  inTrackLimits: boolean;
}

export interface ExternalRaceFactors {
  slipstream?: number;
  drsActive?: boolean;
  drsArmed?: boolean;
  paceMultiplier?: number;
  holdOnGrid?: boolean;
  gridStandingAssist?: boolean;
  enableTireWear?: boolean;
  enableDamage?: boolean;
  autoHealDamage?: boolean;
  allowRetirement?: boolean;
  allowTireCliff?: boolean;
  tireWearScale?: number;
  trackLimitsEnabled?: boolean;
  invalidateOnOffTrack?: boolean;
  strictQualiTrackLimits?: boolean;
  speedCapMps?: number;
  raceElapsedSec?: number;
  drivingAssist?: DrivingAssistLevel;
  trackWetness?: number;
  /** 현재 서킷 노면 온도 (°C) */
  trackTempC?: number;
  /** 4바퀴 타이어·브레이크·엔진 온도 시뮬레이션 및 그립/마모 반영 여부 */
  enableThermalModel?: boolean;
  /** 온도·부하 기반 머신 트러블 발동 여부 */
  enableMachineTrouble?: boolean;
  /** 퀵/풀 레이스에서 피트 진입 램프 우측 차로를 아스팔트·트랙 내로 허용할지 여부 */
  allowPitEntryLane?: boolean;
  /** 퀄리파잉 세션 트랙 진화(러버링 인)에 따른 그립 보너스 비율 (0.0 ~ 0.03) */
  trackEvolutionGripBonus?: number;
}

export interface StepEvent {
  type:
    | 'track_limit_warning'
    | 'track_limit_penalty'
    | 'corner_cut_penalty'
    | 'sector_complete'
    | 'lap_complete'
    | 'lap_invalidated';
  warnings?: number;
  penaltySeconds?: number;
  addedPenaltySec?: number;
  lapTime?: number;
  lapValid?: boolean;
  invalidateReason?: 'off_track' | 'reset';
  completedLap?: number;
  sectorTimes?: [number | null, number | null, number | null];
  sectorIndex?: 0 | 1 | 2;
  sectorTime?: number;
}

const SURFACE_PHYSICS: Record<
  SurfaceType,
  { grip: number; dragMult: number; maxSpeedMult: number }
> = {
  asphalt: { grip: 1.0, dragMult: 1.0, maxSpeedMult: 1.0 },
  kerb: { grip: 0.92, dragMult: 1.06, maxSpeedMult: 0.99 },
  grass: { grip: 0.58, dragMult: 2.8, maxSpeedMult: 0.62 },
  gravel: { grip: 0.4, dragMult: 5.5, maxSpeedMult: 0.42 },
};

// 8-speed F1-style gear speed tops (m/s) & torque multipliers
const GEAR_TOP_SPEEDS = [0, 27, 38, 49, 60, 71, 80, 88, 93];
const GEAR_TORQUE_MULT = [0, 1.32, 1.18, 1.08, 1.0, 0.92, 0.85, 0.78, 0.72];

export class CarPhysics {
  private readonly track: TrackSpline;
  public state: CarState;
  private revLimiterPhase = 0;
  private topSpeedMult = 1;
  private aeroDragMult = 1;
  private accelMult = 1;
  private corneringMult = 1;
  private corneringAgility = 1;
  private brakingMult = 1;
  private tireMgmtMult = 1;

  private prevTrackS = 0;
  private trackLimitCooldown = 0;
  private barrierDamageCooldown = 0;
  private currentSteerRad = 0;
  private autoShiftCooldown = 0;
  private downshiftBlipTimer = 0;
  // 온도·머신 트러블 상태 추적 타이머
  private troubleCooldown = 22;
  private throttleLiftTimer = 0;
  private heavyBrakeResetTimer = 0;
  private highRpmStressSec = 0;
  private prevDrsRequested = false;
  // 서스펜션 바운스·롤·피치 댐퍼 상태
  private bounceVel = 0;
  private rollVel = 0;
  private pitchBounce = 0;
  private pitchBounceVel = 0;
  private kerbRipplePhase = 0;

  constructor(track: TrackSpline) {
    this.track = track;
    this.state = this.createInitialState();
    this.resetToGrid();
  }

  /** 팀별 차량 스탯(최고속·가속·코너링·제동·타이어 관리)의 주행 체감 차이를 물리 계수에 반영한다. */
  public setCarStats(stats: TeamDef['carStats']): void {
    this.topSpeedMult = 1 + (stats.topSpeed - 90) * 0.015;
    this.aeroDragMult = 1 - (stats.topSpeed - 90) * 0.032;
    this.accelMult = 1 + (stats.acceleration - 90) * 0.026;
    this.corneringMult = 1 + (stats.cornering - 90) * 0.025;
    this.corneringAgility = 1 + (stats.cornering - 90) * 0.018;
    this.brakingMult = 1 + (stats.braking - 90) * 0.028;
    this.tireMgmtMult = 1 - (stats.tireManagement - 90) * 0.032;
  }

  private getGearTopSpeed(gear: number): number {
    if (gear <= 0) return 0;
    const base = GEAR_TOP_SPEEDS[gear];
    if (gear >= 6) return base * this.topSpeedMult;
    if (gear >= 4) return base * (1 + (this.topSpeedMult - 1) * 0.6);
    return base;
  }

  private createInitialState(): CarState {
    return {
      x: 0,
      y: 0,
      z: 0,
      yaw: 0,
      pitch: 0,
      roll: 0,
      bounceY: 0,
      prevX: 0,
      prevY: 0,
      prevZ: 0,
      prevYaw: 0,
      prevPitch: 0,
      prevRoll: 0,
      prevBounceY: 0,
      prevSteerAngle: 0,
      prevWheelSpinAngle: 0,
      vx: 0,
      vz: 0,
      speedMps: 0,
      forwardSpeed: 0,
      lateralSpeed: 0,
      yawRate: 0,
      steerAngle: 0,
      rpm: 4200,
      gear: 1,
      autoGear: true,
      throttle: 0,
      brake: 0,
      surface: 'asphalt',
      slipRatio: 0,
      kerbIntensity: 0,
      kerbSeverity: 0,
      wallImpactIntensity: 0,
      wheelSpinAngle: 0,
      tireCompound: 'medium',
      tireLife: 1.0,
      tireDirt: 0,
      dirtyAir: 0,
      trackWetness: 0,
      trackTempC: 36,
      wheelTemps: { fl: 72, fr: 72, rl: 72, rr: 72 },
      brakeTempC: 280,
      engineTempC: 96,
      machineTrouble: { kind: 'none', severity: 0, remainingSec: 0, stuckGear: 0 },
      aquaplaning: 0,
      frontWingDamage: 0,
      chassisDamage: 0,
      retired: false,
      drsActive: false,
      drsArmed: false,
      slipstream: 0,
      cumulativeDistance: 0,
      trackLimitWarnings: 0,
      penaltySeconds: 0,
      finished: false,
      finishTime: null,
      lap: 1,
      currentLapTime: 0,
      lastLapTime: null,
      bestLapTime: null,
      sectorTimes: [null, null, null],
      bestSectorTimes: [null, null, null],
      lastCompletedSectors: [null, null, null],
      lapSummaryHoldTimer: 0,
      currentLapInvalid: false,
      currentSectorStart: 0,
      lastSectorIdx: 0,
      trackProgressT: 0,
      splineIndex: 0,
      lateralOffset: 0,
      inTrackLimits: true,
    };
  }

  public resetToGrid(): void {
    this.placeAtTrackS(0, 0, 0, 0);
    this.state.lastLapTime = null;
    this.state.bestLapTime = null;
  }

  public placeAtTrackS(
    sMeters: number,
    lateralOffset: number,
    initialSpeedMps = 0,
    initialCumulativeDist = 0
  ): void {
    const total = this.track.totalLength;
    const sNorm = ((sMeters % total) + total) % total;
    const n = this.track.samples.length;
    const idx = Math.floor((sNorm / total) * n) % n;
    const sample = this.track.getSampleAt(idx);
    const yaw = Math.atan2(sample.tangent.x, sample.tangent.z);

    this.state.x = sample.position.x + sample.right.x * lateralOffset;
    this.state.y = sample.position.y;
    this.state.z = sample.position.z + sample.right.z * lateralOffset;
    this.state.yaw = yaw;
    this.state.pitch = 0;
    this.state.roll = 0;
    this.state.bounceY = 0;
    this.state.prevX = this.state.x;
    this.state.prevY = this.state.y;
    this.state.prevZ = this.state.z;
    this.state.prevYaw = yaw;
    this.state.prevPitch = 0;
    this.state.prevRoll = 0;
    this.state.prevBounceY = 0;
    this.state.prevSteerAngle = 0;
    this.state.prevWheelSpinAngle = this.state.wheelSpinAngle;
    this.state.vx = sample.tangent.x * initialSpeedMps;
    this.state.vz = sample.tangent.z * initialSpeedMps;
    this.state.speedMps = initialSpeedMps;
    this.state.forwardSpeed = initialSpeedMps;
    this.state.lateralSpeed = 0;
    this.state.yawRate = 0;
    this.state.steerAngle = 0;
    this.currentSteerRad = 0;
    this.autoShiftCooldown = 0;
    this.downshiftBlipTimer = 0;
    this.bounceVel = 0;
    this.rollVel = 0;
    this.pitchBounce = 0;
    this.pitchBounceVel = 0;
    this.kerbRipplePhase = 0;
    this.state.gear = initialSpeedMps > 45 ? 5 : 1;
    this.state.rpm = this.computeRpm(this.state.gear, initialSpeedMps, 0);
    this.state.surface = 'asphalt';
    this.state.slipRatio = 0;
    this.state.kerbIntensity = 0;
    this.state.kerbSeverity = 0;
    this.state.wallImpactIntensity = 0;
    this.state.tireLife = 1.0;
    this.state.tireDirt = 0;
    this.state.dirtyAir = 0;
    this.state.trackWetness = 0;
    this.state.aquaplaning = 0;
    this.initThermalState(this.state.tireCompound, false);
    this.clearMachineTrouble();
    this.troubleCooldown = 22;
    this.prevDrsRequested = false;
    this.state.frontWingDamage = 0;
    this.state.chassisDamage = 0;
    this.state.retired = false;
    this.state.drsActive = false;
    this.state.drsArmed = false;
    this.state.slipstream = 0;
    this.state.cumulativeDistance = initialCumulativeDist;
    this.state.trackLimitWarnings = 0;
    this.state.penaltySeconds = 0;
    this.state.finished = false;
    this.state.finishTime = null;
    this.state.lap = Math.max(1, Math.floor(initialCumulativeDist / total) + 1);
    this.state.currentLapTime = 0;
    this.state.lastLapTime = null;
    this.state.bestLapTime = null;
    this.state.sectorTimes = [null, null, null];
    this.state.bestSectorTimes = [null, null, null];
    this.state.lastCompletedSectors = [null, null, null];
    this.state.lapSummaryHoldTimer = 0;
    this.state.currentLapInvalid = false;
    this.state.currentSectorStart = 0;
    this.state.lastSectorIdx = 0;
    this.state.trackProgressT = sample.t;
    this.state.splineIndex = idx;
    this.state.lateralOffset = lateralOffset;
    this.state.inTrackLimits = true;
    this.prevTrackS = sample.s;
    this.trackLimitCooldown = 0;
    this.barrierDamageCooldown = 0;
  }

  public resetToNearestTrackPoint(): void {
    const sample = this.track.getSampleAt(this.state.splineIndex);
    this.state.x = sample.position.x;
    this.state.y = sample.position.y;
    this.state.z = sample.position.z;
    this.state.yaw = Math.atan2(sample.tangent.x, sample.tangent.z);
    this.state.prevX = this.state.x;
    this.state.prevY = this.state.y;
    this.state.prevZ = this.state.z;
    this.state.prevYaw = this.state.yaw;
    this.state.prevPitch = this.state.pitch;
    this.state.roll = 0;
    this.state.prevRoll = 0;
    this.state.bounceY = 0;
    this.state.prevBounceY = 0;
    this.state.kerbSeverity = 0;
    this.state.prevSteerAngle = this.state.steerAngle;
    this.state.prevWheelSpinAngle = this.state.wheelSpinAngle;
    this.state.vx = 0;
    this.state.vz = 0;
    this.state.speedMps = 0;
    this.state.forwardSpeed = 0;
    this.state.lateralSpeed = 0;
    this.state.yawRate = 0;
    this.state.steerAngle = 0;
    this.currentSteerRad = 0;
    this.autoShiftCooldown = 0;
    this.downshiftBlipTimer = 0;
    this.bounceVel = 0;
    this.rollVel = 0;
    this.pitchBounce = 0;
    this.pitchBounceVel = 0;
    this.kerbRipplePhase = 0;
    this.state.gear = 1;
    this.state.rpm = 4200;
    this.prevTrackS = sample.s;
    this.clearMachineTrouble();
  }

  /** 컴파운드 블랭킷 온도를 기준으로 4바퀴·브레이크·엔진 온도를 초기화한다. */
  private initThermalState(compound: TireCompound, inGarage = false): void {
    const win = TIRE_TEMP_WINDOWS[compound] ?? TIRE_TEMP_WINDOWS.medium;
    const base = inGarage ? Math.max(24, win.blanket - 8) : win.blanket;
    this.state.wheelTemps = { fl: base, fr: base, rl: base, rr: base };
    this.state.brakeTempC = inGarage ? 180 : 280;
    this.state.engineTempC = inGarage ? 82 : 96;
  }

  /** 활성화된 머신 트러블 및 관련 리셋 타이머를 즉시 초기화한다. */
  public clearMachineTrouble(): void {
    this.state.machineTrouble = { kind: 'none', severity: 0, remainingSec: 0, stuckGear: 0 };
    this.throttleLiftTimer = 0;
    this.heavyBrakeResetTimer = 0;
    this.highRpmStressSec = 0;
  }

  /** 테스트 또는 이벤트 트리거용으로 특정 머신 트러블을 즉시 발생시킨다. */
  public triggerMachineTrouble(
    kind: MachineTroubleKind,
    durationSec = 10,
    stuckGear?: number
  ): void {
    if (kind === 'none') {
      this.clearMachineTrouble();
      return;
    }
    const targetGear =
      kind === 'gearbox_stuck'
        ? Math.max(1, Math.min(7, stuckGear ?? Math.max(2, Math.min(6, this.state.gear))))
        : 0;
    this.state.machineTrouble = {
      kind,
      severity: 1.0,
      remainingSec: Math.max(1, durationSec),
      stuckGear: targetGear,
    };
    this.throttleLiftTimer = 0;
    this.heavyBrakeResetTimer = 0;
  }

  /** 장착 타이어 컴파운드를 변경한다. */
  public setTireCompound(compound: TireCompound): void {
    this.state.tireCompound = compound;
    this.initThermalState(compound, false);
  }

  /** 지정한 타이어 컴파운드와 잔여 수명(새 타이어 1.0 / 중고 0.15~0.99)을 즉시 장착한다. */
  public setTireSet(compound: TireCompound, life: number): void {
    this.state.tireCompound = compound;
    this.state.tireLife = Math.max(0.15, Math.min(1.0, life));
    this.state.tireDirt = 0;
    this.initThermalState(compound, false);
  }

  /** 개러지 대기 등 정지 상태의 차량 3D 포즈 및 보간용 이전 좌표를 일괄 세팅한다. */
  public setStaticPose(
    x: number,
    y: number,
    z: number,
    yaw: number,
    pitch: number,
    speedMps = 0,
    rpm = 4200
  ): void {
    const s = this.state;
    s.x = x;
    s.y = y;
    s.z = z;
    s.yaw = yaw;
    s.pitch = pitch;
    s.roll = 0;
    s.bounceY = 0;
    s.prevX = x;
    s.prevY = y;
    s.prevZ = z;
    s.prevYaw = yaw;
    s.prevPitch = pitch;
    s.prevRoll = 0;
    s.prevBounceY = 0;
    this.bounceVel = 0;
    this.rollVel = 0;
    this.pitchBounce = 0;
    this.pitchBounceVel = 0;
    this.kerbRipplePhase = 0;
    s.steerAngle = 0;
    s.prevSteerAngle = 0;
    s.wheelSpinAngle = 0;
    s.prevWheelSpinAngle = 0;
    s.vx = 0;
    s.vz = 0;
    s.speedMps = speedMps;
    s.forwardSpeed = speedMps;
    s.lateralSpeed = 0;
    s.yawRate = 0;
    s.throttle = 0;
    s.brake = 0;
    s.gear = 1;
    s.rpm = rpm;
    s.surface = 'asphalt';
    s.inTrackLimits = true;
    s.slipRatio = 0;
    s.kerbIntensity = 0;
    s.kerbSeverity = 0;
    s.wallImpactIntensity = 0;
    s.drsActive = false;
    s.drsArmed = false;
    s.aquaplaning = 0;
    this.initThermalState(s.tireCompound, true);
    this.clearMachineTrouble();
  }

  /** 피트스톱 작업 완료 시 새 타이어를 장착하고 선택적으로 프론트윙을 수리한다. */
  public servicePitStop(nextCompound: TireCompound, repairWing: boolean): void {
    this.state.tireCompound = nextCompound;
    this.state.tireLife = 1.0;
    this.state.tireDirt = 0;
    this.initThermalState(nextCompound, false);
    this.state.brakeTempC = 260;
    this.state.engineTempC = 92;
    this.clearMachineTrouble();
    this.troubleCooldown = 24;
    if (repairWing) {
      this.state.frontWingDamage = 0;
      this.state.chassisDamage = Math.max(0, this.state.chassisDamage - 0.35);
    }
  }

  /** 4단계 피트스톱 자동 주행 중 차량 포즈·속도·휠 회전·랩 진행도를 부드럽게 갱신한다. */
  public stepPitPose(
    x: number,
    y: number,
    z: number,
    yaw: number,
    pitch: number,
    speedMps: number,
    steerAngle: number,
    dt: number,
    sMeters: number
  ): StepEvent | null {
    const s = this.state;
    s.prevX = s.x;
    s.prevY = s.y;
    s.prevZ = s.z;
    s.prevYaw = s.yaw;
    s.prevPitch = s.pitch;
    s.prevRoll = s.roll;
    s.prevBounceY = s.bounceY;
    s.prevSteerAngle = s.steerAngle;
    s.prevWheelSpinAngle = s.wheelSpinAngle;

    s.x = x;
    s.y = y;
    s.z = z;
    s.yaw = yaw;
    s.pitch = pitch;
    s.roll = 0;
    s.bounceY = 0;
    this.bounceVel = 0;
    this.rollVel = 0;
    this.pitchBounce = 0;
    this.pitchBounceVel = 0;
    s.steerAngle = steerAngle;
    s.speedMps = speedMps;
    s.forwardSpeed = speedMps;
    s.lateralSpeed = 0;
    s.vx = Math.sin(yaw) * speedMps;
    s.vz = Math.cos(yaw) * speedMps;
    s.yawRate = 0;
    s.surface = 'asphalt';
    s.inTrackLimits = true;
    s.slipRatio = 0;
    s.kerbIntensity = 0;
    s.kerbSeverity = 0;
    s.wallImpactIntensity = 0;
    s.drsActive = false;
    s.aquaplaning = 0;
    s.gear = speedMps < 0.5 ? 1 : speedMps < 18 ? 1 : 2;
    s.throttle = speedMps > 0.5 ? 0.35 : 0;
    s.brake = speedMps < 0.5 ? 0.6 : 0;
    s.rpm = this.computeRpm(s.gear, speedMps, s.throttle);
    s.wheelSpinAngle = (s.wheelSpinAngle + (speedMps / 0.33) * dt) % (Math.PI * 2);

    // 피트레인 통과 중에도 랩·누적 거리 및 S/F 라인 통과를 정확히 추적한다.
    const total = this.track.totalLength;
    const sNorm = ((sMeters % total) + total) % total;
    let deltaS = sNorm - this.prevTrackS;
    if (deltaS < -total * 0.5) deltaS += total;
    if (deltaS > total * 0.5) deltaS -= total;
    s.cumulativeDistance += deltaS;
    const crossedSf = this.prevTrackS > total * 0.75 && sNorm < total * 0.25;
    this.prevTrackS = sNorm;
    s.trackProgressT = sNorm / total;
    s.splineIndex = Math.floor(s.trackProgressT * this.track.samples.length) % this.track.samples.length;
    s.currentLapTime += dt;

    if (crossedSf && s.currentLapTime > 15) {
      const completedLapTime = s.currentLapTime;
      const completedLap = s.lap;
      s.lastLapTime = completedLapTime;
      if (s.bestLapTime === null || completedLapTime < s.bestLapTime) {
        s.bestLapTime = completedLapTime;
      }
      s.lap += 1;
      s.currentLapTime = 0;
      s.currentSectorStart = 0;
      s.lastSectorIdx = 0;
      s.sectorTimes = [null, null, null];
      return {
        type: 'lap_complete',
        lapTime: completedLapTime,
        lapValid: true,
        completedLap,
      };
    }
    return null;
  }

  public applyImpactDamage(intensity: number, allowRetirement = false): void {
    // 프론트윙 내구도 +50% 상향: 동일 충격 시 손상량을 1/1.5배로 경감
    const added = Math.max(
      0,
      Math.min(0.22 / FRONT_WING_DURABILITY_MULT, (intensity * 0.16) / FRONT_WING_DURABILITY_MULT)
    );
    this.state.frontWingDamage = Math.min(0.4, this.state.frontWingDamage + added);
    if (allowRetirement && intensity > 0.35) {
      const chassisAdd = Math.max(0, (intensity - 0.35) * 0.52);
      this.state.chassisDamage = Math.min(1.0, this.state.chassisDamage + chassisAdd);
      if (this.state.chassisDamage >= 1.0 || intensity >= 1.9) {
        this.state.retired = true;
      }
    }
  }

  /** 현재 단수 최고속에 비례한 엔진 RPM과 다운쉬프트 레브매칭 블립을 계산한다. */
  private computeRpm(gear: number, forwardSpeed: number, throttle: number): number {
    if (gear <= 0) {
      return Math.min(13500, 4200 + throttle * 7500);
    }
    const high = Math.max(1, this.getGearTopSpeed(gear));
    const ratio = Math.max(0, Math.min(1.03, Math.abs(forwardSpeed) / high));
    const blip = this.downshiftBlipTimer > 0 ? (this.downshiftBlipTimer / 0.11) * 950 : 0;
    let rpm = Math.max(4300, ratio * 13150 + throttle * 250 + blip);
    if (rpm >= 13350 && throttle > 0.2) {
      rpm = 13300 + Math.sin(this.revLimiterPhase) * 200;
    }
    return Math.min(13500, Math.max(4000, rpm));
  }

  public step(dt: number, input: ControlInput, ext?: ExternalRaceFactors): StepEvent | null {
    const s = this.state;
    // 렌더링 보간(alpha)을 위해 물리 스텝 직전의 포즈를 스냅샷으로 저장한다.
    s.prevX = s.x;
    s.prevY = s.y;
    s.prevZ = s.z;
    s.prevYaw = s.yaw;
    s.prevPitch = s.pitch;
    s.prevRoll = s.roll;
    s.prevBounceY = s.bounceY;
    s.prevSteerAngle = s.steerAngle;
    s.prevWheelSpinAngle = s.wheelSpinAngle;
    s.wallImpactIntensity = 0;
    s.lapSummaryHoldTimer = Math.max(0, s.lapSummaryHoldTimer - dt);
    this.revLimiterPhase = (this.revLimiterPhase + dt * 65) % (Math.PI * 2);
    this.trackLimitCooldown = Math.max(0, this.trackLimitCooldown - dt);
    this.barrierDamageCooldown = Math.max(0, this.barrierDamageCooldown - dt);
    this.autoShiftCooldown = Math.max(0, this.autoShiftCooldown - dt);
    this.downshiftBlipTimer = Math.max(0, this.downshiftBlipTimer - dt);

    if (input.gearModeTogglePressed) {
      s.autoGear = !s.autoGear;
    }
    if (input.resetPressed) {
      this.resetToNearestTrackPoint();
      if (ext?.invalidateOnOffTrack && !s.currentLapInvalid) {
        s.currentLapInvalid = true;
        return { type: 'lap_invalidated', invalidateReason: 'reset' };
      }
      return null;
    }

    s.slipstream = ext?.slipstream ?? 0;
    const rawDrsActive = Boolean(ext?.drsActive);
    const enableThermal = Boolean(ext?.enableThermalModel);
    const enableTrouble = Boolean(ext?.enableMachineTrouble);
    const trackTempC = ext?.trackTempC ?? 34;
    s.trackTempC = trackTempC;
    this.troubleCooldown = Math.max(0, this.troubleCooldown - dt);

    if (
      enableTrouble &&
      !s.retired &&
      !s.finished &&
      s.machineTrouble.kind === 'none' &&
      this.troubleCooldown <= 0 &&
      (ext?.raceElapsedSec ?? 0) > 18 &&
      s.lap >= 2 &&
      rawDrsActive !== this.prevDrsRequested
    ) {
      // DRS 플랩 개폐 전환 시 드물게 플랩 작동 불량 또는 개방 고착 트러블 발생
      if (Math.random() < 0.025) {
        this.triggerMachineTrouble(
          rawDrsActive ? 'drs_stuck_closed' : 'drs_stuck_open',
          rawDrsActive ? 10 : 8
        );
      }
    }
    this.prevDrsRequested = rawDrsActive;

    s.drsActive =
      s.machineTrouble.kind === 'drs_stuck_closed'
        ? false
        : s.machineTrouble.kind === 'drs_stuck_open'
          ? true
          : rawDrsActive;
    s.drsArmed = Boolean(ext?.drsArmed);

    if (ext?.holdOnGrid) {
      s.vx = 0;
      s.vz = 0;
      s.speedMps = 0;
      s.forwardSpeed = 0;
      s.lateralSpeed = 0;
      s.yawRate = 0;
      s.gear = 1;
      s.throttle = input.throttle;
      s.brake = input.brake;
      s.rpm = 4200 + input.throttle * 7200;
      return null;
    }

    const proj = this.track.projectPoint(s.x, s.z, s.splineIndex);
    s.splineIndex = proj.sampleIndex;
    s.lateralOffset = proj.lateralOffset;

    const prevForwardX = Math.sin(s.yaw);
    const prevForwardZ = Math.cos(s.yaw);
    const prevRightX = -Math.cos(s.yaw);
    const prevRightZ = Math.sin(s.yaw);
    const prevForwardSpeed = s.vx * prevForwardX + s.vz * prevForwardZ;

    const allowPitEntryLane = Boolean(ext?.allowPitEntryLane);
    const preFootprint = this.evaluateFootprint(
      s.x,
      s.z,
      prevForwardX,
      prevForwardZ,
      prevRightX,
      prevRightZ,
      proj,
      allowPitEntryLane
    );
    s.surface = preFootprint.dominantSurface;
    s.inTrackLimits = preFootprint.inTrackLimits;

    if (
      ext?.gridStandingAssist &&
      input.throttle < 0.05 &&
      input.brake < 0.05 &&
      Math.abs(prevForwardSpeed) < 0.4
    ) {
      s.vx = 0;
      s.vz = 0;
      s.speedMps = 0;
      s.forwardSpeed = 0;
      s.lateralSpeed = 0;
      s.yawRate = 0;
      s.gear = 1;
      s.throttle = 0;
      s.brake = 0;
      s.rpm = 4200;
      return null;
    }

    const surfaceMod = preFootprint;
    const paceMult = ext?.paceMultiplier ?? 1.0;

    // Quick/Full Race Tire Compound, Tire Cliff, Dirty Tires, Wet Track & Front-Wing Damage modifiers
    // 프론트윙 파손은 직선 최고속도를 인위적으로 제한하지 않고 전륜 그립(언더스티어)·코너링 안정성·제동력·타이어 마모 가속으로 반영한다.
    const wetness = Math.max(0, Math.min(1, ext?.trackWetness ?? 0));
    s.trackWetness = wetness;
    const wetFactors = computeWetTireFactors(s.tireCompound, wetness, Math.abs(prevForwardSpeed));
    s.aquaplaning = wetFactors.aquaplaning;

    const compoundSpec = TIRE_COMPOUND_SPECS[s.tireCompound];
    const thermal = enableThermal
      ? computeTireThermalFactors(s.wheelTemps, s.tireCompound)
      : null;
    // 타이어 내구도 비례 그립 감소(100%->30%: 1.00->0.78) + 절벽(30% 미만: 0.78->0.58) + 온도 창 보정 + 트랙 진화 보너스
    const evoMult = 1 + Math.max(0, Math.min(0.03, ext?.trackEvolutionGripBonus ?? 0));
    const tireLifeGrip = computeTireLifeGrip(s.tireLife);
    const dirtGripMult = 1 - s.tireDirt * 0.14;
    const tireGripFactor =
      (ext?.enableTireWear ? tireLifeGrip : 1.0) *
      compoundSpec.gripMult *
      dirtGripMult *
      wetFactors.gripMult *
      (thermal ? thermal.avgGripMult : 1.0) *
      evoMult;
    const frontAeroDamageMult = ext?.enableDamage ? 1 - s.frontWingDamage * 0.55 : 1.0;
    const rearStabilityDamageMult = ext?.enableDamage ? 1 - s.frontWingDamage * 0.22 : 1.0;
    const brakeTempMult = enableThermal
      ? s.brakeTempC < 260
        ? 1 - 0.08 * Math.max(0, Math.min(1, (260 - s.brakeTempC) / 100))
        : s.brakeTempC > 760 && s.brakeTempC < 820
          ? 1 - 0.12 * Math.max(0, Math.min(1, (s.brakeTempC - 760) / 60))
          : 1.0
      : 1.0;
    const brakeFadeMult = s.machineTrouble.kind === 'brake_fade' ? 0.72 : 1.0;
    const brakeDamageMult =
      (ext?.enableDamage ? 1 - s.frontWingDamage * 0.16 : 1.0) * brakeFadeMult * brakeTempMult;
    const damageCornerMult = ext?.enableDamage ? 1 - s.frontWingDamage * 0.28 : 1.0;

    // 퀵 레이스(피트스톱 없음)에서는 프론트윙 손상을 서서히 자동 완화, 풀 레이스는 피트 수리 필요
    const shouldAutoHeal = ext?.autoHealDamage !== false;
    if (ext?.enableDamage && shouldAutoHeal && s.frontWingDamage > 0) {
      s.frontWingDamage = Math.max(0, s.frontWingDamage - dt * 0.006);
    }

    // 1. 앞바퀴 조향각(δ): 저속 풀 타각을 유지하고, 보정 활성 시 고속에서 최적 슬립각 이내로 과조향을 억제한다.
    const absSpeed = Math.abs(prevForwardSpeed);
    const speedRatio = Math.min(1, Math.max(0, absSpeed / 93));
    const effectiveCornerMult = this.corneringMult * tireGripFactor * damageCornerMult;
    const assistLevel = ext?.drivingAssist ?? 'off';
    const assistStrength = assistLevel === 'strong' ? 1.0 : assistLevel === 'light' ? 0.55 : 0.0;

    let effectiveMaxSteer = MAX_STEER_RAD;
    if (assistStrength > 0 && absSpeed > 22) {
      const aLatCap =
        (40.0 + 29.0 * Math.pow(speedRatio, 1.25)) * effectiveCornerMult * 0.96;
      const kinSteer = Math.atan((WHEELBASE * aLatCap) / Math.max(400, absSpeed * absSpeed));
      const slipAllowance = assistLevel === 'strong' ? 0.088 : 0.115;
      const optimalMaxSteer = Math.min(MAX_STEER_RAD, kinSteer + slipAllowance);
      const speedBlend = Math.min(1, (absSpeed - 22) / 36);
      effectiveMaxSteer = MAX_STEER_RAD + (optimalMaxSteer - MAX_STEER_RAD) * speedBlend;
    }

    const targetSteerRad = input.steer * effectiveMaxSteer;
    const steerRackRate = Math.min(1, dt * 15.0);
    this.currentSteerRad += (targetSteerRad - this.currentSteerRad) * steerRackRate;
    const deltaRight = this.currentSteerRad; // +: 우조향, -: 좌조향
    s.steerAngle = Math.max(-0.42, Math.min(0.42, deltaRight * 1.35));

    let vForward = prevForwardSpeed;
    let vLateral = s.vx * prevRightX + s.vz * prevRightZ;

    // 2. RPM & 기어비 종방향 가감속 물리
    const preStepRpm = this.computeRpm(s.gear, vForward, input.throttle);
    const rpmNorm = Math.max(0, Math.min(1, (preStepRpm - 4500) / 8800));
    const powerBand = 0.65 + 0.35 * Math.sin(rpmNorm * Math.PI * 0.85);
    const engineTroubleAccelMult = s.machineTrouble.kind === 'engine_overheat' ? 0.86 : 1.0;
    const engineTroubleTopMult = s.machineTrouble.kind === 'engine_overheat' ? 0.95 : 1.0;
    const baseMaxAccel =
      16.0 * (1 - 0.32 * speedRatio) * this.accelMult * paceMult * engineTroubleAccelMult;

    const drsBoostMult = s.drsActive ? 1.08 : 1.0;
    const towBoostMult = 1 + s.slipstream * 0.05;

    let accelCmd = 0;
    if (s.gear === -1) {
      if (input.brake > 0.05) {
        accelCmd = -12 * input.brake;
      } else if (input.throttle > 0.05) {
        accelCmd = 18 * input.throttle;
      }
    } else if (s.gear >= 1) {
      const gearMult = GEAR_TORQUE_MULT[s.gear];
      const gearTop =
        this.getGearTopSpeed(s.gear) *
        (s.gear >= 6 ? drsBoostMult * towBoostMult : 1.0) *
        paceMult;
      const tcsScale = (0.65 + 0.35 * surfaceMod.grip) * tireGripFactor * wetFactors.tcsMult;
      const penaltyCap =
        ext?.speedCapMps !== undefined && ext.speedCapMps > 0 ? ext.speedCapMps : Infinity;
      const effGearTop = Math.min(gearTop, penaltyCap);

      if (vForward >= effGearTop) {
        const limiterGain = penaltyCap < gearTop ? 12.0 : 6.0;
        accelCmd -= limiterGain * (vForward - effGearTop);
      } else {
        accelCmd += input.throttle * baseMaxAccel * gearMult * powerBand * tcsScale;
      }

      if (input.throttle < 0.05 && vForward > 1.0) {
        const engineBrake = (1.6 + 2.4 * rpmNorm) * (1 + (8 - s.gear) * 0.06);
        accelCmd -= engineBrake;
      }

      if (input.brake > 0.01) {
        if (vForward > 0.5) {
          const brakeDecel =
            36.0 *
            (0.55 + 0.45 * surfaceMod.grip) *
            this.brakingMult *
            tireGripFactor *
            brakeDamageMult *
            wetFactors.brakeMult;
          accelCmd -= input.brake * brakeDecel;
        } else {
          vForward = Math.max(0, vForward);
        }
      }
    }

    // 공기저항 (슬립스트림 최대 -28%, DRS -25% 감소)
    const aeroReduction = (1 - s.slipstream * 0.28) * (s.drsActive ? 0.75 : 1.0);
    const aeroDrag =
      0.00062 *
      vForward *
      Math.abs(vForward) *
      surfaceMod.dragMult *
      this.aeroDragMult *
      aeroReduction;
    const rollingDrag =
      (0.35 + (0.015 + wetness * 0.004) * Math.abs(vForward)) * surfaceMod.dragMult;
    const slopeGravity =
      -9.81 *
      proj.slope *
      Math.cos(s.yaw - Math.atan2(proj.sample.tangent.x, proj.sample.tangent.z));

    const netLongAccel =
      accelCmd - aeroDrag - Math.sign(vForward) * rollingDrag + slopeGravity;
    vForward += netLongAccel * dt;

    const maxForward =
      91.5 *
      surfaceMod.maxSpeedMult *
      this.topSpeedMult *
      drsBoostMult *
      towBoostMult *
      paceMult *
      engineTroubleTopMult;
    const effectiveMaxForward =
      ext?.speedCapMps !== undefined && ext.speedCapMps > 0
        ? Math.min(maxForward, ext.speedCapMps)
        : maxForward;
    if (vForward > effectiveMaxForward) {
      const clampRate = effectiveMaxForward < maxForward ? 5.2 : 3.5;
      vForward += (effectiveMaxForward - vForward) * Math.min(1, dt * clampRate);
    }
    if (vForward < -22) vForward = -22;
    if (Math.abs(vForward) < 0.08 && input.throttle < 0.05 && input.brake < 0.05) {
      vForward = 0;
    }

    // 3. 에너지 보존 코리올리 항이 복구된 2-DOF 동역학 자전거 모델 (+16.7% 정적 안정 여유로 스핀 방지)
    // 더티 에어(Dirty Air): 앞차 후류 근접 시 직선 토우는 유지하되 고속 코너 공력 다운포스(-7.5%)와 전륜 밸런스(-3.5%)를 감소시킨다.
    const postSpeedRatio = Math.min(1, Math.max(0, Math.abs(vForward) / 93));
    const dirtyAirLevel = s.slipstream * Math.min(1, Math.max(0, (Math.abs(vForward) - 22) / 35));
    s.dirtyAir = dirtyAirLevel;
    const dirtyAirAeroMult = 1 - dirtyAirLevel * 0.075;
    const dirtyAirFrontMult = 1 - dirtyAirLevel * 0.035;
    const downforceLatG = 40.0 + 29.0 * Math.pow(postSpeedRatio, 1.25) * dirtyAirAeroMult;
    const aLatBase = downforceLatG * this.corneringMult * tireGripFactor;
    const thermalFrontBalance = thermal
      ? thermal.frontGripMult / Math.max(0.5, thermal.avgGripMult)
      : 1.0;
    const thermalRearBalance = thermal
      ? thermal.rearGripMult / Math.max(0.5, thermal.avgGripMult)
      : 1.0;
    const drsOpenCornerRearMult = s.machineTrouble.kind === 'drs_stuck_open' ? 0.84 : 1.0;
    const fyMaxF =
      CAR_MASS *
      (-REAR_AXLE_Z / WHEELBASE) *
      aLatBase *
      surfaceMod.frontGrip *
      0.96 *
      frontAeroDamageMult *
      dirtyAirFrontMult *
      thermalFrontBalance;
    const fyMaxR =
      CAR_MASS *
      (FRONT_AXLE_Z / WHEELBASE) *
      aLatBase *
      surfaceMod.rearGrip *
      1.12 *
      rearStabilityDamageMult *
      thermalRearBalance *
      drsOpenCornerRearMult;
    const effectiveIz = CAR_IZ / this.corneringAgility;
    const aquaStiffMult = wetFactors.aquaplaning > 0.15 ? 1 - wetFactors.aquaplaning * 0.24 : 1.0;
    const bFront = 8.0 * aquaStiffMult;
    const bRear = 9.2 * aquaStiffMult;

    const SUB_STEPS = 8;
    const subDt = dt / SUB_STEPS;
    let nForwardX = prevForwardX;
    let nForwardZ = prevForwardZ;
    let nRightX = prevRightX;
    let nRightZ = prevRightZ;
    let maxFrontSlipAbs = 0;

    for (let stepIdx = 0; stepIdx < SUB_STEPS; stepIdx++) {
      const rKin = -(vForward * Math.tan(deltaRight)) / WHEELBASE;

      if (vForward < 2.0) {
        // 정지 및 후진/극저속 구간은 기구학 아커만 회전으로 부드럽게 처리
        s.yawRate += (rKin - s.yawRate) * Math.min(1, subDt * 18.0);
        vLateral *= Math.exp(-16.0 * subDt);
      } else {
        const vSafe = Math.max(10.0, vForward);
        // 주행 보정 활성 시 차체 횡슬립각(beta)을 감지해 미세 자동 카운터스티어 및 요·횡슬립 안정화 적용
        const beta = Math.atan2(vLateral, vSafe);
        const assistCounterSteer =
          assistStrength > 0 && vForward >= 12
            ? Math.max(-0.045, Math.min(0.045, beta * 0.28 * assistStrength))
            : 0;
        const deltaEff = deltaRight + assistCounterSteer;

        const alphaF = Math.atan2(vLateral - FRONT_AXLE_Z * s.yawRate, vSafe) - deltaEff;
        const alphaR = Math.atan2(vLateral + (-REAR_AXLE_Z) * s.yawRate, vSafe);
        if (Math.abs(alphaF) > maxFrontSlipAbs) maxFrontSlipAbs = Math.abs(alphaF);

        const fyF = -fyMaxF * pacejkaForceNorm(alphaF, bFront, 1.38, -0.15);
        const fyR = -fyMaxR * pacejkaForceNorm(alphaR, bRear, 1.35, -0.15);

        const cosDelta = Math.cos(deltaEff);
        const sinDelta = Math.sin(deltaEff);
        // 회전 좌표계 코리올리 항(-vLateral * yawRate)과 전륜 조향 스크럽 항을 포함해 에너지 폭주를 막는다.
        const dvFwdCoriolis = -vLateral * s.yawRate - (fyF * sinDelta * 0.45) / CAR_MASS;
        const dvLat = (fyF * cosDelta + fyR) / CAR_MASS + vForward * s.yawRate;
        // 공력 요 댐핑(보정 단계에 따라 강화)으로 고속 순간 요 스파이크와 좌우 흔들림을 억제한다.
        const yawDampCoeff = 1.4 + 1.15 * assistStrength;
        const dYawRate =
          (-FRONT_AXLE_Z * fyF * cosDelta + (-REAR_AXLE_Z) * fyR) / effectiveIz -
          s.yawRate * yawDampCoeff;

        const dynVFwd = Math.max(0, vForward + dvFwdCoriolis * subDt);
        const latStabDecay = assistStrength > 0 ? Math.exp(-1.1 * assistStrength * subDt) : 1.0;
        const dynVLat = (vLateral + dvLat * subDt) * latStabDecay;
        const dynYawRate = s.yawRate + dYawRate * subDt;

        // 4~12 m/s 구간에서 기구학(아커만) -> 동역학(슬립각) 모델로 매끄럽게 전환
        const dynBlend = Math.max(0, Math.min(1, (vForward - 4.0) / 8.0));
        const kinVLat = vLateral * Math.exp(-18.0 * subDt);
        const kinYawRate = s.yawRate + (rKin - s.yawRate) * Math.min(1, subDt * 18.0);

        vForward = vForward + (dynVFwd - vForward) * dynBlend;
        vLateral = kinVLat + (dynVLat - kinVLat) * dynBlend;
        s.yawRate = kinYawRate + (dynYawRate - kinYawRate) * dynBlend;
      }

      s.yawRate = Math.max(-3.2, Math.min(3.2, s.yawRate * Math.exp(-0.35 * subDt)));
      s.yaw += s.yawRate * subDt;

      nForwardX = Math.sin(s.yaw);
      nForwardZ = Math.cos(s.yaw);
      nRightX = -Math.cos(s.yaw);
      nRightZ = Math.sin(s.yaw);

      s.vx = nForwardX * vForward + nRightX * vLateral;
      s.vz = nForwardZ * vForward + nRightZ * vLateral;
      s.x += s.vx * subDt;
      s.z += s.vz * subDt;
    }

    // 4. F1 시퀀셜 기어박스 변속 (종방향 감속 반영 직후 판정해 브레이킹 시 즉각 다운쉬프트)
    const gearboxStuckAtCurrent =
      s.machineTrouble.kind === 'gearbox_stuck' && s.gear === s.machineTrouble.stuckGear;
    if (!s.autoGear) {
      if (input.shiftUpPressed && s.gear < 8) {
        if (gearboxStuckAtCurrent) {
          // 수동 변속으로 업쉬프트를 직접 시도하면 싱크로 고착을 강제 리셋한다.
          this.clearMachineTrouble();
          this.troubleCooldown = 28 + Math.random() * 16;
        }
        s.gear = s.gear === 0 ? 1 : s.gear + 1;
      }
      if (input.shiftDownPressed && s.gear > -1) {
        if (s.gear === 1 && vForward < 3) {
          s.gear = -1;
        } else if (s.gear >= 2) {
          const maxSafeDownshiftSpeed = this.getGearTopSpeed(s.gear - 1) * 1.05;
          if (vForward <= maxSafeDownshiftSpeed) {
            s.gear -= 1;
            this.downshiftBlipTimer = 0.11;
          }
        }
      }
    } else {
      if (input.brake > 0.25 && vForward <= 1.0 && input.throttle < 0.1) {
        s.gear = -1;
      } else if ((s.gear === -1 || s.gear === 0) && input.throttle > 0.15) {
        s.gear = 1;
      } else if (s.gear >= 1) {
        // DRS 속도 부스트가 6단 이상에만 적용되므로 업쉬프트 임계치도 6단 이상만 스케일링해 1~5단 고착 버그를 방지한다.
        const drsGearScale = s.drsActive && s.gear >= 6 ? 1.08 : 1.0;
        if (
          !gearboxStuckAtCurrent &&
          s.gear < 8 &&
          vForward > this.getGearTopSpeed(s.gear) * drsGearScale * paceMult * 0.945 &&
          this.autoShiftCooldown <= 0
        ) {
          s.gear++;
          this.autoShiftCooldown = 0.08;
        } else if (s.gear > 1) {
          // 브레이킹 중에는 0.88 비율에서 적극적으로 순차 다운쉬프트해 RPM과 엔진 브레이크를 유지
          const downRatio = input.brake > 0.12 ? 0.88 : 0.78;
          if (vForward < this.getGearTopSpeed(s.gear - 1) * downRatio && this.autoShiftCooldown <= 0) {
            s.gear--;
            this.autoShiftCooldown = 0.085;
            this.downshiftBlipTimer = 0.11;
          }
          // 급정거·충돌 시에는 속도에 맞춰 다단 강제 다운쉬프트
          while (s.gear > 1 && vForward < this.getGearTopSpeed(s.gear - 1) * 0.62) {
            s.gear--;
            this.downshiftBlipTimer = 0.11;
          }
        }
      }
    }

    const totalLen = this.track.totalLength;
    const prevSignedS = proj.s > totalLen * 0.5 ? proj.s - totalLen : proj.s;
    const prevCenterLat =
      proj.lateralOffset +
      (prevForwardX * proj.sample.right.x + prevForwardZ * proj.sample.right.z) *
        CAR_CENTER_FWD_OFFSET;

    // 5. 스텝 이후 투영, 차체 외곽 가드레일·피트월 물리 충돌, 타이어 마모 및 4바퀴 트랙 리미트 판정
    let postProj = this.track.projectPoint(s.x, s.z, s.splineIndex);
    const srx = postProj.sample.right.x;
    const srz = postProj.sample.right.z;
    const fDotR = nForwardX * srx + nForwardZ * srz;
    const rDotR = nRightX * srx + nRightZ * srz;
    const carLatExtent =
      Math.abs(fDotR) * CAR_HALF_LENGTH + Math.abs(rDotR) * CAR_HALF_WIDTH;
    const bodyCenterLat = postProj.lateralOffset + fDotR * CAR_CENTER_FWD_OFFSET;
    const maxPosLat = bodyCenterLat + carLatExtent;
    const minNegLat = bodyCenterLat - carLatExtent;

    const isLasVegas = this.track.definition.environmentTheme === 'lasvegas';
    const pitSign = this.track.getPitSideSign();
    const pitEntryOpenStartS = this.track.getPitEntryStartS(-255) - 20;
    const pitWallEndS = this.track.getPitWallEndS();
    const pitExitEndS = this.track.getPitExitEndS(95);
    const postSignedS = postProj.s > totalLen * 0.5 ? postProj.s - totalLen : postProj.s;
    const inPitOpenZone = postSignedS >= pitEntryOpenStartS && postSignedS <= pitExitEndS + 25;
    const rightWallOffset =
      isLasVegas && !(inPitOpenZone && pitSign > 0)
        ? postProj.sample.widthRight + 2.9
        : BARRIER_WALL_OFFSET;
    const leftWallOffset =
      isLasVegas && !(inPitOpenZone && pitSign < 0)
        ? postProj.sample.widthLeft + 2.9
        : BARRIER_WALL_OFFSET;

    let wallSign = 0;
    let wallExcess = 0;
    if (maxPosLat > rightWallOffset) {
      wallSign = 1;
      wallExcess = maxPosLat - rightWallOffset;
    } else if (minNegLat < -leftWallOffset) {
      wallSign = -1;
      wallExcess = -leftWallOffset - minNegLat;
    }

    if (wallSign !== 0) {
      s.x -= srx * wallSign * wallExcess;
      s.z -= srz * wallSign * wallExcess;

      const normX = srx * wallSign;
      const normZ = srz * wallSign;
      const vOut = s.vx * normX + s.vz * normZ;
      if (vOut > 0) {
        if (vOut > 4.5) {
          s.wallImpactIntensity = Math.min(1, (vOut - 3.5) / 22);
        }
        if (ext?.enableDamage && vOut > 8 && this.barrierDamageCooldown <= 0) {
          this.applyImpactDamage((vOut - 6) / 25, Boolean(ext.allowRetirement));
          this.barrierDamageCooldown = 0.8;
        }
        s.vx -= normX * vOut;
        s.vz -= normZ * vOut;
      }
      s.vx *= 0.95;
      s.vz *= 0.95;
      s.yawRate *= 0.4;
      postProj = this.track.projectPoint(s.x, s.z, postProj.sampleIndex);
    }

    // 5.5 본선과 피트레인을 구분하는 피트월(s ∈ [-185m, pitWallEndS], 좌/우 피트 모두 대칭) 실물리 양면 충돌
    const postSignedForPit = postProj.s > totalLen * 0.5 ? postProj.s - totalLen : postProj.s;
    if (postSignedForPit >= PIT_WALL_START_S && postSignedForPit <= pitWallEndS) {
      const prx = postProj.sample.right.x;
      const prz = postProj.sample.right.z;
      const pfDotR = nForwardX * prx + nForwardZ * prz;
      const prDotR = nRightX * prx + nRightZ * prz;
      const pLatExtent =
        Math.abs(pfDotR) * CAR_HALF_LENGTH + Math.abs(prDotR) * CAR_HALF_WIDTH;
      const pCenterLat = postProj.lateralOffset + pfDotR * CAR_CENTER_FWD_OFFSET;

      // 피트 방향(pitSign: +1=우측, -1=좌측)을 양의 축으로 정규화해 본선↔피트월 좌/우 완전 대칭 충돌 계산
      const pPitMax = pitSign > 0 ? pCenterLat + pLatExtent : -(pCenterLat - pLatExtent);
      const pPitMin = pitSign > 0 ? pCenterLat - pLatExtent : -(pCenterLat + pLatExtent);
      const prevPitLat = prevCenterLat * pitSign;
      const pitEdgeW = pitSign > 0 ? postProj.sample.widthRight : postProj.sample.widthLeft;

      const wallCenterMag = pitEdgeW + PIT_WALL_EXTRA;
      const wallInnerMag = wallCenterMag - PIT_WALL_HALF_THICK;
      const wallOuterMag = wallCenterMag + PIT_WALL_HALF_THICK;

      let pitWallLocalSign = 0;
      let pitWallExcess = 0;
      let pitNoseHit = false;
      if (prevSignedS < PIT_WALL_START_S && prevPitLat <= wallCenterMag && pPitMax > wallInnerMag) {
        pitWallLocalSign = 1;
        pitWallExcess = pPitMax - wallInnerMag;
        pitNoseHit = true;
      } else if (prevPitLat <= wallCenterMag && pPitMax > wallInnerMag) {
        pitWallLocalSign = 1;
        pitWallExcess = pPitMax - wallInnerMag;
      } else if (prevPitLat > wallCenterMag && pPitMin < wallOuterMag) {
        pitWallLocalSign = -1;
        pitWallExcess = wallOuterMag - pPitMin;
      }

      if (pitWallLocalSign !== 0) {
        const worldWallSign = pitWallLocalSign * pitSign;
        s.x -= prx * worldWallSign * pitWallExcess;
        s.z -= prz * worldWallSign * pitWallExcess;

        const normX = prx * worldWallSign;
        const normZ = prz * worldWallSign;
        const vOut = s.vx * normX + s.vz * normZ;
        const spd = Math.hypot(s.vx, s.vz);
        const impactMetric = pitNoseHit ? Math.max(vOut, spd * 0.65) : vOut;

        if (impactMetric > 3.5) {
          s.wallImpactIntensity = Math.max(
            s.wallImpactIntensity,
            Math.min(1, (impactMetric - 3.0) / 20)
          );
        }
        if (ext?.enableDamage && impactMetric > 7.0 && this.barrierDamageCooldown <= 0) {
          this.applyImpactDamage((impactMetric - 5.0) / 22, Boolean(ext.allowRetirement));
          this.barrierDamageCooldown = 0.8;
        }
        if (vOut > 0) {
          s.vx -= normX * vOut * 1.15;
          s.vz -= normZ * vOut * 1.15;
        }
        if (pitNoseHit) {
          s.vx *= 0.68;
          s.vz *= 0.68;
        } else {
          s.vx *= 0.94;
          s.vz *= 0.94;
        }
        s.yawRate *= 0.35;
        postProj = this.track.projectPoint(s.x, s.z, postProj.sampleIndex);
      }
    }

    const postFootprint = this.evaluateFootprint(
      s.x,
      s.z,
      nForwardX,
      nForwardZ,
      nRightX,
      nRightZ,
      postProj,
      allowPitEntryLane
    );
    s.splineIndex = postProj.sampleIndex;
    s.y = postProj.groundY;
    s.surface = postFootprint.dominantSurface;
    s.lateralOffset = postProj.lateralOffset;
    s.inTrackLimits = postFootprint.inTrackLimits;

    const alignDot =
      nForwardX * postProj.sample.tangent.x + nForwardZ * postProj.sample.tangent.z;
    const baseSlopePitch = Math.atan(postProj.slope * alignDot);

    s.forwardSpeed = vForward;
    s.lateralSpeed = vLateral;
    s.speedMps = Math.hypot(s.vx, s.vz);

    // 3D 볼록 연석 서스펜션 바운스·롤·피치 스프링-댐퍼 응답 (low 연석 = 부드러운 승차감/이득, high 소시지 연석 = 크게 튀고 흔들림)
    const suspSubSteps = 2;
    const subSuspDt = dt / suspSubSteps;
    const spdNorm = Math.min(1, s.speedMps / 45);
    this.kerbRipplePhase =
      (this.kerbRipplePhase + s.speedMps * dt * 2.2) % (Math.PI * 2);

    const anyKerb = postFootprint.anyWheelOnKerb;
    const isHighKerb = postFootprint.anyHighKerb;
    const rippleAmp = anyKerb ? (isHighKerb ? 0.055 : 0.012) * spdNorm : 0;
    const targetBounceY = anyKerb
      ? postFootprint.maxKerbHeight * (0.48 + 0.52 * spdNorm) +
        Math.sin(this.kerbRipplePhase) * rippleAmp
      : 0;
    // carMeshBuilder 회전 규약(+X=좌측, -X=우측, Z축 회전=+roll 시 좌측 상승)에 맞춰 좌측 연석 접촉 시 +roll, 우측 연석 접촉 시 -roll
    const rawElevDiffRoll = Math.atan2(
      postFootprint.leftKerbElev - postFootprint.rightKerbElev,
      1.9
    );
    const lateralShakeRoll =
      anyKerb && isHighKerb
        ? Math.sin(this.kerbRipplePhase * 1.45) * 0.042 * spdNorm
        : anyKerb
          ? Math.sin(this.kerbRipplePhase * 1.45) * 0.008 * spdNorm
          : 0;
    const targetRoll = Math.max(
      -0.28,
      Math.min(0.28, rawElevDiffRoll * (0.75 + 0.45 * spdNorm) + lateralShakeRoll)
    );
    const targetPitchBump = Math.max(
      -0.12,
      Math.min(0.12, Math.atan2(postFootprint.frontKerbElev - postFootprint.rearKerbElev, WHEELBASE) * 0.9)
    );

    // 높은 소시지 연석을 고속으로 밟을 때 초기 상향 충격 및 차체 요(Yaw) 흔들림 인가
    if (isHighKerb && s.speedMps > 12) {
      this.bounceVel += postFootprint.maxKerbHeight * (3.2 + 3.8 * spdNorm) * dt;
      if (postFootprint.highKerbLatBias !== 0) {
        s.yawRate += -postFootprint.highKerbLatBias * (0.35 + 0.55 * spdNorm) * dt;
      }
    }

    const omegaY = isHighKerb ? 17.5 : 19.0;
    const zetaY = isHighKerb ? 0.34 : 0.68;
    const omegaR = isHighKerb ? 15.0 : 18.0;
    const zetaR = isHighKerb ? 0.38 : 0.72;
    for (let k = 0; k < suspSubSteps; k++) {
      const ay =
        omegaY * omegaY * (targetBounceY - s.bounceY) -
        2 * zetaY * omegaY * this.bounceVel;
      this.bounceVel += ay * subSuspDt;
      s.bounceY = Math.max(-0.08, Math.min(0.48, s.bounceY + this.bounceVel * subSuspDt));

      const ar =
        omegaR * omegaR * (targetRoll - s.roll) - 2 * zetaR * omegaR * this.rollVel;
      this.rollVel += ar * subSuspDt;
      s.roll = Math.max(-0.34, Math.min(0.34, s.roll + this.rollVel * subSuspDt));

      const ap = 18 * 18 * (targetPitchBump - this.pitchBounce) - 2 * 0.55 * 18 * this.pitchBounceVel;
      this.pitchBounceVel += ap * subSuspDt;
      this.pitchBounce = Math.max(-0.14, Math.min(0.14, this.pitchBounce + this.pitchBounceVel * subSuspDt));
    }

    s.pitch = baseSlopePitch + this.pitchBounce;
    s.throttle = input.throttle;
    s.brake = input.brake;
    s.wheelSpinAngle = (s.wheelSpinAngle + (vForward / 0.33) * dt) % (Math.PI * 2);
    s.rpm = this.computeRpm(s.gear, vForward, input.throttle);

    // 4바퀴 타이어·브레이크·파워유닛 온도 시뮬레이션 및 머신 트러블 생애주기 갱신
    if (enableThermal) {
      const spdNormThermal = Math.min(1, s.speedMps / 88);
      // 좌회전(yawRate > 0) 시 우측 바퀴(FR/RR)에 외측 하중 집중, 우회전 시 좌측(FL/RL)에 집중
      const aLatSigned = vForward * s.yawRate;
      const rightLoadFactor = aLatSigned >= 0 ? 1.32 : 0.68;
      const leftLoadFactor = aLatSigned >= 0 ? 0.68 : 1.32;
      const latHeat = Math.min(42, Math.abs(aLatSigned)) * 0.052;
      const brakeLoadHeat = input.brake * spdNormThermal * 2.0;
      // 카본 브레이크 디스크 열이 림을 통해 전륜 타이어로 전도되는 실제 F1 현상 반영
      const brakeRimHeat = Math.max(0, (s.brakeTempC - 300) / 500) * 0.72;
      const steerSlipHeat = Math.min(0.45, maxFrontSlipAbs) * spdNormThermal * 7.0;
      const frontRollingHeat = 0.38 * spdNormThermal;
      // 고속 직선 풀스로틀은 휠스핀이 없으므로 저속 고토크 가속·실제 슬립 구간에만 후륜 발열을 집중한다.
      const lowSpeedTorqueFactor = Math.max(0.16, 1 - 0.78 * spdNormThermal);
      const driveHeat =
        input.throttle * lowSpeedTorqueFactor * 1.15 +
        s.slipRatio * (2.6 + 3.8 * spdNormThermal) +
        0.42 * spdNormThermal;
      const wetMismatchHeat = wetFactors.mismatch && wetness < 0.25 ? 2.4 * spdNormThermal : 0;
      const coolRate = (0.014 + 0.03 * spdNormThermal + wetness * 0.055) * (1 - s.dirtyAir * 0.24);
      const ambientWheelTarget = trackTempC + 20 * (1 - wetness * 0.55);

      const stepWheel = (cur: number, heat: number): number => {
        const next = cur + (heat - (cur - ambientWheelTarget) * coolRate) * dt;
        return Math.max(trackTempC, Math.min(145, next));
      };

      s.wheelTemps.fl = stepWheel(
        s.wheelTemps.fl,
        latHeat * leftLoadFactor + brakeLoadHeat + brakeRimHeat + steerSlipHeat + frontRollingHeat + wetMismatchHeat
      );
      s.wheelTemps.fr = stepWheel(
        s.wheelTemps.fr,
        latHeat * rightLoadFactor + brakeLoadHeat + brakeRimHeat + steerSlipHeat + frontRollingHeat + wetMismatchHeat
      );
      s.wheelTemps.rl = stepWheel(
        s.wheelTemps.rl,
        latHeat * leftLoadFactor + driveHeat + wetMismatchHeat
      );
      s.wheelTemps.rr = stepWheel(
        s.wheelTemps.rr,
        latHeat * rightLoadFactor + driveHeat + wetMismatchHeat
      );

      // 브레이크 디스크 온도: 제동 시 급상승, 직선 주행풍·수분으로 냉각(더티 에어 시 냉각 저하)
      const brakeHeatGen = input.brake * (145 + 240 * spdNormThermal);
      const brakeCool =
        (s.brakeTempC - (trackTempC + 40)) *
        Math.max(0.02, 0.045 + 0.14 * spdNormThermal + wetness * 0.08 - s.dirtyAir * 0.03);
      s.brakeTempC = Math.max(
        trackTempC + 20,
        Math.min(1050, s.brakeTempC + (brakeHeatGen - brakeCool) * dt)
      );

      // 파워유닛 온도: 클린 에어 풀스로틀 ~105°C 평형 유지, 앞차 더티 에어 장시간 추격 시에만 122°C+ 과열
      const engineAmbientTarget = trackTempC + 44;
      const engineHeatGen =
        (input.throttle * 1.9 + rpmNorm * 1.45) * (1 + s.dirtyAir * 0.52) +
        Math.max(0, (trackTempC - 32) * 0.06);
      const engineCool =
        (s.engineTempC - engineAmbientTarget) *
        (0.055 + 0.115 * spdNormThermal * (1 - s.dirtyAir * 0.58) + wetness * 0.02);
      s.engineTempC = Math.max(72, Math.min(140, s.engineTempC + (engineHeatGen - engineCool) * dt));
    }

    if (!enableTrouble || s.retired || s.finished) {
      if (s.machineTrouble.kind !== 'none') {
        this.clearMachineTrouble();
      }
    } else if (s.machineTrouble.kind !== 'none') {
      s.machineTrouble.remainingSec = Math.max(0, s.machineTrouble.remainingSec - dt);
      let resolved = s.machineTrouble.remainingSec <= 0;

      if (s.machineTrouble.kind === 'gearbox_stuck') {
        // 스로틀을 잠시 떼면(리프트) 싱크로 재정렬로 기어 고착이 즉시 풀린다.
        if (input.throttle < 0.18) {
          this.throttleLiftTimer += dt;
          if (this.throttleLiftTimer >= 0.35) resolved = true;
        } else {
          this.throttleLiftTimer = 0;
        }
      } else if (s.machineTrouble.kind === 'brake_fade') {
        if (s.brakeTempC <= 690) resolved = true;
      } else if (s.machineTrouble.kind === 'engine_overheat') {
        if (s.engineTempC <= 112) resolved = true;
      } else if (s.machineTrouble.kind === 'drs_stuck_open') {
        // 강한 제동으로 유압 리셋 시 플랩 복구
        if (input.brake > 0.72) {
          this.heavyBrakeResetTimer += dt;
          if (this.heavyBrakeResetTimer >= 0.3) resolved = true;
        } else {
          this.heavyBrakeResetTimer = 0;
        }
      }

      if (resolved) {
        this.clearMachineTrouble();
        this.troubleCooldown = 28 + Math.random() * 16;
      }
    } else if (this.troubleCooldown <= 0 && (ext?.raceElapsedSec ?? 0) > 18) {
      // 1) 과열 누적에 따른 결정적 머신 트러블 트리거
      if (s.brakeTempC >= 820) {
        this.triggerMachineTrouble('brake_fade', 12);
      } else if (s.engineTempC >= 122) {
        this.triggerMachineTrouble('engine_overheat', 14);
      } else {
        // 2) 고RPM 지속 부하 시 기어박스 싱크로 트러블 확률 발동
        if (rpmNorm > 0.88 && input.throttle > 0.8 && s.gear >= 3 && s.gear <= 6) {
          this.highRpmStressSec += dt;
          if (this.highRpmStressSec > 4.0) {
            const pPerSec = 0.008 + (s.engineTempC > 112 ? 0.012 : 0);
            if (Math.random() < pPerSec * dt) {
              this.triggerMachineTrouble('gearbox_stuck', 10, s.gear);
            }
          }
        } else {
          this.highRpmStressSec = Math.max(0, this.highRpmStressSec - dt * 1.5);
        }
      }
    }

    // 이탈 후 타이어 오염(Dirty Tires): 그래블·잔디 주행 시 이물질이 묻고 아스팔트 복귀 후 약 2.5~3초에 걸쳐 세척된다.
    if (s.surface === 'gravel' && s.speedMps > 2) {
      s.tireDirt = Math.min(1.0, s.tireDirt + dt * 1.45);
    } else if (s.surface === 'grass' && s.speedMps > 2) {
      s.tireDirt = Math.max(s.tireDirt, Math.min(0.55, s.tireDirt + dt * 0.85));
    } else if (s.tireDirt > 0 && s.speedMps > 3) {
      const scrubRate = (0.25 + 0.16 * Math.min(1, s.speedMps / 50)) * (1 + wetness * 0.85);
      s.tireDirt = Math.max(0, s.tireDirt - scrubRate * dt);
    }

    // Tire Wear (컴파운드·윙 파손 마모 가속 최대 +50%·더티 에어 마모 +18%·우천 미스매치 과열·모드별 스케일 적용)
    if (ext?.enableTireWear && s.speedMps > 5) {
      const loadFactor =
        0.75 +
        0.55 * Math.min(1, Math.abs(vLateral) / 3.8) +
        (s.surface === 'grass' || s.surface === 'gravel' ? 0.35 : 0);
      const wingWearMult = ext?.enableDamage ? 1 + (s.frontWingDamage / 0.4) * 0.5 : 1.0;
      const dirtyAirWearMult = 1 + s.dirtyAir * 0.18;
      const wearScale = ext?.tireWearScale ?? 1.0;
      const wearRate =
        BASE_TIRE_WEAR_RATE *
        this.tireMgmtMult *
        compoundSpec.wearMult *
        wetFactors.wearMult *
        (thermal ? thermal.wearMult : 1.0) *
        wearScale *
        loadFactor *
        wingWearMult *
        dirtyAirWearMult;
      const minFloor = ext?.allowTireCliff || ext?.allowRetirement ? 0.15 : 0.3;
      s.tireLife = Math.max(minFloor, s.tireLife - wearRate * dt);
    }

    // 언더스티어 전륜 슬립과 차체 횡슬립을 모두 반영한 오디오·진동용 슬립 비율
    const bodySlipRad = Math.atan2(Math.abs(vLateral), Math.max(8, Math.abs(vForward)));
    const effectiveSlip = Math.max(bodySlipRad, maxFrontSlipAbs * 0.72);
    s.slipRatio =
      s.speedMps > 8 ? Math.min(1, Math.max(0, (effectiveSlip - 0.065) / 0.15)) : 0;
    s.kerbIntensity =
      postFootprint.anyWheelOnKerb && s.speedMps > 6
        ? Math.min(1, (s.speedMps / 45) * (postFootprint.anyHighKerb ? 1.0 : 0.48))
        : 0;
    s.kerbSeverity = postFootprint.anyWheelOnKerb
      ? postFootprint.anyHighKerb
        ? Math.min(1, 0.7 + (Math.min(1, s.speedMps / 45)) * 0.3)
        : Math.min(0.45, 0.16 + (Math.min(1, s.speedMps / 45)) * 0.24)
      : Math.max(0, s.kerbSeverity - dt * 4.5);

    // Track Limits detection & Time Trial 랩 무효화 판정
    let event: StepEvent | null = null;
    if (
      ext?.invalidateOnOffTrack &&
      !s.inTrackLimits &&
      !s.currentLapInvalid &&
      s.cumulativeDistance > 15
    ) {
      s.currentLapInvalid = true;
      event = {
        type: 'lap_invalidated',
        invalidateReason: 'off_track',
      };
    }

    if (
      ext?.trackLimitsEnabled &&
      !s.inTrackLimits &&
      s.speedMps > 15 &&
      s.cumulativeDistance > 50 &&
      this.trackLimitCooldown <= 0
    ) {
      this.trackLimitCooldown = 2.5;

      // 급코너 안쪽 고속 코너 컷팅 판정 (좌회전=+curvature -> 내측은 -lat, 우회전=-curvature -> 내측은 +lat)
      const trueCurv = postProj.sample.curvature * 2.0;
      const insideExcess =
        trueCurv > 0
          ? -postProj.lateralOffset - postProj.sample.widthLeft
          : trueCurv < 0
            ? postProj.lateralOffset - postProj.sample.widthRight
            : -999;
      const isSevereCornerCut =
        Math.abs(trueCurv) >= 0.012 && insideExcess >= 1.6 && s.speedMps > 28;

      if (ext.strictQualiTrackLimits) {
        const added = isSevereCornerCut ? 3 : 2;
        s.trackLimitWarnings += 1;
        s.penaltySeconds += added;
        event = {
          type: isSevereCornerCut ? 'corner_cut_penalty' : 'track_limit_penalty',
          warnings: s.trackLimitWarnings,
          penaltySeconds: s.penaltySeconds,
          addedPenaltySec: added,
        };
      } else if (isSevereCornerCut) {
        s.trackLimitWarnings += 1;
        s.penaltySeconds += 3;
        event = {
          type: 'corner_cut_penalty',
          warnings: s.trackLimitWarnings,
          penaltySeconds: s.penaltySeconds,
          addedPenaltySec: 3,
        };
      } else {
        s.trackLimitWarnings += 1;
        if (s.trackLimitWarnings >= 5) {
          const added = s.trackLimitWarnings >= 8 ? 5 : 3;
          s.penaltySeconds += added;
          event = {
            type: 'track_limit_penalty',
            warnings: s.trackLimitWarnings,
            penaltySeconds: s.penaltySeconds,
            addedPenaltySec: added,
          };
        } else {
          event = {
            type: 'track_limit_warning',
            warnings: s.trackLimitWarnings,
          };
        }
      }
    }

    const lapEvent = this.updateProgressAndTiming(dt, postProj.s, postProj.t, ext?.raceElapsedSec);
    return lapEvent ?? event;
  }

  private updateProgressAndTiming(
    dt: number,
    newS: number,
    newT: number,
    raceElapsedSec?: number
  ): StepEvent | null {
    const s = this.state;
    const total = this.track.totalLength;

    let dsStep = newS - this.prevTrackS;
    if (dsStep < -total * 0.5) dsStep += total;
    if (dsStep > total * 0.5) dsStep -= total;
    this.prevTrackS = newS;

    const prevCum = s.cumulativeDistance;
    s.cumulativeDistance += dsStep;

    const prevLapIdx = Math.floor(prevCum / total);
    const newLapIdx = Math.floor(s.cumulativeDistance / total);

    s.currentLapTime += dt;

    let lapEvent: StepEvent | null = null;

    if (newLapIdx > prevLapIdx) {
      if (prevLapIdx < 0) {
        // Crossed start line from grid/qualifying run-up -> begin timed Lap 1 cleanly
        s.lap = 1;
        s.currentLapTime = 0;
        s.currentSectorStart = 0;
        s.lastSectorIdx = 0;
        s.sectorTimes = [null, null, null];
      } else {
        // Completed a full timed lap
        s.sectorTimes[2] = s.currentLapTime - s.currentSectorStart;
        const completedLap = s.lap;
        const completedSectors: [number | null, number | null, number | null] = [
          s.sectorTimes[0],
          s.sectorTimes[1],
          s.sectorTimes[2],
        ];
        s.lastCompletedSectors = [completedSectors[0], completedSectors[1], completedSectors[2]];
        s.lapSummaryHoldTimer = 4.5;
        const lapValid = !s.currentLapInvalid;
        s.lastLapTime = s.currentLapTime;
        if (lapValid && (s.bestLapTime === null || s.currentLapTime < s.bestLapTime)) {
          s.bestLapTime = s.currentLapTime;
        }
        lapEvent = {
          type: 'lap_complete',
          lapTime: s.currentLapTime,
          lapValid,
          completedLap,
          sectorTimes: completedSectors,
        };
        s.currentLapInvalid = false;
        s.lap = newLapIdx + 1;
        s.currentLapTime = 0;
        s.currentSectorStart = 0;
        s.lastSectorIdx = 0;
        s.sectorTimes = [null, null, null];
        if (raceElapsedSec !== undefined && !s.finished) {
          // RaceSessionManager checks finished state via lap > targetLaps
          s.finishTime = raceElapsedSec;
        }
      }
    } else if (newLapIdx >= 0) {
      s.lap = newLapIdx + 1;
      const sector2Start = this.track.definition.sectors[1];
      const sector3Start = this.track.definition.sectors[2];
      const curSector = newT < sector2Start ? 0 : newT < sector3Start ? 1 : 2;
      if (curSector > s.lastSectorIdx) {
        const completedIdx = s.lastSectorIdx as 0 | 1 | 2;
        const secTime = s.currentLapTime - s.currentSectorStart;
        s.sectorTimes[completedIdx] = secTime;
        s.lapSummaryHoldTimer = 0;
        s.currentSectorStart = s.currentLapTime;
        s.lastSectorIdx = curSector;
        lapEvent = {
          type: 'sector_complete',
          sectorIndex: completedIdx,
          sectorTime: secTime,
        };
      }
    }

    s.trackProgressT = newT;
    return lapEvent;
  }

  /**
   * 3D 메시와 일치하는 4바퀴 위치를 개별 평가해 전·후륜 그립, 노면 판정,
   * FIA 흰선 기준 4바퀴 트랙 리미트(타이어 접지면 일부라도 흰선·아스팔트에 닿아 있으면 정상)를 계산한다.
   */
  private evaluateFootprint(
    x: number,
    z: number,
    fwdX: number,
    fwdZ: number,
    rightX: number,
    rightZ: number,
    centerProj: TrackProjection,
    allowPitEntryLane = false
  ): {
    grip: number;
    frontGrip: number;
    rearGrip: number;
    dragMult: number;
    maxSpeedMult: number;
    dominantSurface: SurfaceType;
    anyWheelOnKerb: boolean;
    anyHighKerb: boolean;
    maxKerbHeight: number;
    leftKerbElev: number;
    rightKerbElev: number;
    frontKerbElev: number;
    rearKerbElev: number;
    highKerbLatBias: number;
    inTrackLimits: boolean;
  } {
    let frontGripSum = 0;
    let rearGripSum = 0;
    let dragSum = 0;
    let maxSpeedSum = 0;
    let worstSurface: SurfaceType = 'asphalt';
    let anyWheelOnKerb = false;
    let anyHighKerb = false;
    let maxKerbHeight = 0;
    let leftKerbElev = 0;
    let rightKerbElev = 0;
    let frontKerbElevSum = 0;
    let rearKerbElevSum = 0;
    let highKerbLatBias = 0;
    let anyWheelInLimits = false;

    for (let i = 0; i < WHEEL_SPECS.length; i++) {
      const w = WHEEL_SPECS[i];
      const wx = x + rightX * w.lx + fwdX * w.lz;
      const wz = z + rightZ * w.lx + fwdZ * w.lz;
      const wp = this.track.projectPoint(wx, wz, centerProj.sampleIndex);
      const ws = wp.surface;
      const kerbHit = this.track.sampleKerbAt(wp.sample, wp.lateralOffset);
      const phys = SURFACE_PHYSICS[ws];
      let wGrip = phys.grip;
      let wDrag = phys.dragMult;
      let wMaxSpeed = phys.maxSpeedMult;

      if (kerbHit.onKerb) {
        anyWheelOnKerb = true;
        if (kerbHit.elevation > maxKerbHeight) maxKerbHeight = kerbHit.elevation;
        if (w.lx < 0) leftKerbElev = Math.max(leftKerbElev, kerbHit.elevation);
        else rightKerbElev = Math.max(rightKerbElev, kerbHit.elevation);
        if (w.isFront) frontKerbElevSum += kerbHit.elevation * 0.5;
        else rearKerbElevSum += kerbHit.elevation * 0.5;

        if (kerbHit.profile === 'low') {
          // 공략 시 이득인 낮은 연석: 그립·감속 손실 최소화
          wGrip = 0.985;
          wDrag = 1.005;
          wMaxSpeed = 0.996;
        } else if (kerbHit.profile === 'high') {
          // 밟으면 차가 튀어 손해인 소시지 연석: 접지력 급감 + 강한 항력 손실
          anyHighKerb = true;
          wGrip = 0.74;
          wDrag = 1.12;
          wMaxSpeed = 0.89;
          highKerbLatBias += w.lx < 0 ? -1 : 1;
        }
      }

      if (w.isFront) {
        frontGripSum += wGrip;
      } else {
        rearGripSum += wGrip;
      }
      dragSum += wDrag;
      maxSpeedSum += wMaxSpeed;

      if (ws === 'kerb') anyWheelOnKerb = true;
      if (SURFACE_PRIORITY[ws] > SURFACE_PRIORITY[worstSurface]) {
        worstSurface = ws;
      }

      // 차체 요(Yaw) 기울기까지 반영한 타이어 접지면의 횡방향 투영 반폭 계산
      const wheelLatExtent =
        Math.abs(rightX * wp.sample.right.x + rightZ * wp.sample.right.z) * w.halfWidth +
        Math.abs(fwdX * wp.sample.right.x + fwdZ * wp.sample.right.z) * 0.22;

      // FIA 흰선 기준: 타이어 접지면의 안쪽 끝이 트랙 폭(흰선 포함, +0.03m 스플라인 보정)에 걸쳐 있으면 정상
      // 피트 진입/출구 램프 구간 피트 쪽 이탈은 트랙 리미트 위반으로 간주하지 않는다.
      const pitEntryExtra = allowPitEntryLane ? this.track.getPitEntryExtraWidth(wp.s) : 0;
      const pitSign = this.track.getPitSideSign();
      const leftExtra = pitSign < 0 ? pitEntryExtra : 0;
      const rightExtra = pitSign > 0 ? pitEntryExtra : 0;
      const wheelInLimits =
        wp.lateralOffset + wheelLatExtent >= -(wp.sample.widthLeft + 0.03 + leftExtra) &&
        wp.lateralOffset - wheelLatExtent <= wp.sample.widthRight + 0.03 + rightExtra;
      if (wheelInLimits) anyWheelInLimits = true;
    }

    const frontGrip = frontGripSum * 0.5;
    const rearGrip = rearGripSum * 0.5;

    return {
      grip: (frontGrip + rearGrip) * 0.5,
      frontGrip,
      rearGrip,
      dragMult: dragSum * 0.25,
      maxSpeedMult: maxSpeedSum * 0.25,
      dominantSurface: worstSurface,
      anyWheelOnKerb,
      anyHighKerb,
      maxKerbHeight,
      leftKerbElev,
      rightKerbElev,
      frontKerbElev: frontKerbElevSum,
      rearKerbElev: rearKerbElevSum,
      highKerbLatBias,
      inTrackLimits: anyWheelInLimits,
    };
  }
}
