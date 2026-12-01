import type { ControlInput } from '../input/InputManager';
import { TrackSpline } from '../track/TrackSpline';
import type { SurfaceType, TeamDef } from '../track/types';

export interface CarState {
  x: number;
  y: number;
  z: number;
  yaw: number; // radians, forward = (sin(yaw), 0, cos(yaw))
  pitch: number;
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
  wheelSpinAngle: number;

  // Lap & Sector timing
  lap: number;
  currentLapTime: number;
  lastLapTime: number | null;
  bestLapTime: number | null;
  sectorTimes: [number | null, number | null, number | null];
  currentSectorStart: number;
  lastSectorIdx: number;
  trackProgressT: number;
  splineIndex: number;
  lateralOffset: number;
  inTrackLimits: boolean;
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
  private lapArmed = false;
  private revLimiterPhase = 0;
  private topSpeedMult = 1;
  private accelMult = 1;
  private corneringMult = 1;
  private brakingMult = 1;

  constructor(track: TrackSpline) {
    this.track = track;
    this.state = this.createInitialState();
    this.resetToGrid();
  }

  public setCarStats(stats: TeamDef['carStats']): void {
    this.topSpeedMult = 1 + (stats.topSpeed - 90) * 0.0045;
    this.accelMult = 1 + (stats.acceleration - 90) * 0.008;
    this.corneringMult = 1 + (stats.cornering - 90) * 0.007;
    this.brakingMult = 1 + (stats.braking - 90) * 0.008;
  }

  private createInitialState(): CarState {
    return {
      x: 0,
      y: 0,
      z: 0,
      yaw: 0,
      pitch: 0,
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
      wheelSpinAngle: 0,
      lap: 1,
      currentLapTime: 0,
      lastLapTime: null,
      bestLapTime: null,
      sectorTimes: [null, null, null],
      currentSectorStart: 0,
      lastSectorIdx: 0,
      trackProgressT: 0,
      splineIndex: 0,
      lateralOffset: 0,
      inTrackLimits: true,
    };
  }

  public resetToGrid(): void {
    const startSample = this.track.getSampleAt(0);
    const yaw = Math.atan2(startSample.tangent.x, startSample.tangent.z);

    this.state.x = startSample.position.x;
    this.state.y = startSample.position.y;
    this.state.z = startSample.position.z;
    this.state.yaw = yaw;
    this.state.pitch = 0;
    this.state.vx = 0;
    this.state.vz = 0;
    this.state.speedMps = 0;
    this.state.forwardSpeed = 0;
    this.state.lateralSpeed = 0;
    this.state.steerAngle = 0;
    this.state.rpm = 4200;
    this.state.gear = 1;
    this.state.surface = 'asphalt';
    this.state.slipRatio = 0;
    this.state.kerbIntensity = 0;
    this.state.currentLapTime = 0;
    this.state.sectorTimes = [null, null, null];
    this.state.currentSectorStart = 0;
    this.state.lastSectorIdx = 0;
    this.state.trackProgressT = startSample.t;
    this.state.splineIndex = 0;
    this.state.lateralOffset = 0;
    this.state.inTrackLimits = true;
    this.lapArmed = false;
  }

  public resetToNearestTrackPoint(): void {
    const sample = this.track.getSampleAt(this.state.splineIndex);
    this.state.x = sample.position.x;
    this.state.y = sample.position.y;
    this.state.z = sample.position.z;
    this.state.yaw = Math.atan2(sample.tangent.x, sample.tangent.z);
    this.state.vx = 0;
    this.state.vz = 0;
    this.state.speedMps = 0;
    this.state.forwardSpeed = 0;
    this.state.lateralSpeed = 0;
    this.state.gear = 1;
    this.state.rpm = 4200;
  }

  private computeRpm(gear: number, forwardSpeed: number, throttle: number): number {
    if (gear <= 0) {
      return Math.min(13500, 4200 + throttle * 7500);
    }
    const low = gear === 1 ? 0 : GEAR_TOP_SPEEDS[gear - 1] * 0.68;
    const high = GEAR_TOP_SPEEDS[gear];
    const frac = Math.max(0, Math.min(1.04, (Math.abs(forwardSpeed) - low) / (high - low)));
    let rpm = 4800 + frac * 8400 + throttle * 300;
    if (rpm >= 13350 && throttle > 0.2) {
      rpm = 13300 + Math.sin(this.revLimiterPhase) * 200;
    }
    return Math.min(13500, Math.max(4000, rpm));
  }

