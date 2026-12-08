import type {
  KerbProfile,
  RunoffType,
  SurfaceType,
  TrackControlPoint,
  TrackDefinition,
  TrackProjection,
  TrackSample,
  Vec3,
} from './types';

function catmullRom(p0: number, p1: number, p2: number, p3: number, u: number): number {
  const u2 = u * u;
  const u3 = u2 * u;
  return (
    0.5 *
    (2 * p1 +
      (-p0 + p2) * u +
      (2 * p0 - 5 * p1 + 4 * p2 - p3) * u2 +
      (-p0 + 3 * p1 - 3 * p2 + p3) * u3)
  );
}

function normalize3(v: Vec3): Vec3 {
  const len = Math.hypot(v.x, v.y, v.z) || 1;
  return { x: v.x / len, y: v.y / len, z: v.z / len };
}

function cross3(a: Vec3, b: Vec3): Vec3 {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  };
}

export class TrackSpline {
  public readonly definition: TrackDefinition;
  public readonly samples: TrackSample[];
  public readonly totalLength: number;

  constructor(definition: TrackDefinition, sampleCount = 1200) {
    this.definition = definition;
    const pts = definition.trackPoints;
    const nPts = pts.length;

    // 1. Oversample closed Catmull-Rom spline to build arc-length lookup table
    const denseCount = Math.max(2400, nPts * 16);
    const densePos: Vec3[] = new Array(denseCount);
    const denseMeta: {
      widthLeft: number;
      widthRight: number;
      kerbLeft: boolean;
      kerbRight: boolean;
      runoffLeft: RunoffType;
      runoffRight: RunoffType;
    }[] = new Array(denseCount);

    for (let i = 0; i < denseCount; i++) {
      const globalU = (i / denseCount) * nPts;
      const seg = Math.floor(globalU);
      const u = globalU - seg;

      const p0 = pts[(seg - 1 + nPts) % nPts];
      const p1 = pts[seg % nPts];
      const p2 = pts[(seg + 1) % nPts];
      const p3 = pts[(seg + 2) % nPts];

      densePos[i] = {
        x: catmullRom(p0.x, p1.x, p2.x, p3.x, u),
        y: catmullRom(p0.y, p1.y, p2.y, p3.y, u),
        z: catmullRom(p0.z, p1.z, p2.z, p3.z, u),
      };

      const near = u < 0.5 ? p1 : p2;
      denseMeta[i] = {
        widthLeft: p1.widthLeft + (p2.widthLeft - p1.widthLeft) * u,
        widthRight: p1.widthRight + (p2.widthRight - p1.widthRight) * u,
        kerbLeft: near.kerbLeft,
        kerbRight: near.kerbRight,
        runoffLeft: near.runoffLeft,
        runoffRight: near.runoffRight,
      };
    }

    const cumDist = new Float64Array(denseCount + 1);
    for (let i = 0; i < denseCount; i++) {
      const a = densePos[i];
      const b = densePos[(i + 1) % denseCount];
      cumDist[i + 1] = cumDist[i] + Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
    }
    this.totalLength = cumDist[denseCount];

    // 2. Resample uniformly by arc length
    const rawSamples: Omit<
      TrackSample,
      | 'tangent'
      | 'right'
      | 'up'
      | 'curvature'
      | 'targetSpeedMps'
      | 'brakeIntensity'
      | 'kerbProfileLeft'
      | 'kerbProfileRight'
      | 'kerbHeightLeft'
      | 'kerbHeightRight'
    >[] = new Array(sampleCount);

    let denseCursor = 0;
    for (let i = 0; i < sampleCount; i++) {
      const targetS = (i / sampleCount) * this.totalLength;
      while (denseCursor < denseCount - 1 && cumDist[denseCursor + 1] < targetS) {
        denseCursor++;
      }
      const s0 = cumDist[denseCursor];
      const s1 = cumDist[denseCursor + 1];
      const alpha = s1 > s0 ? (targetS - s0) / (s1 - s0) : 0;

      const a = densePos[denseCursor];
      const b = densePos[(denseCursor + 1) % denseCount];
      const metaA = denseMeta[denseCursor];
      const metaB = denseMeta[(denseCursor + 1) % denseCount];

      rawSamples[i] = {
        index: i,
        s: targetS,
        t: targetS / this.totalLength,
        position: {
          x: a.x + (b.x - a.x) * alpha,
          y: a.y + (b.y - a.y) * alpha,
          z: a.z + (b.z - a.z) * alpha,
        },
        widthLeft: metaA.widthLeft + (metaB.widthLeft - metaA.widthLeft) * alpha,
        widthRight: metaA.widthRight + (metaB.widthRight - metaA.widthRight) * alpha,
        kerbLeft: alpha < 0.5 ? metaA.kerbLeft : metaB.kerbLeft,
        kerbRight: alpha < 0.5 ? metaA.kerbRight : metaB.kerbRight,
        runoffLeft: alpha < 0.5 ? metaA.runoffLeft : metaB.runoffLeft,
        runoffRight: alpha < 0.5 ? metaA.runoffRight : metaB.runoffRight,
      };
    }

    const ds = this.totalLength / sampleCount;
    const worldUp: Vec3 = { x: 0, y: 1, z: 0 };

    // 3. Build orthonormal frames + horizontal curvature
    this.samples = rawSamples.map((raw, i) => {
      const prev = rawSamples[(i - 1 + sampleCount) % sampleCount].position;
      const next = rawSamples[(i + 1) % sampleCount].position;
      const tangent = normalize3({
        x: next.x - prev.x,
        y: next.y - prev.y,
        z: next.z - prev.z,
      });

      const rightHoriz = normalize3({
        x: -tangent.z,
        y: 0,
        z: tangent.x,
      });
      const up = normalize3(cross3(rightHoriz, tangent));

      // Signed curvature from horizontal tangent change
      const prev2 = rawSamples[(i - 2 + sampleCount) % sampleCount].position;
      const next2 = rawSamples[(i + 2) % sampleCount].position;
      const tPrev = normalize3({
        x: raw.position.x - prev2.x,
        y: 0,
        z: raw.position.z - prev2.z,
      });
      const tNext = normalize3({
        x: next2.x - raw.position.x,
        y: 0,
        z: next2.z - raw.position.z,
      });
      const crossY = tPrev.z * tNext.x - tPrev.x * tNext.z;
      const curvature = crossY / (4 * ds);

      // 인접 접선 변화량을 우측 법선(rightHoriz)에 투영해 방향과 무관하게 우회전(+), 좌회전(-) 판단
      const turnDir =
        (tNext.x - tPrev.x) * rightHoriz.x + (tNext.z - tPrev.z) * rightHoriz.z;
      const isRightTurn = turnDir > 0;
      const absCurv = Math.abs(curvature);

      // 예비 프로파일 (연속 연석 구간 단위로 아래 assignKerbProfiles에서 보정됨)
      const provisionalProfile = (
        hasKerb: boolean,
        side: 'left' | 'right'
      ): KerbProfile => {
        if (!hasKerb) return 'none';
        const isInside = (side === 'right') === isRightTurn;
        return isInside && absCurv >= 0.011 ? 'high' : 'low';
      };
      const leftProf = provisionalProfile(raw.kerbLeft, 'left');
      const rightProf = provisionalProfile(raw.kerbRight, 'right');

      return {
        ...raw,
        tangent,
        right: rightHoriz,
        up: up.y >= 0 ? up : worldUp,
        curvature,
        kerbProfileLeft: leftProf,
        kerbProfileRight: rightProf,
        kerbHeightLeft: leftProf === 'high' ? 0.24 : leftProf === 'low' ? 0.09 : 0,
        kerbHeightRight: rightProf === 'high' ? 0.24 : rightProf === 'low' ? 0.09 : 0,
        targetSpeedMps: 90,
        brakeIntensity: 0,
      };
    });

    this.assignKerbProfiles();
    this.computeTargetSpeeds(ds);
  }

