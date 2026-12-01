import type { ControlInput } from '../input/InputManager';
import { TrackSpline } from '../track/TrackSpline';
import type { SurfaceType } from '../track/types';

export interface CarState {
  x: number;
  y: number;
  z: number;
  yaw: number; // radians, 0 = +Z, positive turns right/clockwise? Let's define forward = (sin(yaw), 0, cos(yaw))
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

// 8-speed F1-style gear speed tops (m/s)
const GEAR_TOP_SPEEDS = [0, 26, 36, 47, 58, 69, 79, 87, 94];

export class CarPhysics {
  private readonly track: TrackSpline;
  public state: CarState;
  private lapArmed = false;

  constructor(track: TrackSpline) {
    this.track = track;
    this.state = this.createInitialState();
    this.resetToGrid();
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

  public step(dt: number, input: ControlInput): void {
    const s = this.state;

    if (input.gearModeTogglePressed) {
      s.autoGear = !s.autoGear;
    }
    if (input.resetPressed) {
      this.resetToNearestTrackPoint();
      return;
    }

    // Manual shifting if enabled
    if (!s.autoGear) {
      if (input.shiftUpPressed && s.gear < 8) {
        s.gear = s.gear === 0 ? 1 : s.gear + 1;
      }
      if (input.shiftDownPressed && s.gear > -1) {
        s.gear = s.gear === 1 && s.forwardSpeed < 3 ? -1 : Math.max(1, s.gear - 1);
      }
    }

    const proj = this.track.projectPoint(s.x, s.z, s.splineIndex);
    s.splineIndex = proj.sampleIndex;
    s.surface = proj.surface;
    s.lateralOffset = proj.lateralOffset;
    s.inTrackLimits = proj.inTrackLimits;

    const surfaceMod = SURFACE_PHYSICS[proj.surface];
    const forwardX = Math.sin(s.yaw);
    const forwardZ = Math.cos(s.yaw);
    const rightX = Math.cos(s.yaw);
    const rightZ = -Math.sin(s.yaw);

    let vForward = s.vx * forwardX + s.vz * forwardZ;
    let vLateral = s.vx * rightX + s.vz * rightZ;

    // Auto gearbox + reverse handling
    if (s.autoGear) {
      if (input.brake > 0.25 && vForward <= 1.0 && input.throttle < 0.1) {
        s.gear = -1;
      } else if (s.gear === -1 && input.throttle > 0.15) {
        s.gear = 1;
      } else if (s.gear >= 1) {
        while (s.gear < 8 && vForward > GEAR_TOP_SPEEDS[s.gear] * 0.92) {
          s.gear++;
        }
        while (s.gear > 1 && vForward < GEAR_TOP_SPEEDS[s.gear - 1] * 0.72) {
          s.gear--;
        }
      }
    }

    // Longitudinal acceleration / braking (Simcade with Auto ABS & TCS)
    const speedRatio = Math.min(1, Math.max(0, Math.abs(vForward) / 92));
    const baseMaxAccel = 22.5 * (1 - 0.52 * speedRatio); // F1 brutal low-speed launch, tapering at 320 km/h
    const gearFactor = s.gear > 0 ? 1.0 : 0.65;

    let accelCmd = 0;
    if (s.gear === -1) {
      if (input.brake > 0.05) {
        accelCmd = -12 * input.brake; // reverse thrust
      } else if (input.throttle > 0.05) {
        accelCmd = 18 * input.throttle;
      }
    } else {
      // Auto TCS limits excess wheelspin off-track
      const tcsScale = 0.65 + 0.35 * surfaceMod.grip;
      accelCmd += input.throttle * baseMaxAccel * gearFactor * tcsScale;

      if (input.brake > 0.01) {
        if (vForward > 0.5) {
          // Auto ABS braking scaled by surface grip
          const brakeDecel = 36.0 * (0.55 + 0.45 * surfaceMod.grip);
          accelCmd -= input.brake * brakeDecel;
        } else if (!s.autoGear && s.gear === -1) {
          accelCmd -= input.brake * 12;
        } else {
          vForward = Math.max(0, vForward);
        }
      }
    }

    // Aerodynamic drag + rolling resistance
    const aeroDrag = 0.0029 * vForward * Math.abs(vForward) * surfaceMod.dragMult;
    const rollingDrag = (0.35 + 0.025 * Math.abs(vForward)) * surfaceMod.dragMult;
    const slopeGravity = -9.81 * proj.slope * Math.cos(s.yaw - Math.atan2(proj.sample.tangent.x, proj.sample.tangent.z));

    const netLongAccel =
      accelCmd - aeroDrag - Math.sign(vForward) * rollingDrag + slopeGravity;
    vForward += netLongAccel * dt;

    // Clamp top speed on off-track surfaces and reverse
    const maxForward = 91.5 * surfaceMod.maxSpeedMult; // ~329 km/h on asphalt
    if (vForward > maxForward) {
      vForward += (maxForward - vForward) * Math.min(1, dt * 3.5);
    }
    if (vForward < -22) vForward = -22;
    if (Math.abs(vForward) < 0.08 && input.throttle < 0.05 && input.brake < 0.05) {
      vForward = 0;
    }

    // Steering & Simcade yaw dynamics
    // Note: in right-handed (X, Y, Z) where yaw=0 faces +Z, right vector is (-cos(yaw), sin(yaw)) or check cross:
    // Forward = (sin(yaw), cos(yaw)). Turning right (+steer) means yaw decreases!
    // Let's verify: yaw=0 -> forward=(0, 1). Turn right (+X) -> sin(yaw)>0 -> yaw increases!
    // Wait: if forward=(sin(yaw), cos(yaw)), at yaw=+0.1, sin(0.1)>0 (+X), cos(0.1)>0 (+Z).
    // From +Z looking forward in Three.js (+Y up), +X is LEFT!
    // Let's check carefully: in Three.js, camera looking toward +Z with +Y up has +X to the LEFT!
    // Verify: forward=(0,0,1), up=(0,1,0). right = forward x up = (0,0,1) x (0,1,0) = (-1, 0, 0).
    // Yes! (-1, 0, 0) is right when facing +Z!
    // So decreasing yaw (negative yaw change) turns RIGHT, increasing yaw turns LEFT.
    const steerDir = Math.abs(vForward) > 0.2 ? Math.sign(vForward) : 1;
    s.steerAngle = input.steer * 0.42;

    const speedTurnFactor = Math.min(1, Math.abs(vForward) / 9.5);
    const highSpeedStability = 1.0 - 0.32 * speedRatio;
    const maxYawRate = 2.05 * surfaceMod.grip * highSpeedStability;
    const yawDelta = -input.steer * steerDir * maxYawRate * speedTurnFactor * dt;
    s.yaw += yawDelta;

    // Lateral tire grip (absorbs lateral velocity smoothly, leaves slight simcade slip)
    const lateralStiffness = 10.5 * surfaceMod.grip;
    const corneringSlipAdd = -input.steer * Math.abs(vForward) * 0.055 * (1.2 - surfaceMod.grip);
    vLateral = (vLateral + corneringSlipAdd) * Math.exp(-lateralStiffness * dt);

    // Reconstruct world velocity using updated yaw
    const nForwardX = Math.sin(s.yaw);
    const nForwardZ = Math.cos(s.yaw);
    // Right vector in Three.js (+Y up): forward x up = (-cos(yaw), sin(yaw))
    const nRightX = -Math.cos(s.yaw);
    const nRightZ = Math.sin(s.yaw);

    s.vx = nForwardX * vForward + nRightX * vLateral;
    s.vz = nForwardZ * vForward + nRightZ * vLateral;

    s.x += s.vx * dt;
    s.z += s.vz * dt;

    // Re-project for elevation, pitch, and guardrail bounds
    const postProj = this.track.projectPoint(s.x, s.z, s.splineIndex);
    s.splineIndex = postProj.sampleIndex;
    s.y = postProj.groundY;
    const alignDot =
      nForwardX * postProj.sample.tangent.x + nForwardZ * postProj.sample.tangent.z;
    s.pitch = Math.atan(postProj.slope * alignDot);

    // Soft guardrail boundary at +/- 18.5m
    const barrierLimit = 18.5;
    if (Math.abs(postProj.lateralOffset) > barrierLimit) {
      const sign = Math.sign(postProj.lateralOffset);
      const excess = Math.abs(postProj.lateralOffset) - barrierLimit;
      s.x -= postProj.sample.right.x * sign * excess;
      s.z -= postProj.sample.right.z * sign * excess;
      // Dampen velocity along wall normal & slight scrape speed loss
      s.vx *= 0.82;
      s.vz *= 0.82;
    }

    s.forwardSpeed = vForward;
    s.lateralSpeed = vLateral;
    s.speedMps = Math.hypot(s.vx, s.vz);
    s.throttle = input.throttle;
    s.brake = input.brake;
    s.wheelSpinAngle = (s.wheelSpinAngle + (vForward / 0.33) * dt) % (Math.PI * 2);

    // Compute RPM based on current gear & speed
    if (s.gear <= 0) {
      s.rpm = 4200 + input.throttle * 7500;
    } else {
      const low = s.gear === 1 ? 0 : GEAR_TOP_SPEEDS[s.gear - 1] * 0.68;
      const high = GEAR_TOP_SPEEDS[s.gear];
      const frac = Math.max(0, Math.min(1, (Math.abs(vForward) - low) / (high - low)));
      s.rpm = 4800 + frac * 8400 + input.throttle * 300;
    }
    s.rpm = Math.min(13500, Math.max(4000, s.rpm));

    // Audio telemetry signals
    s.slipRatio = Math.min(
      1,
      Math.max(0, (Math.abs(vLateral) - 2.2) / 10.0) * (s.speedMps > 8 ? 1 : 0)
    );
    s.kerbIntensity = s.surface === 'kerb' && s.speedMps > 6 ? Math.min(1, s.speedMps / 45) : 0;

    // Lap & sector timing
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
