import type { ControlInput } from '../input/InputManager';
import { TrackSpline } from '../track/TrackSpline';
import type { SurfaceType, TeamDef, TrackProjection } from '../track/types';

const WHEEL_HALF_TRACK = 1.05;
const WHEEL_HALF_BASE = 1.60;
const CAR_HALF_WIDTH = 1.16;
const CAR_HALF_LENGTH = 2.68;
const CAR_CENTER_FWD_OFFSET = 0.25;
const BARRIER_WALL_OFFSET = 30.3;

const WHEEL_LOCAL_OFFSETS: ReadonlyArray<readonly [number, number]> = [
  [-WHEEL_HALF_TRACK, WHEEL_HALF_BASE],
  [WHEEL_HALF_TRACK, WHEEL_HALF_BASE],
  [-WHEEL_HALF_TRACK, -WHEEL_HALF_BASE],
  [WHEEL_HALF_TRACK, -WHEEL_HALF_BASE],
];

const SURFACE_PRIORITY: Record<SurfaceType, number> = {
  asphalt: 0,
  kerb: 1,
  grass: 2,
  gravel: 3,
};

export interface CarState {
  x: number;
  y: number;
  z: number;
  yaw: number; // radians, forward = (sin(yaw), 0, cos(yaw))
  pitch: number;
  prevX: number;
  prevY: number;
  prevZ: number;
  prevYaw: number;
  prevPitch: number;
  prevSteerAngle: number;
  prevWheelSpinAngle: number;
  vx: number;
  vz: number;
  speedMps: number;
  forwardSpeed: number;
  lateralSpeed: number;
  steerAngle: number;
  rpm: number;
  gear: number; // -1 = R, 0 = N, 1..8
  autoGear: boolean;
  throttle: number;
  brake: number;
  surface: SurfaceType;
  slipRatio: number; // 0..1 for skid SFX
  kerbIntensity: number; // 0..1 for kerb SFX
  wallImpactIntensity: number; // 0..1 for haptic rumble on barrier collision
  wheelSpinAngle: number;

  // Race & Simcade telemetry
  tireLife: number; // 1.0 -> 0.30 floor in Quick Race
  frontWingDamage: number; // 0.0 -> 0.40 cap in Quick Race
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
  trackLimitsEnabled?: boolean;
  invalidateOnOffTrack?: boolean;
  raceElapsedSec?: number;
}

export interface StepEvent {
  type:
    | 'track_limit_warning'
    | 'track_limit_penalty'
    | 'sector_complete'
    | 'lap_complete'
    | 'lap_invalidated';
  warnings?: number;
  penaltySeconds?: number;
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
  private brakingMult = 1;
  private tireMgmtMult = 1;

  private prevTrackS = 0;
  private trackLimitCooldown = 0;
  private barrierDamageCooldown = 0;

  constructor(track: TrackSpline) {
    this.track = track;
    this.state = this.createInitialState();
    this.resetToGrid();
  }

  public setCarStats(stats: TeamDef['carStats']): void {
    this.topSpeedMult = 1 + (stats.topSpeed - 90) * 0.011;
    this.aeroDragMult = 1 - (stats.topSpeed - 90) * 0.022;
    this.accelMult = 1 + (stats.acceleration - 90) * 0.018;
    this.corneringMult = 1 + (stats.cornering - 90) * 0.016;
    this.brakingMult = 1 + (stats.braking - 90) * 0.017;
    this.tireMgmtMult = 1 - (stats.tireManagement - 90) * 0.016;
  }

  private getGearTopSpeed(gear: number): number {
    if (gear <= 0) return 0;
    const base = GEAR_TOP_SPEEDS[gear];
    if (gear >= 6) return base * this.topSpeedMult;
    if (gear >= 4) return base * (1 + (this.topSpeedMult - 1) * 0.5);
    return base;
  }