  /**
   * 각 연속 연석 구간을 단위로 코너 방향(인사이드/아웃사이드) 및 곡률을 분석해
   * 공략 시 이득인 낮은 연석('low', ~0.09m)과 밟으면 차가 튀어 손해인 높은 소시지 연석('high', ~0.24m)을 일관되게 배정한다.
   */
  private assignKerbProfiles(): void {
    const n = this.samples.length;
    if (n < 5) return;

    const assignSide = (side: 'left' | 'right'): void => {
      const hasKerb = (i: number): boolean =>
        side === 'left' ? this.samples[i].kerbLeft : this.samples[i].kerbRight;

      const visited = new Uint8Array(n);
      const runs: number[][] = [];
      for (let i = 0; i < n; i++) {
        if (!hasKerb(i) || visited[i]) continue;
        const run: number[] = [];
        let cur = i;
        while (hasKerb(cur) && !visited[cur]) {
          visited[cur] = 1;
          run.push(cur);
          cur = (cur + 1) % n;
        }
        runs.push(run);
      }

      // 인덱스 0과 n-1에서 끊긴 wrap-around 구간 병합
      if (runs.length >= 2 && runs[0][0] === 0 && runs[runs.length - 1][runs[runs.length - 1].length - 1] === n - 1) {
        const last = runs.pop()!;
        runs[0] = [...last, ...runs[0]];
      }

      // 각 연석 구간의 최대 곡률 및 방향별 판별
      const runInfos = runs.map((run) => {
        let peakAbsCurv = 0;
        let netTurnDir = 0;
        let insidePeakCurv = 0;
        for (const idx of run) {
          const s = this.samples[idx];
          const tPrev = this.samples[(idx - 2 + n) % n].tangent;
          const tNext = this.samples[(idx + 2) % n].tangent;
          const turnDir =
            (tNext.x - tPrev.x) * s.right.x + (tNext.z - tPrev.z) * s.right.z;
          const absC = Math.abs(s.curvature);
          if (absC > peakAbsCurv) peakAbsCurv = absC;
          netTurnDir += turnDir * Math.max(0.002, absC);
          const localInside = (side === 'right') === (turnDir > 0);
          if (localInside && absC > insidePeakCurv) insidePeakCurv = absC;
        }
        const isInsideOverall = (side === 'right') === (netTurnDir > 0);
        return { run, peakAbsCurv, insidePeakCurv, isInsideOverall };
      });

      // 급격한 코너(시케인·헤어핀)의 인사이드 에이펙스 구간을 'high' 소시지 연석으로 분류
      for (const info of runInfos) {
        const profile: KerbProfile =
          info.isInsideOverall && info.insidePeakCurv >= 0.0115 ? 'high' : 'low';
        const height = profile === 'high' ? 0.24 : 0.09;
        for (const idx of info.run) {
          if (side === 'left') {
            this.samples[idx].kerbProfileLeft = profile;
            this.samples[idx].kerbHeightLeft = height;
          } else {
            this.samples[idx].kerbProfileRight = profile;
            this.samples[idx].kerbHeightRight = height;
          }
        }
      }
    };

    assignSide('left');
    assignSide('right');
  }

