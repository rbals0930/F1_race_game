import type { DecodedCarPose, DecodedPoseSnapshot } from './Protocol';

interface TimedSnapshot {
  receivedAtMs: number;
  snapshot: DecodedPoseSnapshot;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerpAngle(a: number, b: number, t: number): number {
  let diff = b - a;
  while (diff > Math.PI) diff -= Math.PI * 2;
  while (diff < -Math.PI) diff += Math.PI * 2;
  return a + diff * t;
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
 * 20Hz(50ms)로 도착하는 방장 스냅샷을 약 85ms 보간 버퍼로 부드럽게 연결해
 * 네트워크 지터가 있어도 60fps~120fps에서 끊김 없는 레이싱 화면을 제공한다.
 */
export class GuestInterpolator {
  private readonly buffer: TimedSnapshot[] = [];
  private readonly interpolationDelayMs: number;
  private lastSeq = -1;

  constructor(interpolationDelayMs = 85) {
    this.interpolationDelayMs = interpolationDelayMs;
  }

  public reset(): void {
    this.buffer.length = 0;
    this.lastSeq = -1;
  }

  public pushSnapshot(snapshot: DecodedPoseSnapshot, nowMs = performance.now()): void {
    if (snapshot.seq <= this.lastSeq) return;
    this.lastSeq = snapshot.seq;
    this.buffer.push({ receivedAtMs: nowMs, snapshot });
    if (this.buffer.length > 16) {
      this.buffer.shift();
    }
  }

  /** 현재 렌더 시각 기준 보간된 22대 차량 포즈 배열을 반환한다. */
  public sample(nowMs = performance.now()): DecodedCarPose[] | null {
    const len = this.buffer.length;
    if (len === 0) return null;
    if (len === 1) return this.buffer[0].snapshot.cars;

    const renderTimeMs = nowMs - this.interpolationDelayMs;

    // 1. 버퍼보다 이전 시각이면 가장 오래된 스냅샷 사용
    if (renderTimeMs <= this.buffer[0].receivedAtMs) {
      return this.buffer[0].snapshot.cars;
    }

    // 2. renderTimeMs를 감싸는 두 스냅샷 [a, b] 탐색
    for (let i = 0; i < len - 1; i++) {
      const a = this.buffer[i];
      const b = this.buffer[i + 1];
      if (renderTimeMs >= a.receivedAtMs && renderTimeMs <= b.receivedAtMs) {
        const span = Math.max(1, b.receivedAtMs - a.receivedAtMs);
        const t = Math.max(0, Math.min(1, (renderTimeMs - a.receivedAtMs) / span));
        return this.interpolateCars(a.snapshot.cars, b.snapshot.cars, t);
      }
    }

    // 3. 패킷이 잠시 지연된 경우 최신 두 스냅샷으로 최대 80ms 소폭 외삽
    const prev = this.buffer[len - 2];
    const latest = this.buffer[len - 1];
    const span = Math.max(1, latest.receivedAtMs - prev.receivedAtMs);
    const extraMs = Math.min(80, Math.max(0, renderTimeMs - latest.receivedAtMs));
    const t = 1 + extraMs / span;
    return this.interpolateCars(prev.snapshot.cars, latest.snapshot.cars, t);
  }

  private interpolateCars(
    carsA: readonly DecodedCarPose[],
    carsB: readonly DecodedCarPose[],
    t: number
  ): DecodedCarPose[] {
    const count = Math.min(carsA.length, carsB.length);
    const out: DecodedCarPose[] = new Array(count);
    const clampedT = Math.max(0, Math.min(1, t));

    for (let i = 0; i < count; i++) {
      const a = carsA[i];
      const b = carsB[i];
      // 순간이동(리셋/스타트 배치) 감지 시 보간하지 않고 즉시 스냅
      const distSq = (b.x - a.x) * (b.x - a.x) + (b.z - a.z) * (b.z - a.z);
      if (distSq > 400) {
        out[i] = b;
        continue;
      }
      out[i] = {
        x: lerp(a.x, b.x, t),
        y: lerp(a.y, b.y, clampedT),
        z: lerp(a.z, b.z, t),
        yaw: lerpAngle(a.yaw, b.yaw, clampedT),
        pitch: lerp(a.pitch, b.pitch, clampedT),
        roll: lerp(a.roll, b.roll, clampedT),
        bounceY: lerp(a.bounceY, b.bounceY, clampedT),
        steerAngle: lerp(a.steerAngle, b.steerAngle, clampedT),
        wheelSpinAngle: lerpAngle(a.wheelSpinAngle, b.wheelSpinAngle, clampedT),
        speedMps: lerp(a.speedMps, b.speedMps, clampedT),
        rpm: lerp(a.rpm, b.rpm, clampedT),
        trackProgressT: lerpWrap01(a.trackProgressT, b.trackProgressT, clampedT),
        gear: b.gear,
        drsActive: b.drsActive,
        retired: b.retired,
        finished: b.finished,
        throttle: lerp(a.throttle, b.throttle, clampedT),
        brake: lerp(a.brake, b.brake, clampedT),
        frontWingDamage: b.frontWingDamage,
        tireCompound: b.tireCompound,
      };
    }
    return out;
  }
}
