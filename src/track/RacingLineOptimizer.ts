import type { TrackSpline } from './TrackSpline';
import type { TeamDef } from './types';

export interface RacingLineProfile {
  /** 트랙 중심선 기준 횡방향 레코드라인 오프셋(m, +우측 / -좌측) */
  lateralOffsets: Float32Array;
  /** 최적화된 레코드라인 각 지점의 실제 곡률(1/m) */
  lineCurvatures: Float32Array;
  /** 차량 특성을 반영한 지점별 목표 속도(m/s) */
  targetSpeeds: Float32Array;
  /** 차량 특성을 반영한 기본 브레이킹/감속 지시 강도 (0=가속, 0.3~0.6=리프트·트레일, 0.65~1=풀브레이킹) */
  brakeIntensity: Float32Array;
  /** 해당 차량의 기본 최대 감속도(m/s^2) */
  baseBrakeDecel: number;
  /** 해당 차량의 코너링 그립 배율 */
  corneringMult: number;
}

const profileCache = new WeakMap<TrackSpline, Map<string, RacingLineProfile>>();

/** 차량 스탯 조합별 캐시 키를 생성한다. */
function makeStatsKey(stats: TeamDef['carStats']): string {
  return `${stats.topSpeed}|${stats.acceleration}|${stats.cornering}|${stats.braking}|${stats.tireManagement}`;
}

/**
 * 선택한 차량의 물리 특성(최고속·가속·코너링·제동)과 서킷 기하/고저차를 반영해
 * 아웃-인-아웃 최소 곡률 레코드라인 및 최적 브레이킹 포인트를 산출한다.
 */
