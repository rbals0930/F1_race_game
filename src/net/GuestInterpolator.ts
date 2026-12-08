import type { DecodedCarPose, DecodedPoseSnapshot } from './Protocol';

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerpAngle(a: number, b: number, t: number, maxStepRad?: number): number {
  let diff = b - a;
  while (diff > Math.PI) diff -= Math.PI * 2;
  while (diff < -Math.PI) diff += Math.PI * 2;
  let step = diff * t;
  if (maxStepRad !== undefined && t > 1) {
    const extraAngle = diff * (t - 1);
    const clampedExtra = Math.max(-maxStepRad, Math.min(maxStepRad, extraAngle));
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

/**
 * 게스트(Guest) 전용 22대 포즈 보간기.
 * 패킷 도착 지터에 영향을 받지 않도록 호스트 송신 타임스탬프(serverTimeMs) 기준으로 타임라인을 재구성하고,
 * 출력 배열을 재사용해 60~120fps에서도 GC 스파이크나 순간이동 없이 부드러운 보간을 유지한다.
 */
export class GuestInterpolator {
  private readonly buffer: DecodedPoseSnapshot[] = [];
  private readonly outputPool: DecodedCarPose[] = [];
  private readonly interpolationDelayMs: number;
  private lastSeq = -1;
  private clockOffsetMs: number | null = null;

  constructor(interpolationDelayMs = 65) {
    this.interpolationDelayMs = interpolationDelayMs;
  }

  public reset(): void {
    this.buffer.length = 0;
    this.lastSeq = -1;
    this.clockOffsetMs = null;
  }

  public pushSnapshot(snapshot: DecodedPoseSnapshot, nowMs = performance.now()): void {
    if (snapshot.seq <= this.lastSeq) return;
    if (this.buffer.length > 0) {
      const prevServerMs = this.buffer[this.buffer.length - 1].serverTimeMs;
      // 방장 재시작 등으로 serverTimeMs 타임라인이 역전된 경우 버퍼와 시계 오프셋 초기화
      if (snapshot.serverTimeMs + 5 < prevServerMs) {
        this.buffer.length = 0;
        this.clockOffsetMs = null;
      }
    }
    this.lastSeq = snapshot.seq;

    // 로컬 시각 - 서버 상대 시각 오프셋을 EMA(alpha=0.04)로 추적해 패킷 지터에 흔들리지 않도록 보정
    const measuredOffset = nowMs - snapshot.serverTimeMs;
    if (this.clockOffsetMs === null || Math.abs(measuredOffset - this.clockOffsetMs) > 500) {
      this.clockOffsetMs = measuredOffset;
    } else {
      this.clockOffsetMs = this.clockOffsetMs * 0.96 + measuredOffset * 0.04;
    }

    this.buffer.push(snapshot);
    if (this.buffer.length > 20) {
      this.buffer.shift();
    }
  }

  /** 현재 렌더 시각 기준 호스트 타임라인을 보간해 22대 차량 포즈 배열을 반환한다. */
  public sample(nowMs = performance.now()): DecodedCarPose[] | null {
    const len = this.buffer.length;
    if (len === 0) return null;
    if (len === 1 || this.clockOffsetMs === null) {
      return this.copyCarsToPool(this.buffer[len - 1].cars);
    }

    const targetServerMs = nowMs - this.clockOffsetMs - this.interpolationDelayMs;

    // 1. 버퍼 시작 이전 시각이면 가장 오래된 스냅샷 사용
    if (targetServerMs <= this.buffer[0].serverTimeMs) {
      return this.copyCarsToPool(this.buffer[0].cars);
    }

    // 2. targetServerMs를 감싸는 두 서버 타임스탬프 [a, b] 탐색
    for (let i = 0; i < len - 1; i++) {
      const a = this.buffer[i];
      const b = this.buffer[i + 1];
      if (targetServerMs >= a.serverTimeMs && targetServerMs <= b.serverTimeMs) {
        const span = Math.max(10, b.serverTimeMs - a.serverTimeMs);
        const t = Math.max(0, Math.min(1, (targetServerMs - a.serverTimeMs) / span));
        return this.interpolateCars(a.cars, b.cars, t);
      }
    }

    // 3. 네트워크 일시 지연 시 최신 두 프레임으로 최대 45ms까지만 안정 외삽
    const prev = this.buffer[len - 2];
    const latest = this.buffer[len - 1];
    const span = Math.max(16, latest.serverTimeMs - prev.serverTimeMs);
    const extraMs = Math.min(45, Math.max(0, targetServerMs - latest.serverTimeMs));
    const t = 1 + extraMs / span;
    return this.interpolateCars(prev.cars, latest.cars, t);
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
  }

  private copyCarsToPool(src: readonly DecodedCarPose[]): DecodedCarPose[] {
    const count = src.length;
    this.ensurePoolSize(count);
    for (let i = 0; i < count; i++) {
      Object.assign(this.outputPool[i], src[i]);
    }
    return this.outputPool;
  }

  private interpolateCars(
    carsA: readonly DecodedCarPose[],
    carsB: readonly DecodedCarPose[],
    t: number
  ): DecodedCarPose[] {
    const count = Math.min(carsA.length, carsB.length);
    this.ensurePoolSize(count);
    const clampedT = Math.max(0, Math.min(1, t));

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
      out.x = lerp(a.x, b.x, t);
      out.y = lerp(a.y, b.y, clampedT);
      out.z = lerp(a.z, b.z, t);
      out.yaw = lerpAngle(a.yaw, b.yaw, t, 0.25);
      out.pitch = lerp(a.pitch, b.pitch, clampedT);
      out.roll = lerp(a.roll, b.roll, clampedT);
      out.bounceY = lerp(a.bounceY, b.bounceY, clampedT);
      out.steerAngle = lerp(a.steerAngle, b.steerAngle, clampedT);
      out.wheelSpinAngle = lerpAngle(a.wheelSpinAngle, b.wheelSpinAngle, clampedT);
      out.speedMps = lerp(a.speedMps, b.speedMps, clampedT);
      out.rpm = lerp(a.rpm, b.rpm, clampedT);
      out.trackProgressT = lerpWrap01(a.trackProgressT, b.trackProgressT, clampedT);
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