  public step(dt: number, input: ControlInput): void {
    const s = this.state;
    this.revLimiterPhase = (this.revLimiterPhase + dt * 65) % (Math.PI * 2);

    if (input.gearModeTogglePressed) {
      s.autoGear = !s.autoGear;
    }
    if (input.resetPressed) {
      this.resetToNearestTrackPoint();
      return;
    }

    const proj = this.track.projectPoint(s.x, s.z, s.splineIndex);
    s.splineIndex = proj.sampleIndex;
    s.surface = proj.surface;
    s.lateralOffset = proj.lateralOffset;
    s.inTrackLimits = proj.inTrackLimits;

    const surfaceMod = SURFACE_PHYSICS[proj.surface];

    // Pre-yaw basis (Three.js right-handed Y-up: forward = (sin(yaw), cos(yaw)), right = (-cos(yaw), sin(yaw)))
    const prevForwardX = Math.sin(s.yaw);
    const prevForwardZ = Math.cos(s.yaw);
    const prevForwardSpeed = s.vx * prevForwardX + s.vz * prevForwardZ;

    // 1. Gearbox handling (Manual with downshift protection / Auto)
    if (!s.autoGear) {
      if (input.shiftUpPressed && s.gear < 8) {
        s.gear = s.gear === 0 ? 1 : s.gear + 1;
      }
      if (input.shiftDownPressed && s.gear > -1) {
        if (s.gear === 1 && prevForwardSpeed < 3) {
          s.gear = -1;
        } else if (s.gear >= 2) {
          // F1 downshift protection: prevent catastrophic over-rev above 103% of lower gear's redline
          const maxSafeDownshiftSpeed = GEAR_TOP_SPEEDS[s.gear - 1] * 1.03;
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
        while (s.gear < 8 && prevForwardSpeed > GEAR_TOP_SPEEDS[s.gear] * 0.94) {
          s.gear++;
        }
        while (s.gear > 1 && prevForwardSpeed < GEAR_TOP_SPEEDS[s.gear - 1] * 0.7) {
          s.gear--;
        }
      }
    }

    // 2. Steering & Yaw update first so world momentum projects naturally into lateral slip
    const speedRatio = Math.min(1, Math.max(0, Math.abs(prevForwardSpeed) / 93));
    const steerDir = Math.abs(prevForwardSpeed) > 0.2 ? Math.sign(prevForwardSpeed) : 1;
    s.steerAngle = input.steer * 0.42;

    const speedTurnFactor = Math.min(1, Math.abs(prevForwardSpeed) / 9.5);
    const highSpeedStability = 1.0 - 0.34 * speedRatio;
    const maxYawRate = 2.05 * surfaceMod.grip * highSpeedStability * this.corneringMult;
    const yawDelta = -input.steer * steerDir * maxYawRate * speedTurnFactor * dt;
    s.yaw += yawDelta;

    const nForwardX = Math.sin(s.yaw);
    const nForwardZ = Math.cos(s.yaw);
    const nRightX = -Math.cos(s.yaw);
    const nRightZ = Math.sin(s.yaw);

    // Project existing world velocity onto updated car frame (real momentum-based lateral slip)
    let vForward = s.vx * nForwardX + s.vz * nForwardZ;
    let vLateral = s.vx * nRightX + s.vz * nRightZ;

    // 3. RPM & Gear-Ratio Longitudinal Physics (Torque Curve + Rev Limiter + Engine Braking)
    const preStepRpm = this.computeRpm(s.gear, vForward, input.throttle);
    const rpmNorm = Math.max(0, Math.min(1, (preStepRpm - 4500) / 8800));
    const powerBand = 0.65 + 0.35 * Math.sin(rpmNorm * Math.PI * 0.85);
    const baseMaxAccel = 16.0 * (1 - 0.32 * speedRatio) * this.accelMult;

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
        s.gear === 8 ? GEAR_TOP_SPEEDS[8] * this.topSpeedMult : GEAR_TOP_SPEEDS[s.gear];
      const tcsScale = 0.65 + 0.35 * surfaceMod.grip;

      if (vForward >= gearTop) {
        // Per-gear rev-limiter: cut throttle thrust & gently bleed excess speed
        accelCmd -= 6.0 * (vForward - gearTop);
      } else {
        accelCmd += input.throttle * baseMaxAccel * gearMult * powerBand * tcsScale;
      }

      // Engine braking when off throttle
      if (input.throttle < 0.05 && vForward > 1.0) {
        const engineBrake = (1.6 + 2.4 * rpmNorm) * (1 + (8 - s.gear) * 0.06);
        accelCmd -= engineBrake;
      }

      // Auto ABS braking
      if (input.brake > 0.01) {
        if (vForward > 0.5) {
          const brakeDecel = 36.0 * (0.55 + 0.45 * surfaceMod.grip) * this.brakingMult;
          accelCmd -= input.brake * brakeDecel;
        } else {
          vForward = Math.max(0, vForward);
        }
      }
    }

    // Aerodynamic drag + rolling resistance + track slope gravity
    const aeroDrag = 0.00062 * vForward * Math.abs(vForward) * surfaceMod.dragMult;
    const rollingDrag = (0.35 + 0.015 * Math.abs(vForward)) * surfaceMod.dragMult;
    const slopeGravity =
      -9.81 *
      proj.slope *
      Math.cos(s.yaw - Math.atan2(proj.sample.tangent.x, proj.sample.tangent.z));

    const netLongAccel =
      accelCmd - aeroDrag - Math.sign(vForward) * rollingDrag + slopeGravity;
    vForward += netLongAccel * dt;

    // Off-track surface speed cap & reverse clamp
    const maxForward = 91.5 * surfaceMod.maxSpeedMult * this.topSpeedMult; // ~329 km/h baseline on asphalt
    if (vForward > maxForward) {
      vForward += (maxForward - vForward) * Math.min(1, dt * 3.5);
    }
    if (vForward < -22) vForward = -22;
    if (Math.abs(vForward) < 0.08 && input.throttle < 0.05 && input.brake < 0.05) {
      vForward = 0;
    }

    // 4. Lateral tire grip dampening (surface grip + high-speed aero downforce bonus)
    const lateralStiffness = 24.0 * surfaceMod.grip * (0.9 + 0.25 * speedRatio) * this.corneringMult;
    vLateral *= Math.exp(-lateralStiffness * dt);

    // Reconstruct world velocity
    s.vx = nForwardX * vForward + nRightX * vLateral;
    s.vz = nForwardZ * vForward + nRightZ * vLateral;

    s.x += s.vx * dt;
    s.z += s.vz * dt;

    // 5. Post-step projection for elevation, pitch, and guardrail boundary
    const postProj = this.track.projectPoint(s.x, s.z, s.splineIndex);
    s.splineIndex = postProj.sampleIndex;
    s.y = postProj.groundY;
    const alignDot =
      nForwardX * postProj.sample.tangent.x + nForwardZ * postProj.sample.tangent.z;
    s.pitch = Math.atan(postProj.slope * alignDot);

    const barrierLimit = 29.5;
    if (Math.abs(postProj.lateralOffset) > barrierLimit) {
      const sign = Math.sign(postProj.lateralOffset);
      const excess = Math.abs(postProj.lateralOffset) - barrierLimit;
      s.x -= postProj.sample.right.x * sign * excess;
      s.z -= postProj.sample.right.z * sign * excess;

      // Remove outward velocity into barrier while preserving smooth tangential slide
      const normX = postProj.sample.right.x * sign;
      const normZ = postProj.sample.right.z * sign;
      const vOut = s.vx * normX + s.vz * normZ;
      if (vOut > 0) {
        s.vx -= normX * vOut;
        s.vz -= normZ * vOut;
      }
      s.vx *= 0.95;
      s.vz *= 0.95;
    }

    s.forwardSpeed = vForward;
    s.lateralSpeed = vLateral;
    s.speedMps = Math.hypot(s.vx, s.vz);
    s.throttle = input.throttle;
    s.brake = input.brake;
    s.wheelSpinAngle = (s.wheelSpinAngle + (vForward / 0.33) * dt) % (Math.PI * 2);
    s.rpm = this.computeRpm(s.gear, vForward, input.throttle);

    // Real slip-angle audio signal
    const slipAngleRad = Math.atan2(Math.abs(vLateral), Math.max(8, Math.abs(vForward)));
    s.slipRatio =
      s.speedMps > 8 ? Math.min(1, Math.max(0, (slipAngleRad - 0.035) / 0.12)) : 0;
    s.kerbIntensity =
      s.surface === 'kerb' && s.speedMps > 6 ? Math.min(1, s.speedMps / 45) : 0;

    this.updateLapTiming(dt, postProj.t);
  }

