import type { TrackSpline } from '../track/TrackSpline';
import type { DecodedCarPose, DecodedPoseSnapshot } from './Protocol';

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function normalizeAngle(rad: number): number {
  let diff = rad;
  while (diff > Math.PI) diff -= Math.PI * 2;
  while (diff < -Math.PI) diff += Math.PI * 2;
  return diff;
}

function lerpAngle(a: number, b: number, t: number, maxStepRad?: number): number {
  const diff = normalizeAngle(b - a);
  let step = diff * t;
  if (maxStepRad !== undefined && t > 1) {
    const extraAngle = diff * (t - 1);
    const clampedExtra = clamp(extraAngle, -maxStepRad, maxStepRad);
    step = diff + clampedExtra;
  }
  return a + step;
}

function lerpWrap01(a: number, b: number, t: number): number {
  let diff = b - a;
  if (diff > 0.5) diff -= 1;
  if (diff < -0.5) diff += 1;
  let val = a + diff * t;
  if (val < 0) val += 1;
  if (val >= 1) val -= 1;
  return val;
}

interface SmoothCarState {
  valid: boolean;
  prevRawX: number;
  prevRawZ: number;
  prevFinalX: number;
  prevFinalZ: number;
  prevFinalYaw: number;
  errX: number;
  errZ: number;
  errYaw: number;
}

interface SampledSplineFrame {
  px: number;
  pz: number;
  tx: number;
  tz: number;
  rx: number;
  rz: number;
}

function sampleSplineAtT(track: TrackSpline, t: number): SampledSplineFrame | null {
  const samples = track.samples;
  const n = samples.length;
  if (n === 0) return null;
  const normT = ((t % 1) + 1) % 1;
  const fIdx = normT * n;
  const i0 = Math.floor(fIdx) % n;
  const i1 = (i0 + 1) % n;
  const f = fIdx - Math.floor(fIdx);
  const s0 = samples[i0];
  const s1 = samples[i1];
  let tx = s0.tangent.x + (s1.tangent.x - s0.tangent.x) * f;
  let tz = s0.tangent.z + (s1.tangent.z - s0.tangent.z) * f;
  const tLen = Math.hypot(tx, tz) || 1;
  tx /= tLen;
  tz /= tLen;
  let rx = s0.right.x + (s1.right.x - s0.right.x) * f;
  let rz = s0.right.z + (s1.right.z - s0.right.z) * f;
  const rLen = Math.hypot(rx, rz) || 1;
  rx /= rLen;
  rz /= rLen;
  return {
    px: s0.position.x + (s1.position.x - s0.position.x) * f,
    pz: s0.position.z + (s1.position.z - s0.position.z) * f,
    tx,
    tz,
    rx,
    rz,
  };
}

/**
 * 멀티플레이 차량 포즈 보간기 (게스트의 22대 & 호스트의 원격 게스트 공용).
 * - 호스트/게스트 물리 누적 타임스탬프 기준으로 타임라인 재구성
 * - 도착 편차 기반 적응형 지터 버퍼(75~155ms)
 * - 패킷 지연 시 트랙 스플라인 곡선 기반 외삽 (최대 90ms)
 * - 외삽 복귀·패킷 누락 시 120~150ms 시각 오차 지수 감쇠 스무딩
 */
export class GuestInterpolator {
  private readonly buffer: DecodedPoseSnapshot[] = [];
  private readonly outputPool: DecodedCarPose[] = [];
  private readonly smoothStates: SmoothCarState[] = [];
  private readonly minDelayMs: number;
  private readonly maxDelayMs: number;
  private track: TrackSpline | null = null;
  private lastSeq = -1;
  private clockOffsetMs: number | null = null;
  private jitterEmaMs = 0;
  private dynamicDelayMs: number;

  constructor(baseDelayMs = 75) {
    this.minDelayMs = Math.max(60, baseDelayMs);
    this.maxDelayMs = Math.max(155, this.minDelayMs + 80);
    this.dynamicDelayMs = this.minDelayMs;
  }

  public setTrack(track: TrackSpline | null): void {
    this.track = track;
  }

