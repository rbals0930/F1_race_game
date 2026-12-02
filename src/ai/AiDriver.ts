import type { ControlInput } from '../input/InputManager';
import type { CarState } from '../physics/CarPhysics';
import { TrackSpline } from '../track/TrackSpline';
import type { TeamDef, TeamDriverDef } from '../track/types';

export type AiDifficulty = 'easy' | 'normal' | 'hard';

export const AI_DIFFICULTY_PACE: Record<AiDifficulty, number> = {
  easy: 0.87,
  normal: 0.95,
  hard: 1.02,
};

export interface AiNeighborInfo {
  x: number;
  z: number;
  splineIndex: number;
  lateralOffset: number;
  speedMps: number;
  cumulativeDistance: number;
}

const teamProfileCache = new WeakMap<TrackSpline, Map<string, Float64Array>>();

function getTeamSpeedProfile(track: TrackSpline, team: TeamDef): Float64Array {
  let byTeam = teamProfileCache.get(track);
  if (!byTeam) {
    byTeam = new Map<string, Float64Array>();
    teamProfileCache.set(track, byTeam);
  }
  const existing = byTeam.get(team.id);
  if (existing) return existing;

  const n = track.samples.length;
  const ds = track.totalLength / n;
  const cornMult = 1 + (team.carStats.cornering - 90) * 0.016;
  const brkMult = 1 + (team.carStats.braking - 90) * 0.017;
  const topMult = 1 + (team.carStats.topSpeed - 90) * 0.011;

  const vProfile = new Float64Array(n);
  const maxLat = 21.5 * cornMult;
  const maxStraight = 91.5 * topMult;

  for (let i = 0; i < n; i++) {
    let maxCurv = 0;
    for (let k = -3; k <= 3; k++) {
      const c = Math.abs(track.samples[(i + k + n) % n].curvature);
      if (c > maxCurv) maxCurv = c;
    }
    vProfile[i] = Math.min(maxStraight, Math.sqrt(maxLat / Math.max(maxCurv, 1e-4)));
  }

  const aBrake = 25.5 * brkMult;
  for (let pass = 0; pass < 2; pass++) {
    for (let i = n - 1; i >= 0; i--) {
      const vNext = vProfile[(i + 1) % n];
      const vAllowed = Math.sqrt(vNext * vNext + 2 * aBrake * ds);
      if (vAllowed < vProfile[i]) {
        vProfile[i] = vAllowed;
      }
    }
  }

  byTeam.set(team.id, vProfile);
  return vProfile;
}

export class AiDriver {
  private readonly track: TrackSpline;
  private readonly speedProfile: Float64Array;
  private readonly preferredLane: number;
  private currentLane: number;
  private readonly driverPaceMod: number;
  private readonly aggression: number;

  constructor(
    track: TrackSpline,
    team: TeamDef,
    driver: TeamDriverDef,
    preferredLane = 0
  ) {
    this.track = track;
    this.speedProfile = getTeamSpeedProfile(track, team);
    this.preferredLane = preferredLane;
    this.currentLane = preferredLane;
    this.driverPaceMod = 1 + driver.skillDelta * 0.006;
    this.aggression = driver.aggression;
  }