  private computeTargetSpeeds(ds: number): void {
    const n = this.samples.length;
    const maxSpeed = 89; // ~320 km/h
    const maxLatAccel = 23.5; // simcade F1 cornering lateral g (~2.4G)
    const maxBrakeDecel = 27.0; // comfortable braking zone decel (~2.75G)

    const vCap = new Float64Array(n);
    const vFinal = new Float64Array(n);

    // Pass 1: curvature-based corner speed limit (smoothed over local window)
    for (let i = 0; i < n; i++) {
      let maxAbsCurv = 0;
      for (let k = -3; k <= 3; k++) {
        const c = Math.abs(this.samples[(i + k + n) % n].curvature);
        if (c > maxAbsCurv) maxAbsCurv = c;
      }
      const cornerLimit = Math.sqrt(maxLatAccel / Math.max(maxAbsCurv, 1e-4));
      vCap[i] = Math.min(maxSpeed, cornerLimit);
      vFinal[i] = vCap[i];
    }

    // Pass 2: backward braking propagation (2 full loops for cyclic wrap)
    for (let pass = 0; pass < 2; pass++) {
      for (let i = n - 1; i >= 0; i--) {
        const nextIdx = (i + 1) % n;
        const vNext = vFinal[nextIdx];
        const vAllowed = Math.sqrt(vNext * vNext + 2 * maxBrakeDecel * ds);
        if (vAllowed < vFinal[i]) {
          vFinal[i] = vAllowed;
        }
      }
    }

    // Derive targetSpeedMps and brakeIntensity (0 = throttle, 0.5 = coast, 1 = brake)
    for (let i = 0; i < n; i++) {
      const sample = this.samples[i];
      sample.targetSpeedMps = vFinal[i];

      const lookAhead = this.samples[(i + 6) % n];
      const dv = vFinal[(i + 4) % n] - vFinal[i];
      if (dv < -1.8 || (vFinal[i] < vCap[i] - 2.0 && dv < -0.3)) {
        sample.brakeIntensity = 1.0;
      } else if (lookAhead.targetSpeedMps < vFinal[i] - 3.5 || dv < -0.35) {
        sample.brakeIntensity = 0.5;
      } else {
        sample.brakeIntensity = 0.0;
      }
    }
  }