  public reset(): void {
    this.buffer.length = 0;
    this.lastSeq = -1;
    this.clockOffsetMs = null;
    this.jitterEmaMs = 0;
    this.dynamicDelayMs = this.minDelayMs;
    for (const s of this.smoothStates) {
      s.valid = false;
      s.errX = 0;
      s.errZ = 0;
      s.errYaw = 0;
    }
  }

  public pushSnapshot(snapshot: DecodedPoseSnapshot, nowMs = performance.now()): void {
    if (snapshot.seq <= this.lastSeq) return;
    if (this.buffer.length > 0) {
      const prevServerMs = this.buffer[this.buffer.length - 1].serverTimeMs;
      // 방장 재시작 등으로 타임라인이 역전된 경우 버퍼·시계 오프셋 초기화
      if (snapshot.serverTimeMs + 5 < prevServerMs) {
        this.buffer.length = 0;
        this.clockOffsetMs = null;
        this.jitterEmaMs = 0;
        this.dynamicDelayMs = this.minDelayMs;
      }
    }
    this.lastSeq = snapshot.seq;

    const measuredOffset = nowMs - snapshot.serverTimeMs;
    if (this.clockOffsetMs === null || Math.abs(measuredOffset - this.clockOffsetMs) > 500) {
      this.clockOffsetMs = measuredOffset;
    } else {
      // 도착 시각 편차를 측정해 적응형 지터 버퍼 목표 지연을 동적 조절
      const dev = Math.min(120, Math.abs(measuredOffset - this.clockOffsetMs));
      this.jitterEmaMs = this.jitterEmaMs * 0.9 + dev * 0.1;
      const targetDelay = clamp(
        this.minDelayMs + this.jitterEmaMs * 1.8,
        this.minDelayMs,
        this.maxDelayMs
      );
      this.dynamicDelayMs += (targetDelay - this.dynamicDelayMs) * 0.05;
      this.clockOffsetMs = this.clockOffsetMs * 0.96 + measuredOffset * 0.04;
    }

    this.buffer.push(snapshot);
    if (this.buffer.length > 24) {
      this.buffer.shift();
    }
  }

  /** 현재 렌더 시각 기준 타임라인 보간 + 곡선 외삽 + 시각 오차 감쇠를 적용한 포즈 배열을 반환한다. */
  public sample(nowMs = performance.now(), renderDt = 1 / 60): DecodedCarPose[] | null {
    const len = this.buffer.length;
    if (len === 0) return null;
    if (len === 1 || this.clockOffsetMs === null) {
      return this.applyVisualDamping(this.copyCarsToPool(this.buffer[len - 1].cars), renderDt);
    }

    const targetServerMs = nowMs - this.clockOffsetMs - this.dynamicDelayMs;

    // 1. 버퍼 시작 이전 시각이면 가장 오래된 스냅샷 사용
    if (targetServerMs <= this.buffer[0].serverTimeMs) {
      return this.applyVisualDamping(this.copyCarsToPool(this.buffer[0].cars), renderDt);
    }

    // 2. targetServerMs를 감싸는 두 타임스탬프 [a, b] 탐색
    for (let i = 0; i < len - 1; i++) {
      const a = this.buffer[i];
      const b = this.buffer[i + 1];
      if (targetServerMs >= a.serverTimeMs && targetServerMs <= b.serverTimeMs) {
        const span = Math.max(10, b.serverTimeMs - a.serverTimeMs);
        const t = clamp((targetServerMs - a.serverTimeMs) / span, 0, 1);
        return this.applyVisualDamping(this.interpolateCars(a.cars, b.cars, t, 0), renderDt);
      }
    }

    // 3. 패킷 지연 시 최신 두 프레임 + 트랙 곡선을 따라 최대 90ms까지 부드럽게 외삽
    const prev = this.buffer[len - 2];
    const latest = this.buffer[len - 1];
    const span = Math.max(16, latest.serverTimeMs - prev.serverTimeMs);
    const extraMs = clamp(targetServerMs - latest.serverTimeMs, 0, 90);
    const t = 1 + extraMs / span;
    return this.applyVisualDamping(this.interpolateCars(prev.cars, latest.cars, t, span), renderDt);
  }