  private createInitialState(): CarState {
    return {
      x: 0,
      y: 0,
      z: 0,
      yaw: 0,
      pitch: 0,
      prevX: 0,
      prevY: 0,
      prevZ: 0,
      prevYaw: 0,
      prevPitch: 0,
      prevSteerAngle: 0,
      prevWheelSpinAngle: 0,
      vx: 0,
      vz: 0,
      speedMps: 0,
      forwardSpeed: 0,
      lateralSpeed: 0,
      steerAngle: 0,
      rpm: 4200,
      gear: 1,
      autoGear: true,
      throttle: 0,
      brake: 0,
      surface: 'asphalt',
      slipRatio: 0,
      kerbIntensity: 0,
      wallImpactIntensity: 0,
      wheelSpinAngle: 0,
      tireLife: 1.0,
      frontWingDamage: 0,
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
    this.state.prevX = this.state.x;
    this.state.prevY = this.state.y;
    this.state.prevZ = this.state.z;
    this.state.prevYaw = yaw;
    this.state.prevPitch = 0;
    this.state.prevSteerAngle = 0;
    this.state.prevWheelSpinAngle = this.state.wheelSpinAngle;
    this.state.vx = sample.tangent.x * initialSpeedMps;
    this.state.vz = sample.tangent.z * initialSpeedMps;
    this.state.speedMps = initialSpeedMps;
    this.state.forwardSpeed = initialSpeedMps;
    this.state.lateralSpeed = 0;
    this.state.steerAngle = 0;
    this.state.gear = initialSpeedMps > 45 ? 5 : 1;
    this.state.rpm = this.computeRpm(this.state.gear, initialSpeedMps, 0);
    this.state.surface = 'asphalt';
    this.state.slipRatio = 0;
    this.state.kerbIntensity = 0;
    this.state.wallImpactIntensity = 0;
    this.state.tireLife = 1.0;
    this.state.frontWingDamage = 0;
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
    this.state.prevSteerAngle = this.state.steerAngle;
    this.state.prevWheelSpinAngle = this.state.wheelSpinAngle;
    this.state.vx = 0;
    this.state.vz = 0;
    this.state.speedMps = 0;
    this.state.forwardSpeed = 0;
    this.state.lateralSpeed = 0;
    this.state.gear = 1;
    this.state.rpm = 4200;
    this.prevTrackS = sample.s;
  }

  public applyImpactDamage(intensity: number): void {
    const added = Math.max(0, Math.min(0.22, intensity * 0.16));
    this.state.frontWingDamage = Math.min(0.4, this.state.frontWingDamage + added);
  }

  private computeRpm(gear: number, forwardSpeed: number, throttle: number): number {
    if (gear <= 0) {
      return Math.min(13500, 4200 + throttle * 7500);
    }
    const low = gear === 1 ? 0 : this.getGearTopSpeed(gear - 1) * 0.68;
    const high = this.getGearTopSpeed(gear);
    const frac = Math.max(0, Math.min(1.04, (Math.abs(forwardSpeed) - low) / (high - low)));
    let rpm = 4800 + frac * 8400 + throttle * 300;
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
    s.prevSteerAngle = s.steerAngle;
    s.prevWheelSpinAngle = s.wheelSpinAngle;
    s.wallImpactIntensity = 0;
    s.lapSummaryHoldTimer = Math.max(0, s.lapSummaryHoldTimer - dt);
    this.revLimiterPhase = (this.revLimiterPhase + dt * 65) % (Math.PI * 2);
    this.trackLimitCooldown = Math.max(0, this.trackLimitCooldown - dt);
    this.barrierDamageCooldown = Math.max(0, this.barrierDamageCooldown - dt);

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
    s.drsActive = Boolean(ext?.drsActive);
    s.drsArmed = Boolean(ext?.drsArmed);

    if (ext?.holdOnGrid) {
      s.vx = 0;
      s.vz = 0;
      s.speedMps = 0;
      s.forwardSpeed = 0;
      s.lateralSpeed = 0;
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

    const preFootprint = this.evaluateFootprint(
      s.x,
      s.z,
      prevForwardX,
      prevForwardZ,
      prevRightX,
      prevRightZ,
      proj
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
      s.gear = 1;
      s.throttle = 0;
      s.brake = 0;
      s.rpm = 4200;
      return null;
    }

    const surfaceMod = preFootprint;
    const paceMult = ext?.paceMultiplier ?? 1.0;

    // Quick Race Tire & Damage modifiers
    const tireGripFactor = ext?.enableTireWear ? 0.8 + 0.2 * s.tireLife : 1.0;
    const damageSpeedMult = ext?.enableDamage ? 1 - s.frontWingDamage * 0.16 : 1.0;
    const damageCornerMult = ext?.enableDamage ? 1 - s.frontWingDamage * 0.24 : 1.0;

    // Gentle partial recovery of wing damage in Quick Race (since pit stops are disabled)
    if (ext?.enableDamage && s.frontWingDamage > 0) {
      s.frontWingDamage = Math.max(0, s.frontWingDamage - dt * 0.006);
    }

    // 1. Gearbox handling (Manual with downshift protection / Auto)
    if (!s.autoGear) {
      if (input.shiftUpPressed && s.gear < 8) {
        s.gear = s.gear === 0 ? 1 : s.gear + 1;
      }
      if (input.shiftDownPressed && s.gear > -1) {
        if (s.gear === 1 && prevForwardSpeed < 3) {
          s.gear = -1;
        } else if (s.gear >= 2) {
          const maxSafeDownshiftSpeed = this.getGearTopSpeed(s.gear - 1) * 1.03;
          if (prevForwardSpeed <= maxSafeDownshiftSpeed) {
            s.gear -= 1;
          }
        }
      }
    } else {
      if (input.brake > 0.25 && prevForwardSpeed <= 1.0 && input.throttle < 0.1) {
        s.gear = -1;
      } else if (s.gear === -1 && input.throttle > 0.15) {
        s.gear = 1;
      } else if (s.gear >= 1) {
        const drsGearScale = s.drsActive ? 1.08 : 1.0;
        while (s.gear < 8 && prevForwardSpeed > this.getGearTopSpeed(s.gear) * drsGearScale * 0.94) {
          s.gear++;
        }
        while (s.gear > 1 && prevForwardSpeed < this.getGearTopSpeed(s.gear - 1) * 0.7) {
          s.gear--;
        }
      }
    }

    // 2. Steering & Yaw update
    const speedRatio = Math.min(1, Math.max(0, Math.abs(prevForwardSpeed) / 93));
    const steerDir = Math.abs(prevForwardSpeed) > 0.2 ? Math.sign(prevForwardSpeed) : 1;
    s.steerAngle = input.steer * 0.42;

    const effectiveCornerMult = this.corneringMult * tireGripFactor * damageCornerMult;
    const speedTurnFactor = Math.min(1, Math.abs(prevForwardSpeed) / 9.5);
    const highSpeedStability = 1.0 - 0.34 * speedRatio;
    const maxYawRate = 2.05 * surfaceMod.grip * highSpeedStability * effectiveCornerMult;
    const yawDelta = -input.steer * steerDir * maxYawRate * speedTurnFactor * dt;
    s.yaw += yawDelta;

    const nForwardX = Math.sin(s.yaw);
    const nForwardZ = Math.cos(s.yaw);
    const nRightX = -Math.cos(s.yaw);
    const nRightZ = Math.sin(s.yaw);

    let vForward = s.vx * nForwardX + s.vz * nForwardZ;
    let vLateral = s.vx * nRightX + s.vz * nRightZ;

    // 3. RPM & Gear-Ratio Longitudinal Physics
    const preStepRpm = this.computeRpm(s.gear, vForward, input.throttle);
    const rpmNorm = Math.max(0, Math.min(1, (preStepRpm - 4500) / 8800));
    const powerBand = 0.65 + 0.35 * Math.sin(rpmNorm * Math.PI * 0.85);
    const baseMaxAccel = 16.0 * (1 - 0.32 * speedRatio) * this.accelMult * paceMult;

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
        paceMult *
        damageSpeedMult;
      const tcsScale = (0.65 + 0.35 * surfaceMod.grip) * tireGripFactor;

      if (vForward >= gearTop) {
        accelCmd -= 6.0 * (vForward - gearTop);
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
            36.0 * (0.55 + 0.45 * surfaceMod.grip) * this.brakingMult * tireGripFactor;
          accelCmd -= input.brake * brakeDecel;
        } else {
          vForward = Math.max(0, vForward);
        }
      }
    }

    // Aerodynamic drag reduced by Slipstream (up to -28%) and DRS (-25%)
    const aeroReduction = (1 - s.slipstream * 0.28) * (s.drsActive ? 0.75 : 1.0);
    const aeroDrag =
      0.00062 *
      vForward *
      Math.abs(vForward) *
      surfaceMod.dragMult *
      this.aeroDragMult *
      aeroReduction;
    const rollingDrag = (0.35 + 0.015 * Math.abs(vForward)) * surfaceMod.dragMult;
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
      damageSpeedMult;
    if (vForward > maxForward) {
      vForward += (maxForward - vForward) * Math.min(1, dt * 3.5);
    }
    if (vForward < -22) vForward = -22;
    if (Math.abs(vForward) < 0.08 && input.throttle < 0.05 && input.brake < 0.05) {
      vForward = 0;
    }

    // 4. Lateral tire grip dampening
    const lateralStiffness =
      24.0 *
      surfaceMod.grip *
      (0.9 + 0.25 * speedRatio) *
      effectiveCornerMult *
      effectiveCornerMult;
    vLateral *= Math.exp(-lateralStiffness * dt);

    s.vx = nForwardX * vForward + nRightX * vLateral;
    s.vz = nForwardZ * vForward + nRightZ * vLateral;

    s.x += s.vx * dt;
    s.z += s.vz * dt;

    // 5. 스텝 이후 투영, 차체 외곽 가드레일, 타이어 마모 및 4바퀴 트랙 리미트 판정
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

    let wallSign = 0;
    let wallExcess = 0;
    if (maxPosLat > BARRIER_WALL_OFFSET) {
      wallSign = 1;
      wallExcess = maxPosLat - BARRIER_WALL_OFFSET;
    } else if (minNegLat < -BARRIER_WALL_OFFSET) {
      wallSign = -1;
      wallExcess = -BARRIER_WALL_OFFSET - minNegLat;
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
          this.applyImpactDamage((vOut - 6) / 25);
          this.barrierDamageCooldown = 0.8;
        }
        s.vx -= normX * vOut;
        s.vz -= normZ * vOut;
      }
      s.vx *= 0.95;
      s.vz *= 0.95;
      postProj = this.track.projectPoint(s.x, s.z, postProj.sampleIndex);
    }

    const postFootprint = this.evaluateFootprint(
      s.x,
      s.z,
      nForwardX,
      nForwardZ,
      nRightX,
      nRightZ,
      postProj
    );
    s.splineIndex = postProj.sampleIndex;
    s.y = postProj.groundY;
    s.surface = postFootprint.dominantSurface;
    s.lateralOffset = postProj.lateralOffset;
    s.inTrackLimits = postFootprint.inTrackLimits;

    const alignDot =
      nForwardX * postProj.sample.tangent.x + nForwardZ * postProj.sample.tangent.z;
    s.pitch = Math.atan(postProj.slope * alignDot);

    s.forwardSpeed = vForward;
    s.lateralSpeed = vLateral;
    s.speedMps = Math.hypot(s.vx, s.vz);
    s.throttle = input.throttle;
    s.brake = input.brake;
    s.wheelSpinAngle = (s.wheelSpinAngle + (vForward / 0.33) * dt) % (Math.PI * 2);
    s.rpm = this.computeRpm(s.gear, vForward, input.throttle);

    // Quick Race Tire Wear (1.0 -> 0.30 floor over ~21 laps)
    if (ext?.enableTireWear && s.speedMps > 5) {
      const loadFactor =
        0.75 +
        0.55 * Math.min(1, Math.abs(vLateral) / 3.8) +
        (s.surface === 'grass' || s.surface === 'gravel' ? 0.35 : 0);
      const wearRate = 0.00038 * this.tireMgmtMult * loadFactor;
      s.tireLife = Math.max(0.3, s.tireLife - wearRate * dt);
    }

    // Audio telemetry signals
    const slipAngleRad = Math.atan2(Math.abs(vLateral), Math.max(8, Math.abs(vForward)));
    s.slipRatio =
      s.speedMps > 8 ? Math.min(1, Math.max(0, (slipAngleRad - 0.035) / 0.12)) : 0;
    s.kerbIntensity =
      postFootprint.anyWheelOnKerb && s.speedMps > 6 ? Math.min(1, s.speedMps / 45) : 0;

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
      this.trackLimitCooldown = 3.0;
      s.trackLimitWarnings += 1;
      if (s.trackLimitWarnings >= 4 && s.trackLimitWarnings % 2 === 0) {
        s.penaltySeconds += 5;
        event = {
          type: 'track_limit_penalty',
          warnings: s.trackLimitWarnings,
          penaltySeconds: s.penaltySeconds,
        };
      } else {
        event = {
          type: 'track_limit_warning',
          warnings: s.trackLimitWarnings,
        };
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

  /** 네 바퀴 접지면을 개별 평가해 노면 그립, 연석 진동, 4바퀴 트랙 리미트를 판정한다. */
  private evaluateFootprint(
    x: number,
    z: number,
    fwdX: number,
    fwdZ: number,
    rightX: number,
    rightZ: number,
    centerProj: TrackProjection
  ): {
    grip: number;
    dragMult: number;
    maxSpeedMult: number;
    dominantSurface: SurfaceType;
    anyWheelOnKerb: boolean;
    inTrackLimits: boolean;
  } {
    let gripSum = 0;
    let dragSum = 0;
    let maxSpeedSum = 0;
    let worstSurface: SurfaceType = 'asphalt';
    let anyWheelOnKerb = false;
    let anyWheelInLimits = false;

    for (let i = 0; i < WHEEL_LOCAL_OFFSETS.length; i++) {
      const [lx, lz] = WHEEL_LOCAL_OFFSETS[i];
      const wx = x + rightX * lx + fwdX * lz;
      const wz = z + rightZ * lx + fwdZ * lz;
      const wp = this.track.projectPoint(wx, wz, centerProj.sampleIndex);
      const ws = wp.surface;
      const phys = SURFACE_PHYSICS[ws];
      gripSum += phys.grip;
      dragSum += phys.dragMult;
      maxSpeedSum += phys.maxSpeedMult;

      if (ws === 'kerb') anyWheelOnKerb = true;
      if (SURFACE_PRIORITY[ws] > SURFACE_PRIORITY[worstSurface]) {
        worstSurface = ws;
      }

      const wheelInLimits =
        wp.lateralOffset >= -(wp.sample.widthLeft + 0.15) &&
        wp.lateralOffset <= wp.sample.widthRight + 0.15;
      if (wheelInLimits) anyWheelInLimits = true;
    }

    return {
      grip: gripSum * 0.25,
      dragMult: dragSum * 0.25,
      maxSpeedMult: maxSpeedSum * 0.25,
      dominantSurface: worstSurface,
      anyWheelOnKerb,
      inTrackLimits: anyWheelInLimits,
    };
  }
}
