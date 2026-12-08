import type { ControlInput } from '../input/InputManager';
import {
  TIRE_COMPOUND_SPECS,
  computeTireLifeGrip,
  computeWetTireFactors,
  type CarState,
} from '../physics/CarPhysics';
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
  lateralSpeed?: number;
  speedMps: number;
  cumulativeDistance: number;
  trackProgressT?: number;
  isHazard?: boolean;
  /** 시간제 퀄리파잉에서 현재 어택 랩(FLYING_LAP) 주행 중인지 여부 */
  isFlyingQuali?: boolean;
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

  // 장애물 회피·레이스 크래프트(원무브 방어·공격 커밋·병주 히스테리시스)·교착 탈출 상태
  private committedAvoidLane: number | null = null;
  private avoidHoldTimer = 0;
  private defenseCommitted = false;
  private defenseTargetLane: number | null = null;
  private defenseLockTimer = 0;
  private attackCommittedLane: number | null = null;
  private attackHoldTimer = 0;
  private sideBySideActive = false;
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
    hazardAheadSlowdown = false,
    trackWetness = 0,
    qualiStage?: 'OUT_LAP' | 'FLYING_LAP' | 'IN_LAP'
  ): ControlInput {
    const n = this.track.samples.length;
    const totalLen = this.track.totalLength;
    const ds = totalLen / n;
    const baseSample = this.track.samples[self.splineIndex];

    // 현재 및 전방 코너 곡률·브레이킹 존 판별 (원무브 방어·브레이킹 잠금·코너 우선권 기준)
    const curTrueCurv = baseSample.curvature * 2.0;
    let upcomingCurv = 0;
    const cornerScanSteps = Math.max(8, Math.round(90 / ds));
    for (let k = 1; k <= cornerScanSteps; k++) {
      const c = this.track.samples[(self.splineIndex + k) % n].curvature * 2.0;
      if (Math.abs(c) > Math.abs(upcomingCurv)) upcomingCurv = c;
    }
    let defenseCurv = 0;
    const defScanSteps = Math.max(12, Math.round(220 / ds));
    for (let k = 1; k <= defScanSteps; k++) {
      const c = this.track.samples[(self.splineIndex + k) % n].curvature * 2.0;
      if (Math.abs(c) > Math.abs(defenseCurv)) defenseCurv = c;
    }

    const inCornerZone = Math.abs(curTrueCurv) >= 0.012 || Math.abs(upcomingCurv) >= 0.016;
    const cornerSign = (Math.abs(curTrueCurv) >= 0.012 ? curTrueCurv : upcomingCurv) >= 0 ? 1 : -1;

    const vCur = this.speedProfile[self.splineIndex];
    const vMid = this.speedProfile[(self.splineIndex + 3) % n];
    const vFar = this.speedProfile[(self.splineIndex + 6) % n];
    const vFarWet =
      trackWetness > 0.25 ? this.speedProfile[(self.splineIndex + 10) % n] : vFar;
    const inBrakingZone =
      self.brake > 0.12 || Math.min(vFar, vFarWet) < self.forwardSpeed - 6.0;

    // 젖은 노면 및 현재 타이어 컴파운드 조합에 따른 유효 그립·제동 보정 계산
    const wetFactors =
      trackWetness > 0.02
        ? computeWetTireFactors(self.tireCompound, trackWetness, self.speedMps)
        : null;

    // 아스팔트 안전 주행 폭 및 비상 회피용 갓길 폭 계산
    const safeLeft = -(baseSample.widthLeft - 1.25);
    const safeRight = baseSample.widthRight - 1.25;
    const emergLeft = -(baseSample.widthLeft + 0.35);
    const emergRight = baseSample.widthRight + 0.35;
    const baseLane = Math.max(safeLeft, Math.min(safeRight, this.preferredLane * 0.35));

    // 1. 전방/측면/후방 주변 차량 스캔 (장애물 회피, 원무브 방어 위협, 병주 히스테리시스 판별)
    let hasBlockerAhead = false;
    let hasSideBySide = false;
    let hasStoppedHazardBlocking = false;
    let nearestRearThreat = false;
    let anyOverlapNow = false;
    let minBlockerDist = Infinity;
    let minFrontalGap = Infinity;
    let minRearGap = Infinity;
    let trafficSpeedCap = Infinity;

    const relevantNeighbors: Array<{
      dsAhead: number;
      lat: number;
      lateralSpeed: number;
      speed: number;
      isHazard: boolean;
      isObstacle: boolean;
    }> = [];

    const isYieldingQualiLap = qualiStage === 'OUT_LAP' || qualiStage === 'IN_LAP';
    let qualiYieldActive = false;
    let qualiYieldLane = baseLane;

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

      // 퀄리파잉 아웃랩/인랩 중 후방(4m~90m)에서 어택 랩 또는 고속 접근 차량 포착 시 레코드라인 밖으로 비켜줌
      if (
        isYieldingQualiLap &&
        dsAhead <= -4.0 &&
        dsAhead >= -90.0 &&
        (other.isFlyingQuali || other.speedMps > self.speedMps + 4.0)
      ) {
        qualiYieldActive = true;
        // 전방 코너 에이펙스(안쪽)의 반대편(바깥쪽)으로 양보해 정상 어택 라인을 완전히 열어준다
        const yieldSide = cornerSign >= 0 ? -1 : 1;
        qualiYieldLane = yieldSide > 0 ? safeRight : safeLeft;
      }

      if (dsAhead < -32.0 || dsAhead > 68) continue;

      const isHazard = Boolean(other.isHazard);
      const speedGap = self.speedMps - other.speedMps;
      // 정지/극저속 위험 차량 또는 현저히 느린 전방 장애물 판별
      const isObstacle = isHazard || other.speedMps < 14 || speedGap >= 8;

      if (dsAhead < -0.5 && dsAhead > -4.5 && Math.abs(other.lateralOffset - self.lateralOffset) < 2.5) {
        minRearGap = Math.min(minRearGap, -dsAhead);
      }

      // 직선에서 뒤차가 빠르게 추월 접근(-30m ~ -4m)하면 방어 1회 판단 대상
      if (dsAhead >= -30.0 && dsAhead <= -4.0 && other.speedMps > self.speedMps + 2.0) {
        nearestRearThreat = true;
      }

      if (Math.abs(dsAhead) <= 6.5) {
        anyOverlapNow = true;
        if (Math.abs(other.lateralOffset - self.lateralOffset) < 2.95) {
          hasSideBySide = true;
        }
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
        lateralSpeed: other.lateralSpeed ?? 0,
        speed: other.speedMps,
        isHazard,
        isObstacle,
      });
    }

    // 병주 상태 히스테리시스 (6.5m 이내 진입 시 활성, 모든 차량 8.5m 이탈 시 해제)
    if (anyOverlapNow) {
      this.sideBySideActive = true;
    } else {
      let allFar = true;
      for (let j = 0; j < relevantNeighbors.length; j++) {
        if (Math.abs(relevantNeighbors[j].dsAhead) <= 8.5) {
          allFar = false;
          break;
        }
      }
      if (allFar) this.sideBySideActive = false;
    }

    // 1.5 FIA 코너 우선권 판정 & 하드 주행 코리더(차 한 대 폭 비워두기) 계산
    const spaceMargin = 2.95 + (1 - Math.min(1, Math.max(0, this.aggression))) * 0.25;
    let corridorLeft = hasStoppedHazardBlocking ? emergLeft : safeLeft;
    let corridorRight = hasStoppedHazardBlocking ? emergRight : safeRight;
    let mustLeaveSpaceAny = false;
    let mustLeaveSpaceInCorner = false;
    let aiMustYieldCorner = false;
    let yieldTargetSpeed = Infinity;

    const overlapWindow = this.sideBySideActive ? 8.2 : 6.5;
    for (let j = 0; j < relevantNeighbors.length; j++) {
      const nb = relevantNeighbors[j];
      if (Math.abs(nb.dsAhead) > overlapWindow || nb.isHazard) continue;

      const predNbLat = nb.lat + nb.lateralSpeed * 0.18;
      const rivalOnLeft = predNbLat < self.lateralOffset;
      const rivalOnInside =
        (cornerSign > 0 && rivalOnLeft) || (cornerSign < 0 && !rivalOnLeft);

      let mustLeaveSpace = false;
      if (!inCornerZone) {
        if (Math.abs(nb.dsAhead) <= 5.8) {
          mustLeaveSpace = true;
        }
      } else if (rivalOnInside) {
        if (nb.dsAhead >= -1.8) {
          mustLeaveSpace = true;
          mustLeaveSpaceInCorner = true;
        } else if (Math.abs(predNbLat - self.lateralOffset) < 2.65) {
          mustLeaveSpace = true;
        }
        if (nb.dsAhead > 0.8 && Math.abs(predNbLat - self.lateralOffset) < 3.8) {
          aiMustYieldCorner = true;
          yieldTargetSpeed = Math.min(yieldTargetSpeed, nb.speed);
        }
      } else {
        if (nb.dsAhead >= -0.6) {
          mustLeaveSpace = true;
          mustLeaveSpaceInCorner = true;
        } else if (Math.abs(predNbLat - self.lateralOffset) < 2.65) {
          mustLeaveSpace = true;
        }
        if (nb.dsAhead > 2.2 && Math.abs(predNbLat - self.lateralOffset) < 3.8) {
          aiMustYieldCorner = true;
          yieldTargetSpeed = Math.min(yieldTargetSpeed, nb.speed);
        }
      }

      if (mustLeaveSpace) {
        mustLeaveSpaceAny = true;
        if (rivalOnLeft) {
          corridorLeft = Math.max(corridorLeft, predNbLat + spaceMargin);
        } else {
          corridorRight = Math.min(corridorRight, predNbLat - spaceMargin);
        }
      }
    }
    if (corridorLeft > corridorRight) {
      const mid = (corridorLeft + corridorRight) * 0.5;
      corridorLeft = mid;
      corridorRight = mid;
    }

    // 2. 후보 레인 점수화(Gap-Scoring) - 허용된 코리더 내부에서 열린 추월/회피 통로 탐색
    const candidates: Array<{ lat: number; penalty: number }> = [];
    if (hasStoppedHazardBlocking) {
      candidates.push({ lat: emergLeft, penalty: 90.0 });
    }
    const steps = 14;
    for (let sIdx = 0; sIdx <= steps; sIdx++) {
      const lat = safeLeft + ((safeRight - safeLeft) * sIdx) / steps;
      const clampedCand = Math.max(corridorLeft, Math.min(corridorRight, lat));
      candidates.push({ lat: clampedCand, penalty: 0 });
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

      // 급격한 횡이동 억제, 선호 레인 복귀, 직전 회피/공격 방향 유지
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

    // 2.5 FIA 원무브(One-Move) 방어·브레이킹 레인 고정·공격 커밋 상태 머신
    this.defenseLockTimer = Math.max(0, this.defenseLockTimer - dt);
    this.attackHoldTimer = Math.max(0, this.attackHoldTimer - dt);
    if (this.defenseCommitted && !nearestRearThreat && !inCornerZone && this.defenseLockTimer <= 0) {
      this.defenseCommitted = false;
      this.defenseTargetLane = null;
    }

    if (
      !this.defenseCommitted &&
      !inBrakingZone &&
      !inCornerZone &&
      !yellowFlagInSector &&
      !mustLeaveSpaceAny &&
      !hasBlockerAhead &&
      nearestRearThreat &&
      Math.abs(defenseCurv) >= 0.014 &&
      this.aggression >= 0.45
    ) {
      const defSide = defenseCurv >= 0 ? safeLeft * 0.65 : safeRight * 0.65;
      this.defenseCommitted = true;
      this.defenseTargetLane = defSide;
      this.defenseLockTimer = 3.2;
    }

    // 목표 레인 결정 (브레이킹 중 변경 금지, 원무브 방어 잠금, 공격 방향 유지, 병주/퀄리 양보 우선)
    let desiredLane = baseLane;
    let laneRate = 2.8 + this.aggression * 1.1;

    if (hasStoppedHazardBlocking) {
      desiredLane = bestLane;
      this.committedAvoidLane = bestLane;
      this.avoidHoldTimer = Math.max(this.avoidHoldTimer, 0.75);
      laneRate = 6.2 + this.aggression * 1.2;
    } else if (qualiYieldActive) {
      // 퀄리파잉 아웃/인랩 양보: 어택 랩 차량이 추월할 수 있도록 레코드라인 바깥쪽으로 신속히 이동
      desiredLane = qualiYieldLane;
      laneRate = 5.6;
    } else if (inBrakingZone) {
      // 브레이킹 구간에서는 진로를 변경하지 않고 현재 레인을 고정한다(병주 공간 양보 클램프는 아래에서 우선 적용)
      desiredLane = this.currentLane;
      laneRate = mustLeaveSpaceAny ? 5.2 : 2.2;
    } else if (hasBlockerAhead || hasSideBySide) {
      if (
        hasBlockerAhead &&
        !hasSideBySide &&
        this.attackHoldTimer > 0 &&
        this.attackCommittedLane !== null
      ) {
        desiredLane = this.attackCommittedLane;
      } else {
        desiredLane = bestLane;
        if (hasBlockerAhead && !hasSideBySide) {
          this.attackCommittedLane = bestLane;
          this.attackHoldTimer = 1.6;
        }
      }
      this.committedAvoidLane = desiredLane;
      this.avoidHoldTimer = Math.max(this.avoidHoldTimer, 0.85);
      laneRate = 5.4 + this.aggression * 1.2;
    } else if (this.defenseCommitted && this.defenseTargetLane !== null) {
      // 원무브 방어 중에는 코너 통과 전까지 반대 방향으로 따라 움직이지 않는다
      desiredLane = this.defenseTargetLane;
      laneRate = 4.0;
    } else {
      this.avoidHoldTimer = Math.max(0, this.avoidHoldTimer - dt);
      if (this.avoidHoldTimer > 0 && this.committedAvoidLane !== null) {
        desiredLane = this.committedAvoidLane;
        laneRate = 3.8 + this.aggression * 1.0;
      } else {
        this.committedAvoidLane = null;
        this.attackCommittedLane = null;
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
      laneRate = Math.max(laneRate, 7.2);
    }

    // 코너 우선권 기반 하드 코리더 클램프 ('항상 차 한 대 폭 비워두기')
    desiredLane = Math.max(corridorLeft, Math.min(corridorRight, desiredLane));

    // 인간적인 스티어링 횡이동 속도 상한 적용 (급격한 좌우 꺾임 방지)
    const maxLatSpeed = hasStoppedHazardBlocking
      ? 5.5
      : mustLeaveSpaceAny
        ? 4.4
        : inBrakingZone
          ? 1.5
          : 3.2;
    const rawStep = (desiredLane - this.currentLane) * Math.min(1, dt * laneRate);
    this.currentLane += Math.max(-maxLatSpeed * dt, Math.min(maxLatSpeed * dt, rawStep));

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
      const effBrakeDecel = 24.0 * (wetFactors ? Math.max(0.55, wetFactors.brakeMult) : 1.0);
      const vMatchMax = Math.sqrt(Math.max(0, nb.speed * nb.speed + 2 * effBrakeDecel * safeGap));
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

    // 6. 난이도별 목표 속도 및 2열 병주·다이브밤 양보·우천 노면 감속 제어
    const diffPace = AI_DIFFICULTY_PACE[difficulty] * this.driverPaceMod;
    const yellowMult = hazardAheadSlowdown ? 0.88 : 1.0;
    const wetPaceScale = wetFactors
      ? Math.max(
          0.56,
          Math.min(
            1.0,
            Math.sqrt(wetFactors.gripMult * Math.min(1.0, TIRE_COMPOUND_SPECS[self.tireCompound].gripMult))
          )
        )
      : 1.0;
    const tireLifeScale =
      self.tireLife < 0.995
        ? Math.max(0.76, Math.min(1.0, Math.sqrt(computeTireLifeGrip(self.tireLife))))
        : 1.0;
    // 현재 위치와 전방 브레이킹 구간 중 가장 낮은 목표 속도를 사용해 코너 에이펙스 전 조기 가속(언더스티어 이탈)을 방지한다
    const qualiPaceScale = qualiStage === 'FLYING_LAP' ? 1.015 : qualiYieldActive ? 0.84 : isYieldingQualiLap ? 0.95 : 1.0;
    let vTarget =
      Math.min(vCur, vMid, vFar, vFarWet) *
      diffPace *
      yellowMult *
      wetPaceScale *
      tireLifeScale *
      qualiPaceScale;
    if (!self.inTrackLimits && !hasStoppedHazardBlocking) {
      vTarget *= 0.93;
    }
    if (mustLeaveSpaceInCorner) {
      // 2열 코너 병주 시 언더스티어로 옆 차를 밀어내지 않도록 코너 속도를 소폭 양보
      vTarget *= 0.94;
    }
    if (aiMustYieldCorner) {
      // 코너 우선권 없이 뒤처진 위치에서 무리한 다이브밤을 중단하고 앞차 속도에 맞춘다
      trafficSpeedCap = Math.min(trafficSpeedCap, Math.max(8, yieldTargetSpeed * 0.9));
      emergencyCloseSlow = true;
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