  private ensurePoolSize(count: number): void {
    while (this.outputPool.length < count) {
      this.outputPool.push({
        x: 0,
        y: 0,
        z: 0,
        yaw: 0,
        pitch: 0,
        roll: 0,
        bounceY: 0,
        steerAngle: 0,
        wheelSpinAngle: 0,
        speedMps: 0,
        rpm: 0,
        trackProgressT: 0,
        gear: 1,
        drsActive: false,
        retired: false,
        finished: false,
        throttle: 0,
        brake: 0,
        frontWingDamage: 0,
        tireCompound: 'medium',
      });
    }
    this.outputPool.length = count;
    while (this.smoothStates.length < count) {
      this.smoothStates.push({
        valid: false,
        prevRawX: 0,
        prevRawZ: 0,
        prevFinalX: 0,
        prevFinalZ: 0,
        prevFinalYaw: 0,
        errX: 0,
        errZ: 0,
        errYaw: 0,
      });
    }
  }

  private copyCarsToPool(src: readonly DecodedCarPose[]): DecodedCarPose[] {
    const count = src.length;
    this.ensurePoolSize(count);
    for (let i = 0; i < count; i++) {
      Object.assign(this.outputPool[i], src[i]);
    }
    return this.outputPool;
  }

  /**
   * 보간/외삽 복귀 시 순간 점프를 감지하면 오차 버퍼에 흡수하고,
   * 매 프레임 지수 감쇠(Math.exp(-12 * dt))로 약 120~150ms에 걸쳐 부드럽게 수렴시킨다.
   */
  private applyVisualDamping(cars: DecodedCarPose[], renderDt: number): DecodedCarPose[] {
    const dt = clamp(Number.isFinite(renderDt) ? renderDt : 1 / 60, 0.004, 0.05);
    const decay = Math.exp(-12 * dt);

    for (let i = 0; i < cars.length; i++) {
      const out = cars[i];
      const sm = this.smoothStates[i];
      if (!sm.valid) {
        sm.valid = true;
        sm.prevRawX = out.x;
        sm.prevRawZ = out.z;
        sm.prevFinalX = out.x;
        sm.prevFinalZ = out.z;
        sm.prevFinalYaw = out.yaw;
        sm.errX = 0;
        sm.errZ = 0;
        sm.errYaw = 0;
        continue;
      }

      const rawJump = Math.hypot(out.x - sm.prevRawX, out.z - sm.prevRawZ);
      const expectedStep = Math.max(0.6, Math.abs(out.speedMps) * dt * 1.9 + 0.55);

      if (rawJump > 18) {
        // 리셋·그리드 정렬·개러지 복귀 같은 큰 텔레포트는 감쇠 없이 즉시 스냅
        sm.errX = 0;
        sm.errZ = 0;
        sm.errYaw = 0;
      } else {
        if (rawJump > expectedStep) {
          sm.errX = clamp(sm.prevFinalX - out.x, -6, 6);
          sm.errZ = clamp(sm.prevFinalZ - out.z, -6, 6);
          sm.errYaw = clamp(normalizeAngle(sm.prevFinalYaw - out.yaw), -0.7, 0.7);
        }
        sm.errX *= decay;
        sm.errZ *= decay;
        sm.errYaw *= decay;
        if (Math.abs(sm.errX) < 0.002) sm.errX = 0;
        if (Math.abs(sm.errZ) < 0.002) sm.errZ = 0;
        if (Math.abs(sm.errYaw) < 0.0005) sm.errYaw = 0;
      }

      sm.prevRawX = out.x;
      sm.prevRawZ = out.z;

      const finalX = out.x + sm.errX;
      const finalZ = out.z + sm.errZ;
      const finalYaw = out.yaw + sm.errYaw;
      out.x = finalX;
      out.z = finalZ;
      out.yaw = finalYaw;

      sm.prevFinalX = finalX;
      sm.prevFinalZ = finalZ;
      sm.prevFinalYaw = finalYaw;
    }

    return cars;
  }

