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
  trackProgressT?: number;
  isHazard?: boolean;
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
  const cornMult = 1 + (team.carStats.cornering - 90) * 0.025;
  const brkMult = 1 + (team.carStats.braking - 90) * 0.028;
  const topMult = 1 + (team.carStats.topSpeed - 90) * 0.015;

  const vProfile = new Float64Array(n);
  const maxStraight = 91.5 * topMult;

  for (let i = 0; i < n; i++) {
    let maxCurv = 0;
    for (let k = -3; k <= 3; k++) {
      const c = Math.abs(track.samples[(i + k + n) % n].curvature);
      if (c > maxCurv) maxCurv = c;
    }
    // TrackSpline.curvature의 2*ds 기준 오차(0.5배 스케일)를 보정하고 상향된 고다운포스 횡그립 한계에 맞춰 목표 속도 산출
    const trueCurv = Math.max(maxCurv * 2.0, 1e-4);
    let vEst = Math.min(maxStraight, Math.sqrt((34.5 * cornMult) / trueCurv));
    for (let it = 0; it < 2; it++) {
      const sr = Math.min(1, vEst / 93);
      const aiLat = (33.5 + 23.8 * Math.pow(sr, 1.25)) * cornMult;
      vEst = Math.min(maxStraight, Math.sqrt(aiLat / trueCurv));
    }
    vProfile[i] = vEst;
  }

  const aBrake = 29.5 * brkMult;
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

  // 장애물 회피 유지 및 초근접 교착 탈출용 상태
  private committedAvoidLane: number | null = null;
  private avoidHoldTimer = 0;
  private stuckTimer = 0;
  private reverseTimer = 0;
  private reverseSteerDir = -0.75;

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
    yellowFlagInSector: boolean,
    hazardAheadSlowdown = false
  ): ControlInput {
    const n = this.track.samples.length;
    const totalLen = this.track.totalLength;
    const baseSample = this.track.samples[self.splineIndex];

    // 아스팔트 안전 주행 폭 및 비상 회피용 갓길 폭 계산
    const safeLeft = -(baseSample.widthLeft - 1.25);
    const safeRight = baseSample.widthRight - 1.25;
    const emergLeft = -(baseSample.widthLeft + 0.35);
    const emergRight = baseSample.widthRight + 0.35;
    const baseLane = Math.max(safeLeft, Math.min(safeRight, this.preferredLane * 0.35));

    // 1. 전방/측면 주변 차량 스캔 (장애물 회피 vs 경쟁 추월 구분 + 정지 장애물 여부 판별)
    let hasBlockerAhead = false;
    let hasSideBySide = false;
    let hasStoppedHazardBlocking = false;
    let minBlockerDist = Infinity;
    let minFrontalGap = Infinity;
    let minRearGap = Infinity;
    let trafficSpeedCap = Infinity;

    const relevantNeighbors: Array<{
      dsAhead: number;
      lat: number;
      speed: number;
      isHazard: boolean;
      isObstacle: boolean;
    }> = [];

    for (let i = 0; i < neighbors.length; i++) {
      const other = neighbors[i];
      if (other.x === self.x && other.z === self.z) continue;

      let dsAhead: number;
      if (other.trackProgressT !== undefined) {
        let dtProgress = other.trackProgressT - self.trackProgressT;
        if (dtProgress < -0.5) dtProgress += 1.0;
        if (dtProgress > 0.5) dtProgress -= 1.0;
        dsAhead = dtProgress * totalLen;
      } else {
        dsAhead = (other.splineIndex - self.splineIndex) * (totalLen / n);
        if (dsAhead < -totalLen * 0.5) dsAhead += totalLen;
        if (dsAhead > totalLen * 0.5) dsAhead -= totalLen;
      }

      if (dsAhead < -7.5 || dsAhead > 68) continue;

      const isHazard = Boolean(other.isHazard);
      const speedGap = self.speedMps - other.speedMps;
      // 정지/극저속 위험 차량 또는 현저히 느린 전방 장애물 판별
      const isObstacle = isHazard || other.speedMps < 14 || speedGap >= 8;

      if (dsAhead < -0.5 && dsAhead > -4.5 && Math.abs(other.lateralOffset - self.lateralOffset) < 2.5) {
        minRearGap = Math.min(minRearGap, -dsAhead);
      }

      if (Math.abs(dsAhead) < 6.5 && Math.abs(other.lateralOffset - self.lateralOffset) < 2.95) {
        hasSideBySide = true;
      }

      if (dsAhead > 1.2 && dsAhead < 65) {
        const samePathNow = Math.abs(other.lateralOffset - self.lateralOffset) < 2.75;
        if (samePathNow && dsAhead < 45 && (isHazard || other.speedMps < 10)) {
          hasStoppedHazardBlocking = true;
        }
        // 옐로우 플래그 중에도 정지·저속 장애물 회피는 항상 허용하고, 정상 경쟁 추월만 자제
        const allowLaneAvoid =
          isObstacle ||
          (!yellowFlagInSector && dsAhead < 38 && Math.abs(baseSample.curvature) < 0.008);

        if (samePathNow && allowLaneAvoid && (isObstacle || dsAhead < 38)) {
          hasBlockerAhead = true;
          if (dsAhead < minBlockerDist) {
            minBlockerDist = dsAhead;
          }
        }
        if (samePathNow && dsAhead < minFrontalGap) {
          minFrontalGap = dsAhead;
        }
      }

      relevantNeighbors.push({
        dsAhead,
        lat: other.lateralOffset,
        speed: other.speedMps,
        isHazard,
        isObstacle,
      });
    }

    // 2. 후보 레인 점수화(Gap-Scoring) - 일반 추월·경쟁은 화이트라인 내부만 사용하고, 비상 갓길은 정지 장애물 회피 시에만 허용
    const candidates: Array<{ lat: number; penalty: number }> = [];
    if (hasStoppedHazardBlocking) {
      candidates.push({ lat: emergLeft, penalty: 90.0 });
    }
    const steps = 14;
    for (let sIdx = 0; sIdx <= steps; sIdx++) {
      const lat = safeLeft + ((safeRight - safeLeft) * sIdx) / steps;
      candidates.push({ lat, penalty: 0 });
    }
    if (hasStoppedHazardBlocking) {
      candidates.push({ lat: emergRight, penalty: 90.0 });
    }

    let bestLane = baseLane;
    let bestCost = Infinity;
    const useAvoidHold = this.avoidHoldTimer > 0 && this.committedAvoidLane !== null;

    for (let c = 0; c < candidates.length; c++) {
      const cand = candidates[c];
      let cost = cand.penalty;

      for (let j = 0; j < relevantNeighbors.length; j++) {
        const nb = relevantNeighbors[j];
        const distLat = Math.abs(cand.lat - nb.lat);

        if (Math.abs(nb.dsAhead) < 6.5) {
          // 측면 병주 충돌 방지 (차량 폭 2.32m + 여유)
          if (distLat < 2.85) {
            cost += (2.85 - distLat) * 42;
          } else if (distLat < 3.45) {
            cost += (3.45 - distLat) * 3.5;
          }
        } else if (nb.dsAhead >= 1.2 && nb.dsAhead < 65) {
          // 전방 장애물 또는 추종 대상 차량 회피 비용
          const considerForward =
            nb.isObstacle || nb.dsAhead < 22 || (!yellowFlagInSector && nb.dsAhead < 38);
          if (!considerForward) continue;

          const distFactor = Math.max(0.2, 1 - nb.dsAhead / 65);
          const urgWeight = (nb.isHazard || nb.speed < 10 ? 2.4 : 1.0) * (0.6 + distFactor * 1.6);

          if (distLat < 2.85) {
            cost += (2.85 - distLat) * 28 * urgWeight;
          } else if (distLat < 3.45) {
            cost += (3.45 - distLat) * 2.5 * urgWeight;
          }
        }
      }

      // 급격한 횡이동 억제, 선호 레인 복귀, 직전 회피 방향 유지(진동 방지)
      cost += Math.abs(cand.lat - self.lateralOffset) * 0.25;
      cost += Math.abs(cand.lat - baseLane) * 0.14;
      if (useAvoidHold && this.committedAvoidLane !== null) {
        cost += Math.abs(cand.lat - this.committedAvoidLane) * 0.45;
      }

      if (cost < bestCost) {
        bestCost = cost;
        bestLane = cand.lat;
      }
    }

    // 회피 활성 여부에 따른 목표 레인 및 레인 전환 속도 결정
    let desiredLane = baseLane;
    let laneRate = 2.8 + this.aggression * 1.2;

    if (hasBlockerAhead || hasSideBySide) {
      desiredLane = bestLane;
      this.committedAvoidLane = bestLane;
      this.avoidHoldTimer = Math.max(this.avoidHoldTimer, 0.75);
      laneRate = 6.5 + this.aggression * 1.5;
    } else {
      this.avoidHoldTimer = Math.max(0, this.avoidHoldTimer - dt);
      if (this.avoidHoldTimer > 0 && this.committedAvoidLane !== null) {
        desiredLane = this.committedAvoidLane;
        laneRate = 4.2 + this.aggression * 1.2;
      } else {
        this.committedAvoidLane = null;
        // 회피 중이 아닐 때만 급커브 구간에서 서서히 중앙 레이싱 라인으로 복귀
        if (Math.abs(self.lateralOffset) > 5.0) {
          desiredLane = baseLane * 0.4;
        } else if (Math.abs(baseSample.curvature) >= 0.009) {
          desiredLane = baseLane * 0.35;
        }
      }
    }

    // 트랙 경계 근접/이탈 상태에서는 즉시 화이트라인 안쪽으로 복귀하도록 우선 유도
    const nearOrOutsideLimit =
      !self.inTrackLimits ||
      self.lateralOffset < -(baseSample.widthLeft - 1.05) ||
      self.lateralOffset > baseSample.widthRight - 1.05;
    if (nearOrOutsideLimit && !hasStoppedHazardBlocking) {
      desiredLane = Math.max(safeLeft * 0.72, Math.min(safeRight * 0.72, desiredLane));
      laneRate = Math.max(laneRate, 7.5);
    }

    const minAllowedLane = hasStoppedHazardBlocking ? emergLeft : safeLeft;
    const maxAllowedLane = hasStoppedHazardBlocking ? emergRight : safeRight;
    desiredLane = Math.max(minAllowedLane, Math.min(maxAllowedLane, desiredLane));
    this.currentLane += (desiredLane - this.currentLane) * Math.min(1, dt * laneRate);

    // 3. 초근접 정지 교착 감지 및 짧은 후진 우회 탈출
    if (this.reverseTimer > 0) {
      this.reverseTimer = Math.max(0, this.reverseTimer - dt);
      // 후방 차량과 지나치게 가까워지면 조기 종료 후 전진 재출발
      if (minRearGap < 3.4) {
        this.reverseTimer = 0;
      } else {
        return {
          steer: this.reverseSteerDir,
          throttle: 0,
          brake: 0.85,
          shiftUpPressed: false,
          shiftDownPressed: false,
          cameraTogglePressed: false,
          lineTogglePressed: false,
          gearModeTogglePressed: false,
          resetPressed: false,
          pausePressed: false,
          activeDevice: 'keyboard',
          anyInputTriggered: false,
        };
      }
    }

    const deadlockedFront = minFrontalGap < 7.2 && self.speedMps < 2.2;
    if (deadlockedFront) {
      this.stuckTimer += dt;
      if (this.stuckTimer >= 0.45) {
        this.stuckTimer = 0;
        this.reverseTimer = 0.65;
        this.committedAvoidLane = bestLane;
        this.avoidHoldTimer = 1.6;
        // 후진 시 steer 부호 반전에 맞춰 열린 레인 방향으로 앞머리가 향하도록 조향각 설정
        this.reverseSteerDir = bestLane >= self.lateralOffset ? -0.75 : 0.75;
        return {
          steer: this.reverseSteerDir,
          throttle: 0,
          brake: 0.85,
          shiftUpPressed: false,
          shiftDownPressed: false,
          cameraTogglePressed: false,
          lineTogglePressed: false,
          gearModeTogglePressed: false,
          resetPressed: false,
          pausePressed: false,
          activeDevice: 'keyboard',
          anyInputTriggered: false,
        };
      }
    } else {
      this.stuckTimer = Math.max(0, this.stuckTimer - dt * 2.5);
    }

    // 4. 전방 48m 범위 물리 제동거리 기반 추돌 방지 및 옐로우 구간 추월 자제
    let emergencyCloseSlow = false;
    for (let j = 0; j < relevantNeighbors.length; j++) {
      const nb = relevantNeighbors[j];
      if (nb.dsAhead <= 1.2 || nb.dsAhead >= 48) continue;

      // 옐로우 플래그 섹터에서는 정상 주행 중인 전방 차량 추월을 막기 위해 속도 동조
      if (
        yellowFlagInSector &&
        !nb.isHazard &&
        nb.speed > 12 &&
        nb.dsAhead < 16 &&
        Math.abs(nb.lat - self.lateralOffset) < 3.6
      ) {
        trafficSpeedCap = Math.min(trafficSpeedCap, nb.speed * 0.98);
      }

      const stillBlockingPath =
        Math.abs(nb.lat - self.lateralOffset) < 2.65 &&
        (nb.dsAhead < 14.0 || Math.abs(nb.lat - desiredLane) < 2.55);
      if (!stillBlockingPath) continue;

      const safeGap = Math.max(0.5, nb.dsAhead - 6.8);
      const vMatchMax = Math.sqrt(Math.max(0, nb.speed * nb.speed + 2 * 24.0 * safeGap));
      if (self.speedMps > vMatchMax - 1.0) {
        trafficSpeedCap = Math.min(trafficSpeedCap, vMatchMax);
        if (self.speedMps > vMatchMax + 1.8 || nb.dsAhead < 8.5) {
          emergencyCloseSlow = true;
        }
      }

      if (nb.dsAhead < 7.5) {
        trafficSpeedCap = Math.min(trafficSpeedCap, Math.max(4, nb.speed * 0.85));
        if (nb.speed < 12) emergencyCloseSlow = true;
      } else if (nb.dsAhead < 17) {
        trafficSpeedCap = Math.min(trafficSpeedCap, Math.max(10, nb.speed * 0.94));
      }
    }

    // 5. 동적 룩어헤드 (저속·근접 회피 시 시선을 좁혀 코앞 장애물을 즉각 회피)
    let lookDistM = 12 + Math.min(34, self.speedMps * 0.42);
    if (hasBlockerAhead && minBlockerDist < 22) {
      lookDistM = Math.max(7.5, Math.min(lookDistM, minBlockerDist * 0.72 + 4.5));
    } else if (self.speedMps < 14) {
      lookDistM = Math.max(8.5, Math.min(lookDistM, 12.0));
    }

    const lookT = ((self.trackProgressT + lookDistM / totalLen) % 1 + 1) % 1;
    const exactIdx = lookT * n;
    const idx0 = Math.floor(exactIdx) % n;
    const idx1 = (idx0 + 1) % n;
    const frac = exactIdx - Math.floor(exactIdx);
    const s0 = this.track.samples[idx0];
    const s1 = this.track.samples[idx1];

    const px = s0.position.x + (s1.position.x - s0.position.x) * frac;
    const pz = s0.position.z + (s1.position.z - s0.position.z) * frac;
    const rx = s0.right.x + (s1.right.x - s0.right.x) * frac;
    const rz = s0.right.z + (s1.right.z - s0.right.z) * frac;

    const lookSafeLeft = -(s0.widthLeft - 1.35);
    const lookSafeRight = s0.widthRight - 1.35;
    const clampedLookLane = hasStoppedHazardBlocking
      ? this.currentLane
      : Math.max(lookSafeLeft, Math.min(lookSafeRight, this.currentLane));
    const tgtX = px + rx * clampedLookLane;
    const tgtZ = pz + rz * clampedLookLane;

    const desiredYaw = Math.atan2(tgtX - self.x, tgtZ - self.z);
    let yawErr = desiredYaw - self.yaw;
    while (yawErr > Math.PI) yawErr -= Math.PI * 2;
    while (yawErr < -Math.PI) yawErr += Math.PI * 2;

    // 물리 엔진의 속도별 조향 한계가 제거되었으므로, AI는 고속에서 최적 슬립각을 유지하도록 자체 조향 게인을 조절한다.
    const aiSpeedScale = Math.min(
      1.0,
      (3.2 * 64) / Math.max(25, self.speedMps * self.speedMps) + 0.36
    );
    const steerGain = (hasBlockerAhead && minBlockerDist < 16 ? 3.5 : 3.0) * aiSpeedScale;
    const yawDamp = 0.08 * aiSpeedScale;
    const steer = Math.max(-1, Math.min(1, -yawErr * steerGain + self.yawRate * yawDamp));

    // 6. 난이도별 목표 속도 및 부드러운 가감속 제어 (트랙 리밋 복귀 감속 포함)
    const diffPace = AI_DIFFICULTY_PACE[difficulty] * this.driverPaceMod;
    const yellowMult = hazardAheadSlowdown ? 0.88 : 1.0;
    // 현재 위치와 전방 브레이킹 구간 중 가장 낮은 목표 속도를 사용해 코너 에이펙스 전 조기 가속(언더스티어 이탈)을 방지한다
    const vCur = this.speedProfile[self.splineIndex];
    const vMid = this.speedProfile[(self.splineIndex + 3) % n];
    const vFar = this.speedProfile[(self.splineIndex + 6) % n];
    let vTarget = Math.min(vCur, vMid, vFar) * diffPace * yellowMult;
    if (!self.inTrackLimits && !hasStoppedHazardBlocking) {
      vTarget *= 0.93;
    }

    if (trafficSpeedCap < vTarget) {
      vTarget = trafficSpeedCap;
    }

    const speedDiff = vTarget - self.forwardSpeed;
    let throttle = 0;
    let brake = 0;
    if (speedDiff >= 2.0) {
      throttle = 1.0;
    } else if (speedDiff > -0.6) {
      throttle = Math.max(0.18, Math.min(1.0, 0.42 + speedDiff * 0.29));
    } else if (emergencyCloseSlow && speedDiff < -0.6) {
      brake = Math.min(1.0, (-speedDiff - 0.4) / 5.5);
    } else if (speedDiff < -2.2) {
      brake = Math.min(1.0, (-speedDiff - 2.0) / 8.5);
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
      pausePressed: false,
      activeDevice: 'keyboard',
      anyInputTriggered: false,
    };
  }
}