export function computeRacingLineProfile(
  track: TrackSpline,
  stats: TeamDef['carStats']
): RacingLineProfile {
  let byStats = profileCache.get(track);
  if (!byStats) {
    byStats = new Map<string, RacingLineProfile>();
    profileCache.set(track, byStats);
  }
  const key = makeStatsKey(stats);
  const cached = byStats.get(key);
  if (cached) return cached;

  const samples = track.samples;
  const n = samples.length;

  // 1. 실제 F1 레코드라인 기준 연석(kerb) 성향별 margin 산출 (low=공격적 공략, high=소시지 연석 회피)
  const dMin = new Float64Array(n);
  const dMax = new Float64Array(n);
  const kerbMargin = (profile: 'none' | 'low' | 'high'): number =>
    profile === 'low' ? 0.25 : profile === 'high' ? 0.95 : 0.85;
  for (let i = 0; i < n; i++) {
    const s = samples[i];
    const marginLeft = kerbMargin(s.kerbProfileLeft);
    const marginRight = kerbMargin(s.kerbProfileRight);
    dMin[i] = -Math.max(1.2, s.widthLeft - marginLeft);
    dMax[i] = Math.max(1.2, s.widthRight - marginRight);
  }

  // 2. 부호 있는 Menger 외접원 곡률 제곱합(Σ κ²) 기반 다중 해상도 Gauss-Newton 최적화 (호장 단축 편향 제거)
  const d = new Float64Array(n);
  const qx = new Float64Array(n);
  const qz = new Float64Array(n);

  const syncPoint = (idx: number): void => {
    const s = samples[idx];
    qx[idx] = s.position.x + s.right.x * d[idx];
    qz[idx] = s.position.z + s.right.z * d[idx];
  };
  for (let i = 0; i < n; i++) syncPoint(i);

  const signedCurv = (idx: number, h: number): number => {
    const p = (idx - h + n) % n;
    const nx = (idx + h) % n;
    const ax = qx[idx] - qx[p];
    const az = qz[idx] - qz[p];
    const bx = qx[nx] - qx[idx];
    const bz = qz[nx] - qz[idx];
    const cx = qx[nx] - qx[p];
    const cz = qz[nx] - qz[p];
    const denom = Math.hypot(ax, az) * Math.hypot(bx, bz) * Math.hypot(cx, cz);
    return denom > 1e-6 ? (2 * (ax * bz - az * bx)) / denom : 0;
  };

  const scales: Array<{ stride: number; iters: number }> = [
    { stride: 32, iters: 36 },
    { stride: 16, iters: 36 },
    { stride: 8, iters: 32 },
    { stride: 4, iters: 26 },
    { stride: 2, iters: 20 },
  ];
  const eps = 0.05;
  const inv2Eps = 1 / (2 * eps);

  for (const { stride: h, iters } of scales) {
    if (h * 4 >= n) continue;
    for (let iter = 0; iter < iters; iter++) {
      for (let i = 0; i < n; i++) {
        const prev = (i - h + n) % n;
        const next = (i + h) % n;
        const orig = d[i];

        const r0 = signedCurv(prev, h);
        const r1 = signedCurv(i, h);
        const r2 = signedCurv(next, h);

        d[i] = orig + eps;
        syncPoint(i);
        const p0 = signedCurv(prev, h);
        const p1 = signedCurv(i, h);
        const p2 = signedCurv(next, h);

        d[i] = orig - eps;
        syncPoint(i);
        const m0 = signedCurv(prev, h);
        const m1 = signedCurv(i, h);
        const m2 = signedCurv(next, h);

        const j0 = (p0 - m0) * inv2Eps;
        const j1 = (p1 - m1) * inv2Eps;
        const j2 = (p2 - m2) * inv2Eps;

        const num = r0 * j0 + r1 * j1 + r2 * j2;
        const den = j0 * j0 + j1 * j1 + j2 * j2 + 1e-6;
        const rawDelta = Math.max(-0.65, Math.min(0.65, -0.8 * (num / den)));

        d[i] = Math.max(dMin[i], Math.min(dMax[i], orig + rawDelta));
        syncPoint(i);
      }
    }
  }

  // 미세 지터 제거용 가벼운 순환 평활화 (에이펙스 연석 클리핑 유지)
  const dSmooth = new Float64Array(d);
  for (let pass = 0; pass < 3; pass++) {
    for (let i = 0; i < n; i++) {
      const prev = dSmooth[(i - 1 + n) % n];
      const next = dSmooth[(i + 1) % n];
      const val = (prev + 2 * dSmooth[i] + next) * 0.25;
      dSmooth[i] = Math.max(dMin[i], Math.min(dMax[i], val));
    }
  }
  for (let i = 0; i < n; i++) {
    d[i] = dSmooth[i];
    syncPoint(i);
  }

  // 3. 차량 성향별 에이펙스 성향 반영 (직선/가속 특화 차량은 레이트 에이펙스로 코너 탈출 가속 극대화)
  const straightBias = Math.max(
    -0.6,
    Math.min(0.6, ((stats.topSpeed + stats.acceleration) * 0.5 - stats.cornering) / 20)
  );
  if (straightBias > 0.04) {
    const shifted = new Float64Array(n);
    const shiftSteps = straightBias * 2.8;
    const sFloor = Math.floor(shiftSteps);
    const sFrac = shiftSteps - sFloor;
    for (let i = 0; i < n; i++) {
      // 코너를 조금 더 일찍 안쪽으로 끌고 들어가는 대신 탈출 직선을 길게 확보(위상 역방향 샘플 참조)
      const i0 = (i - sFloor + n) % n;
      const i1 = (i - sFloor - 1 + n) % n;
      const lateTarget = d[i0] * (1 - sFrac) + d[i1] * sFrac;
      const blended = d[i] * 0.55 + lateTarget * 0.45;
      shifted[i] = Math.max(dMin[i], Math.min(dMax[i], blended));
    }
    // 횡방향 급변 방지용 가벼운 순환 평활화
    for (let pass = 0; pass < 8; pass++) {
      for (let i = 0; i < n; i++) {
        const prev = shifted[(i - 1 + n) % n];
        const next = shifted[(i + 1) % n];
        const smoothed = (prev + 2 * shifted[i] + next) * 0.25;
        shifted[i] = Math.max(dMin[i], Math.min(dMax[i], smoothed));
      }
    }
    for (let i = 0; i < n; i++) {
      d[i] = shifted[i];
      syncPoint(i);
    }
  }

  // 4. 레코드라인 궤적의 실제 외접원 곡률(1/R), 구간 길이(dsLine), 경사(slope) 계산
  const qy = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    qy[i] = samples[i].position.y;
  }

  const dsLine = new Float64Array(n);
  const slopeLine = new Float64Array(n);
  const lineCurv = new Float32Array(n);

  for (let i = 0; i < n; i++) {
    const next = (i + 1) % n;
    const dx = qx[next] - qx[i];
    const dy = qy[next] - qy[i];
    const dz = qz[next] - qz[i];
    const segLen = Math.max(0.2, Math.hypot(dx, dy, dz));
    dsLine[i] = segLen;
    slopeLine[i] = dy / segLen;
  }

  const avgDs = track.totalLength / Math.max(1, n);
  // 차량 전장(~5.5m)에 부합하는 앞뒤 ~9m 기준 외접원 곡률로 제어점 국소 진동 영향을 제거
  const kCurv = Math.max(2, Math.min(6, Math.round(9.0 / Math.max(1, avgDs))));
  for (let i = 0; i < n; i++) {
    const p = (i - kCurv + n) % n;
    const nx = (i + kCurv) % n;
    const ax = qx[i] - qx[p];
    const az = qz[i] - qz[p];
    const bx = qx[nx] - qx[i];
    const bz = qz[nx] - qz[i];
    const cx = qx[nx] - qx[p];
    const cz = qz[nx] - qz[p];
    const area2 = Math.abs(ax * bz - az * bx);
    const la = Math.hypot(ax, az);
    const lb = Math.hypot(bx, bz);
    const lc = Math.hypot(cx, cz);
    lineCurv[i] = la * lb * lc > 1e-6 ? (2 * area2) / (la * lb * lc) : 0;
  }

  // 5. CarPhysics.setCarStats()와 동일한 차량별 물리 계수 동기화
  const topSpeedMult = 1 + (stats.topSpeed - 90) * 0.015;
  const aeroDragMult = 1 - (stats.topSpeed - 90) * 0.032;
  const accelMult = 1 + (stats.acceleration - 90) * 0.026;
  const corneringMult = 1 + (stats.cornering - 90) * 0.025;
  const brakingMult = 1 + (stats.braking - 90) * 0.028;

  const maxStraight = 91.5 * topSpeedMult;
  // CarPhysics의 상향된 횡그립 기준(40.0 + 29.0 * (v/93)^1.25)에 전륜 한계(0.96) 기준 퀄리파잉 한계 페이스(0.96) 반영
  const maxCornerLatAccelAt = (v: number): number => {
    const sr = Math.min(1, Math.max(0, v / 93));
    return (40.0 + 29.0 * Math.pow(sr, 1.25)) * corneringMult * 0.96 * 0.96;
  };
  const dragDecelAt = (v: number): number =>
    0.00062 * v * v * aeroDragMult + (0.35 + 0.015 * v);

  // Pass 1: 레코드라인 곡률 기반 코너 횡그립 최대 허용 속도
  const vCorner = new Float64Array(n);
  const windowCurv = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let localMaxC = 0;
    for (let k = -1; k <= 1; k++) {
      const c = lineCurv[(i + k + n) % n];
      if (c > localMaxC) localMaxC = c;
    }
    windowCurv[i] = localMaxC;

    let v = maxStraight;
    if (localMaxC > 1e-5) {
      v = Math.min(maxStraight, Math.sqrt(maxCornerLatAccelAt(60) / localMaxC));
      for (let it = 0; it < 3; it++) {
        v = Math.min(maxStraight, Math.sqrt(maxCornerLatAccelAt(v) / localMaxC));
      }
    }
    vCorner[i] = v;
  }

  // Pass 2: 전방 가속 전파 (풀스로틀 직선 도달 속도 및 오르막/공기저항 반영)
  const vFwd = new Float64Array(vCorner);
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < n; i++) {
      const next = (i + 1) % n;
      const v = vFwd[i];
      const sr = Math.min(1, Math.max(0, v / 93));
      const driveAccel =
        16.0 * (1 - 0.32 * sr) * accelMult * 0.93 -
        dragDecelAt(v) -
        9.81 * slopeLine[i];
      const vNextAllowed = Math.sqrt(Math.max(25, v * v + 2 * Math.max(0.4, driveAccel) * dsLine[i]));
      if (vNextAllowed < vFwd[next]) {
        vFwd[next] = vNextAllowed;
      }
    }
  }

  // Pass 3: 후방 제동 전파 (트레일 브레이킹 마찰원 + 레이트 브레이킹 제동력 + 경사 반영)
  const vTarget = new Float64Array(vFwd);
  const baseBrakeDecel = 36.0 * brakingMult * 0.95;
  for (let pass = 0; pass < 2; pass++) {
    for (let i = n - 1; i >= 0; i--) {
      const next = (i + 1) % n;
      const vNext = vTarget[next];
      const vRef = Math.max(vNext, 12);
      const aLatUsed = Math.min(
        maxCornerLatAccelAt(vRef) * 0.88,
        vRef * vRef * windowCurv[i]
      );
      const latRatio = aLatUsed / Math.max(1, maxCornerLatAccelAt(vRef));
      const longFactor = Math.sqrt(Math.max(0.45, 1 - 0.72 * latRatio * latRatio));

      const aBrake = Math.max(
        11.0,
        baseBrakeDecel * longFactor + dragDecelAt(vRef) + 2.2 + 9.81 * slopeLine[i]
      );
      const vAllowed = Math.sqrt(vNext * vNext + 2 * aBrake * dsLine[i]);
      if (vAllowed < vTarget[i]) {
        vTarget[i] = vAllowed;
      }
    }
  }

  // Pass 4: 차량별 레이트 브레이킹/리프트 구간 강도(0..1) 산출
  const targetSpeeds = new Float32Array(n);
  const brakeIntensity = new Float32Array(n);
  const lateralOffsets = new Float32Array(n);

  for (let i = 0; i < n; i++) {
    lateralOffsets[i] = d[i];
    targetSpeeds[i] = vTarget[i];

    const i3 = (i + 3) % n;
    const span3 = Math.max(1.5, dsLine[i] + dsLine[(i + 1) % n] + dsLine[(i + 2) % n]);
    const dv3 = vTarget[i3] - vTarget[i];
    const decelGrad = -dv3 / span3; // m/s per m (감속 기울기)
    const isBrakeZone = vFwd[i] > vTarget[i] + 1.3 && dv3 < -0.55;
    const leadIntoBrake =
      vFwd[i3] > vTarget[i3] + 1.3 && vTarget[i3] < vTarget[i] - 1.2;

    let b = 0;
    if (isBrakeZone) {
      b = Math.max(0.72, Math.min(1.0, 0.72 + (decelGrad - 0.16) * 1.35));
    } else if (decelGrad > 0.28) {
      b = Math.max(0.68, Math.min(1.0, 0.68 + (decelGrad - 0.28) * 1.15));
    } else if (leadIntoBrake || decelGrad > 0.11 || (dv3 < -0.45 && vTarget[i] < vCorner[i] - 1.5)) {
      b = Math.max(0.34, Math.min(0.6, 0.34 + Math.max(0, decelGrad) * 1.6));
    }
    brakeIntensity[i] = b;
  }

  const profile: RacingLineProfile = {
    lateralOffsets,
    lineCurvatures: lineCurv,
    targetSpeeds,
    brakeIntensity,
    baseBrakeDecel,
    corneringMult,
  };
  byStats.set(key, profile);
  return profile;
}