  private tryCurveExtrapolate(
    a: DecodedCarPose,
    b: DecodedCarPose,
    out: DecodedCarPose,
    t: number,
    spanMs: number
  ): boolean {
    if (!this.track || t <= 1 || spanMs <= 0 || b.retired || b.speedMps < 8.0) {
      return false;
    }
    const frameA = sampleSplineAtT(this.track, a.trackProgressT);
    const frameB = sampleSplineAtT(this.track, b.trackProgressT);
    if (!frameA || !frameB) return false;

    const dxA = a.x - frameA.px;
    const dzA = a.z - frameA.pz;
    const latA = dxA * frameA.rx + dzA * frameA.rz;

    const dxB = b.x - frameB.px;
    const dzB = b.z - frameB.pz;
    const latB = dxB * frameB.rx + dzB * frameB.rz;
    const lonB = dxB * frameB.tx + dzB * frameB.tz;

    // 피트레인/개러지/큰 오프트랙 및 스핀 차량은 곡선 외삽 대상에서 제외
    if (Math.abs(latB) > 18 || Math.abs(lonB) > 15) return false;
    const cosAlign = Math.sin(b.yaw) * frameB.tx + Math.cos(b.yaw) * frameB.tz;
    if (cosAlign < 0.5) return false;

    const spanSec = Math.max(0.016, spanMs / 1000);
    const extraSec = (t - 1) * spanSec;
    const latRate = clamp((latB - latA) / spanSec, -8, 8);
    const nextT = b.trackProgressT + (b.speedMps * extraSec) / Math.max(100, this.track.totalLength);
    const nextFrame = sampleSplineAtT(this.track, nextT);
    if (!nextFrame) return false;

    const nextLat = latB + latRate * extraSec * 0.7;
    const relYaw = normalizeAngle(b.yaw - Math.atan2(frameB.tx, frameB.tz));
    out.x = nextFrame.px + nextFrame.rx * nextLat + nextFrame.tx * lonB;
    out.z = nextFrame.pz + nextFrame.rz * nextLat + nextFrame.tz * lonB;
    out.yaw = Math.atan2(nextFrame.tx, nextFrame.tz) + relYaw;
    out.trackProgressT = ((nextT % 1) + 1) % 1;
    return true;
  }

  private interpolateCars(
    carsA: readonly DecodedCarPose[],
    carsB: readonly DecodedCarPose[],
    t: number,
    spanMs: number
  ): DecodedCarPose[] {
    const count = Math.min(carsA.length, carsB.length);
    this.ensurePoolSize(count);
    const clampedT = clamp(t, 0, 1);

    for (let i = 0; i < count; i++) {
      const a = carsA[i];
      const b = carsB[i];
      const out = this.outputPool[i];
      // 순간이동(리셋/스타트 배치) 감지 시 보간하지 않고 즉시 스냅
      const distSq = (b.x - a.x) * (b.x - a.x) + (b.z - a.z) * (b.z - a.z);
      if (distSq > 400) {
        Object.assign(out, b);
        continue;
      }

      if (!this.tryCurveExtrapolate(a, b, out, t, spanMs)) {
        out.x = lerp(a.x, b.x, t);
        out.z = lerp(a.z, b.z, t);
        out.yaw = lerpAngle(a.yaw, b.yaw, t, 0.25);
        out.trackProgressT = lerpWrap01(a.trackProgressT, b.trackProgressT, clampedT);
      }
      out.y = lerp(a.y, b.y, clampedT);
      out.pitch = lerp(a.pitch, b.pitch, clampedT);
      out.roll = lerp(a.roll, b.roll, clampedT);
      out.bounceY = lerp(a.bounceY, b.bounceY, clampedT);
      out.steerAngle = lerp(a.steerAngle, b.steerAngle, clampedT);
      out.wheelSpinAngle = lerpAngle(a.wheelSpinAngle, b.wheelSpinAngle, clampedT);
      out.speedMps = lerp(a.speedMps, b.speedMps, clampedT);
      out.rpm = lerp(a.rpm, b.rpm, clampedT);
      out.gear = b.gear;
      out.drsActive = b.drsActive;
      out.retired = b.retired;
      out.finished = b.finished;
      out.throttle = lerp(a.throttle, b.throttle, clampedT);
      out.brake = lerp(a.brake, b.brake, clampedT);
      out.frontWingDamage = b.frontWingDamage;
      out.tireCompound = b.tireCompound;
    }
    return this.outputPool;
  }
}