  private updateLapTiming(dt: number, newT: number): void {
    const s = this.state;
    const prevT = s.trackProgressT;
    s.currentLapTime += dt;

    if (newT > 0.25 && newT < 0.85) {
      this.lapArmed = true;
    }

    const sector2Start = this.track.definition.sectors[1];
    const sector3Start = this.track.definition.sectors[2];
    const curSector = newT < sector2Start ? 0 : newT < sector3Start ? 1 : 2;

    if (curSector !== s.lastSectorIdx && curSector > s.lastSectorIdx) {
      s.sectorTimes[s.lastSectorIdx] = s.currentLapTime - s.currentSectorStart;
      s.currentSectorStart = s.currentLapTime;
      s.lastSectorIdx = curSector;
    }

    // Crossing start/finish forward (from >0.85 to <0.15)
    if (this.lapArmed && prevT > 0.85 && newT < 0.15) {
      s.sectorTimes[2] = s.currentLapTime - s.currentSectorStart;
      s.lastLapTime = s.currentLapTime;
      if (s.bestLapTime === null || s.currentLapTime < s.bestLapTime) {
        s.bestLapTime = s.currentLapTime;
      }
      s.lap += 1;
      s.currentLapTime = 0;
      s.currentSectorStart = 0;
      s.lastSectorIdx = 0;
      s.sectorTimes = [null, null, null];
      this.lapArmed = false;
    }

    s.trackProgressT = newT;
  }
}