  public computeInput(
    dt: number,
    self: CarState,
    neighbors: AiNeighborInfo[],
    difficulty: AiDifficulty,
    yellowFlagInSector: boolean
  ): ControlInput {
    const n = this.track.samples.length;
    const totalLen = this.track.totalLength;
    const baseSample = this.track.samples[self.splineIndex];

    // 1. Traffic & Overtaking scan
    let desiredLane = this.preferredLane * 0.35;
    let trafficSpeedCap = Infinity;
    let closestAheadGap = Infinity;

    for (let i = 0; i < neighbors.length; i++) {
      const other = neighbors[i];
      if (other.x === self.x && other.z === self.z) continue;

      // Wrap-safe distance ahead along track
      let dsAhead = (other.splineIndex - self.splineIndex) * (totalLen / n);
      if (dsAhead < -totalLen * 0.5) dsAhead += totalLen;
      if (dsAhead > totalLen * 0.5) dsAhead -= totalLen;

      const dLat = other.lateralOffset - this.currentLane;

      // 차체 외곽(폭 2.32m, 길이 5.36m)을 고려한 측면 회피 거리
      if (Math.abs(dsAhead) < 6.0 && Math.abs(dLat) < 2.8) {
        desiredLane = other.lateralOffset >= 0 ? -3.0 : 3.0;
      }

      if (dsAhead > 1.5 && dsAhead < 40) {
        if (Math.abs(dLat) < 2.8) {
          if (dsAhead < closestAheadGap) {
            closestAheadGap = dsAhead;
            if (dsAhead < 8.5) {
              trafficSpeedCap = Math.min(trafficSpeedCap, Math.max(8, other.speedMps * 0.72));
            } else if (dsAhead < 18) {
              trafficSpeedCap = Math.min(trafficSpeedCap, Math.max(12, other.speedMps * 0.93));
            }
          }

          // Attempt clean overtake on straights / gentle bends when not under yellow flag
          if (
            !yellowFlagInSector &&
            dsAhead > 7 &&
            dsAhead < 36 &&
            Math.abs(baseSample.curvature) < 0.0075
          ) {
            desiredLane = other.lateralOffset >= 0 ? -3.5 : 3.5;
          }
        }
      }
    }

    // Pull back toward racing centerline in heavy chicanes or if drifting near track limits
    if (Math.abs(self.lateralOffset) > 4.6) {
      desiredLane = 0;
    } else if (Math.abs(baseSample.curvature) >= 0.009) {
      desiredLane *= 0.25;
    }

    desiredLane = Math.max(-4.1, Math.min(4.1, desiredLane));
    const laneRate = 2.6 + this.aggression * 1.4;
    this.currentLane += (desiredLane - this.currentLane) * Math.min(1, dt * laneRate);

    // 2. Steering toward lookahead point on spline (18m..45m ahead to avoid corner cutting)
    const lookSamples = Math.round(6 + Math.min(9, self.speedMps * 0.1));
    const targetSample = this.track.samples[(self.splineIndex + lookSamples) % n];
    const tgtX = targetSample.position.x + targetSample.right.x * this.currentLane;
    const tgtZ = targetSample.position.z + targetSample.right.z * this.currentLane;

    const desiredYaw = Math.atan2(tgtX - self.x, tgtZ - self.z);
    let yawErr = desiredYaw - self.yaw;
    while (yawErr > Math.PI) yawErr -= Math.PI * 2;
    while (yawErr < -Math.PI) yawErr += Math.PI * 2;

    const steer = Math.max(-1, Math.min(1, -yawErr * 2.75));

    // 3. Target speed & Throttle/Brake control
    const diffPace = AI_DIFFICULTY_PACE[difficulty] * this.driverPaceMod;
    const yellowMult = yellowFlagInSector ? 0.85 : 1.0;
    const speedLookIdx = (self.splineIndex + 6) % n;
    let vTarget = this.speedProfile[speedLookIdx] * diffPace * yellowMult;

    if (trafficSpeedCap < vTarget) {
      vTarget = trafficSpeedCap;
    }

    const speedDiff = vTarget - self.forwardSpeed;
    let throttle = 0;
    let brake = 0;
    if (speedDiff > -0.4) {
      throttle = Math.min(1, 0.55 + speedDiff * 0.18);
    } else if (speedDiff < -1.4) {
      brake = Math.min(1, (-speedDiff - 1.4) / 8.5);
    }

    return {
      steer,
      throttle,
      brake,
      shiftUpPressed: false,
      shiftDownPressed: false,
      cameraTogglePressed: false,
      lineTogglePressed: false,
      gearModeTogglePressed: false,
      resetPressed: false,
      activeDevice: 'keyboard',
      anyInputTriggered: false,
    };
  }
}