  public getSampleAt(index: number): TrackSample {
    const n = this.samples.length;
    return this.samples[((index % n) + n) % n];
  }

  public projectPoint(x: number, z: number, hintIndex?: number): TrackProjection {
    const n = this.samples.length;
    let bestIdx = 0;
    let bestDistSq = Infinity;

    if (hintIndex !== undefined) {
      // Fast local search around hint first
      const window = 45;
      for (let offset = -window; offset <= window; offset++) {
        const idx = ((hintIndex + offset) % n + n) % n;
        const p = this.samples[idx].position;
        const dx = x - p.x;
        const dz = z - p.z;
        const d2 = dx * dx + dz * dz;
        if (d2 < bestDistSq) {
          bestDistSq = d2;
          bestIdx = idx;
        }
      }
      // Fallback to global search if car jumped far away (e.g., reset)
      if (bestDistSq > 900) {
        bestDistSq = Infinity;
      }
    }

    if (bestDistSq === Infinity) {
      for (let i = 0; i < n; i++) {
        const p = this.samples[i].position;
        const dx = x - p.x;
        const dz = z - p.z;
        const d2 = dx * dx + dz * dz;
        if (d2 < bestDistSq) {
          bestDistSq = d2;
          bestIdx = i;
        }
      }
    }

    const sample = this.samples[bestIdx];
    const nextSample = this.samples[(bestIdx + 1) % n];
    const dx = x - sample.position.x;
    const dz = z - sample.position.z;

    const along = dx * sample.tangent.x + dz * sample.tangent.z;
    const lateralOffset = dx * sample.right.x + dz * sample.right.z;

    const ds = this.totalLength / n;
    const slope = (nextSample.position.y - sample.position.y) / ds;
    const groundY = sample.position.y + along * slope;
    const s = ((sample.s + along) % this.totalLength + this.totalLength) % this.totalLength;
    const t = s / this.totalLength;

    const surface = this.classifySurface(sample, lateralOffset);
    const inTrackLimits =
      lateralOffset >= -(sample.widthLeft + 1.0) &&
      lateralOffset <= sample.widthRight + 1.0;

    return {
      sampleIndex: bestIdx,
      sample,
      s,
      t,
      lateralOffset,
      groundY,
      slope,
      surface,
      inTrackLimits,
    };
  }

  /** 피트레인이 본선 기준 좌측(-1)인지 우측(+1)인지 반환한다. */
  public getPitSideSign(): -1 | 1 {
    return this.definition.pitLane.side === 'left' ? -1 : 1;
  }

  /** 피트월(출구 분리 벽 포함) 종료 S 좌표를 반환한다. */
  public getPitWallEndS(): number {
    return this.definition.pitLane.wallEndS ?? 25;
  }

  /** 피트 출구 합류 종료 S 좌표를 반환한다. */
  public getPitExitEndS(defaultEndS = 95): number {
    return this.definition.pitLane.exitMergeEndS ?? defaultEndS;
  }

  /**
   * 피트 진입·출구 구간에서 본선 피트 쪽 경계 바깥쪽으로 확장된
   * 피트 도로 아스팔트 폭(m)을 반환한다. 구간 밖이면 0을 반환한다.
   */
  /** 피트 진입 램프 시작 S 좌표(m, 음수는 결승선 이전)를 반환한다. */
  public getPitEntryStartS(defaultStartS = -255): number {
    return this.definition.pitLane?.entryStartS ?? defaultStartS;
  }

  /** 피트 진입 차선 추가 폭(m)을 반환한다. (입구 구간 외에는 0) */
  public getPitEntryExtraWidth(s: number): number {
    const ENTRY_START_S = this.getPitEntryStartS(-255);
    const WALL_START_S = -185;
    const WALL_END_S = this.getPitWallEndS();
    const EXIT_END_S = this.getPitExitEndS(100);
    const OUTER_EXTRA = 15.8;
    const sSigned = s > this.totalLength * 0.5 ? s - this.totalLength : s;

    if (sSigned >= ENTRY_START_S && sSigned <= WALL_START_S) {
      const u = Math.max(
        0,
        Math.min(1, (sSigned - ENTRY_START_S) / (WALL_START_S - ENTRY_START_S))
      );
      const rampBlend = u * u * (3 - 2 * u);
      return 0.35 + (OUTER_EXTRA - 0.35) * rampBlend;
    }
    if (sSigned > WALL_END_S && sSigned <= EXIT_END_S) {
      const u = Math.max(0, Math.min(1, (sSigned - WALL_END_S) / Math.max(1, EXIT_END_S - WALL_END_S)));
      const rampBlend = 1 - u * u * (3 - 2 * u);
      return 0.35 + (OUTER_EXTRA - 0.35) * rampBlend;
    }
    return 0;
  }

  public classifySurface(sample: TrackSample, lateralOffset: number): SurfaceType {
    const kerbWidth = 1.45;
    const pitSign = this.getPitSideSign();
    if (lateralOffset < 0) {
      const dist = -lateralOffset;
      if (dist <= sample.widthLeft) return 'asphalt';
      if (pitSign < 0) {
        const pitExtra = this.getPitEntryExtraWidth(sample.s);
        if (pitExtra > 0 && dist <= sample.widthLeft + pitExtra) return 'asphalt';
      }
      if (sample.kerbLeft && dist <= sample.widthLeft + kerbWidth) return 'kerb';
      return sample.runoffLeft;
    } else {
      const dist = lateralOffset;
      if (dist <= sample.widthRight) return 'asphalt';
      if (pitSign > 0) {
        const pitExtra = this.getPitEntryExtraWidth(sample.s);
        if (pitExtra > 0 && dist <= sample.widthRight + pitExtra) return 'asphalt';
      }
      if (sample.kerbRight && dist <= sample.widthRight + kerbWidth) return 'kerb';
      return sample.runoffRight;
    }
  }

  /**
   * 횡방향 위치의 3D 볼록 연석 높이 및 프로파일을 샘플링한다.
   * 피트 진입/출구 차선 구간은 아스팔트로 우선 처리해 연석 충돌이 발생하지 않도록 한다.
   */
  public sampleKerbAt(
    sample: TrackSample,
    lateralOffset: number
  ): {
    onKerb: boolean;
    side: 'left' | 'right' | 'none';
    profile: KerbProfile;
    elevation: number;
    u: number;
    lateralSlope: number;
  } {
    const kerbWidth = 1.45;
    const pitSign = this.getPitSideSign();
    const absLat = Math.abs(lateralOffset);
    const isLeft = lateralOffset < 0;
    const trackHalfW = isLeft ? sample.widthLeft : sample.widthRight;
    const hasKerb = isLeft ? sample.kerbLeft : sample.kerbRight;
    const profile = isLeft ? sample.kerbProfileLeft : sample.kerbProfileRight;
    const maxHeight = isLeft ? sample.kerbHeightLeft : sample.kerbHeightRight;

    if (!hasKerb || profile === 'none') {
      return { onKerb: false, side: 'none', profile: 'none', elevation: 0, u: 0, lateralSlope: 0 };
    }

    if ((isLeft && pitSign < 0) || (!isLeft && pitSign > 0)) {
      const pitExtra = this.getPitEntryExtraWidth(sample.s);
      if (pitExtra > 0 && absLat <= trackHalfW + pitExtra) {
        return { onKerb: false, side: 'none', profile: 'none', elevation: 0, u: 0, lateralSlope: 0 };
      }
    }

    if (absLat < trackHalfW || absLat > trackHalfW + kerbWidth) {
      return { onKerb: false, side: 'none', profile: 'none', elevation: 0, u: 0, lateralSlope: 0 };
    }

    const u = Math.max(0, Math.min(1, (absLat - trackHalfW) / kerbWidth));
    const archElev = Math.sin(Math.PI * u) * maxHeight;
    let archDerivU = Math.PI * Math.cos(Math.PI * u) * maxHeight;
    let ridgeElev = 0;
    let ridgeDerivU = 0;
    if (profile === 'high' && u > 0.22 && u < 0.78) {
      const ru = (u - 0.22) / 0.56;
      ridgeElev = Math.sin(Math.PI * ru) * 0.08;
      ridgeDerivU = (Math.PI / 0.56) * Math.cos(Math.PI * ru) * 0.08;
    }
    const elevation = archElev + ridgeElev;
    // 외측(+dist) 기준 기울기이므로 좌측 연석은 부호가 반전됨
    const dhDdist = (archDerivU + ridgeDerivU) / kerbWidth;
    const lateralSlope = isLeft ? -dhDdist : dhDdist;

    return {
      onKerb: true,
      side: isLeft ? 'left' : 'right',
      profile,
      elevation,
      u,
      lateralSlope,
    };
  }

  public getControlPoints(): TrackControlPoint[] {
    return this.definition.trackPoints;
  }
}
