import * as THREE from 'three';

export type CameraMode = 'CHASE' | 'TCAM' | 'TOP';

/** 프레임 보간(`alpha`)이 적용된 카메라 추적 대상 차량 포즈 */
export interface CameraTargetPose {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  roll?: number;
  bounceY?: number;
  kerbIntensity?: number;
  speedMps: number;
  steerAngle: number;
}

const MODE_ORDER: CameraMode[] = ['CHASE', 'TCAM', 'TOP'];

function normalizeAngle(rad: number): number {
  let a = rad;
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

/**
 * 3종 카메라(3인칭 CHASE / T-CAM / TOP VIEW) 제어기.
 * CHASE 시점은 월드 좌표 직접 lerp 대신 차량 보간 위치를 기준으로 극좌표(각도·거리·높이)만
 * 부드럽게 보간하여 고속 주행 시 차량이 앞뒤로 떨려 보이는 현상을 방지한다.
 */
export class CameraController {
  public mode: CameraMode = 'CHASE';
  private initialized = false;
  private followYaw = 0;
  private smoothDist = 7.2;
  private smoothHeight = 2.85;
  private smoothSideLag = 0;
  private smoothTopHeight = 44;
  private smoothTopLead = 8;
  private garageLastAzimuth = 0.59;
  private exitStartAzimuth = 0.59;
  private exitLocked = false;

  public cycleMode(): CameraMode {
    const idx = MODE_ORDER.indexOf(this.mode);
    this.mode = MODE_ORDER[(idx + 1) % MODE_ORDER.length];
    this.initialized = false;
    return this.mode;
  }

  public update(camera: THREE.PerspectiveCamera, car: CameraTargetPose, dt: number): void {
    this.exitLocked = false;
    const safeDt = Math.max(0.001, Math.min(0.05, dt));
    const speedRatio = Math.min(1, Math.max(0, car.speedMps / 90));
    let targetFov = 62;

    if (this.mode === 'CHASE') {
      const targetDist = 7.2 + speedRatio * 1.15;
      const targetHeight = 2.85 + speedRatio * 0.28;
      const targetSideLag = car.steerAngle * 0.85;

      if (!this.initialized) {
        this.followYaw = car.yaw;
        this.smoothDist = targetDist;
        this.smoothHeight = targetHeight;
        this.smoothSideLag = targetSideLag;
        this.initialized = true;
      } else {
        const yawAlpha = 1 - Math.exp(-8.5 * safeDt);
        const paramAlpha = 1 - Math.exp(-6.5 * safeDt);
        this.followYaw += normalizeAngle(car.yaw - this.followYaw) * yawAlpha;
        this.smoothDist += (targetDist - this.smoothDist) * paramAlpha;
        this.smoothHeight += (targetHeight - this.smoothHeight) * paramAlpha;
        this.smoothSideLag += (targetSideLag - this.smoothSideLag) * paramAlpha;
      }

      const fwdX = Math.sin(this.followYaw);
      const fwdZ = Math.cos(this.followYaw);
      const rightX = -fwdZ;
      const rightZ = fwdX;

      const carBounceY = car.bounceY ?? 0;
      const carRoll = car.roll ?? 0;
      camera.up.set(0, 1, 0);
      camera.position.set(
        car.x - fwdX * this.smoothDist + rightX * this.smoothSideLag,
        car.y + carBounceY * 0.35 + this.smoothHeight,
        car.z - fwdZ * this.smoothDist + rightZ * this.smoothSideLag
      );
      camera.lookAt(
        car.x + fwdX * 15,
        car.y + carBounceY * 0.25 + 1.05,
        car.z + fwdZ * 15
      );
      if (Math.abs(carRoll) > 0.001) {
        camera.rotateZ(carRoll * 0.25);
      }
      targetFov = 60 + speedRatio * 12;
    } else if (this.mode === 'TCAM') {
      const fwdX = Math.sin(car.yaw);
      const fwdZ = Math.cos(car.yaw);
      const carBounceY = car.bounceY ?? 0;
      const carRoll = car.roll ?? 0;
      const kerbInt = car.kerbIntensity ?? 0;
      const shakeTime = typeof performance !== 'undefined' ? performance.now() * 0.055 : 0;
      const vibY = kerbInt > 0.05 ? Math.sin(shakeTime) * 0.014 * kerbInt : 0;
      camera.up.set(0, 1, 0);
      camera.position.set(
        car.x - fwdX * 0.25,
        car.y + carBounceY * 0.65 + vibY + 1.38,
        car.z - fwdZ * 0.25
      );
      camera.lookAt(
        car.x + fwdX * 26,
        car.y + carBounceY * 0.4 + 0.82 - Math.sin(car.pitch) * 6,
        car.z + fwdZ * 26
      );
      if (Math.abs(carRoll) > 0.001) {
        camera.rotateZ(carRoll * 0.55);
      }
      this.initialized = true;
      targetFov = 72 + speedRatio * 8;
    } else {
      // TOP VIEW: 차량 보간 위치 상공에서 속도에 맞춰 고도/전방 오프셋만 부드럽게 확장
      const targetHeight = 44 + speedRatio * 24;
      const targetLead = 8 + speedRatio * 14;
      if (!this.initialized) {
        this.followYaw = car.yaw;
        this.smoothTopHeight = targetHeight;
        this.smoothTopLead = targetLead;
        this.initialized = true;
      } else {
        const yawAlpha = 1 - Math.exp(-7.0 * safeDt);
        const paramAlpha = 1 - Math.exp(-5.0 * safeDt);
        this.followYaw += normalizeAngle(car.yaw - this.followYaw) * yawAlpha;
        this.smoothTopHeight += (targetHeight - this.smoothTopHeight) * paramAlpha;
        this.smoothTopLead += (targetLead - this.smoothTopLead) * paramAlpha;
      }

      const fwdX = Math.sin(this.followYaw);
      const fwdZ = Math.cos(this.followYaw);
      camera.up.set(0, 1, 0);
      camera.position.set(
        car.x + fwdX * this.smoothTopLead,
        car.y + this.smoothTopHeight,
        car.z + fwdZ * this.smoothTopLead + 6
      );
      camera.lookAt(
        car.x + fwdX * this.smoothTopLead,
        car.y,
        car.z + fwdZ * this.smoothTopLead
      );
      targetFov = 54;
    }

    if (Math.abs(camera.fov - targetFov) > 0.05) {
      camera.fov += (targetFov - camera.fov) * Math.min(1, safeDt * 8);
      camera.updateProjectionMatrix();
    }
  }

  /** 피트스톱 정차·타이어 교체 중 차량과 피트 크루가 한눈에 보이는 대각선 중계 뷰로 전환한다. */
  public updatePitStopView(
    camera: THREE.PerspectiveCamera,
    car: CameraTargetPose,
    dt: number,
    serviceProgress01: number
  ): void {
    this.exitLocked = false;
    const safeDt = Math.max(0.001, Math.min(0.05, dt));
    const fwdX = Math.sin(car.yaw);
    const fwdZ = Math.cos(car.yaw);
    const leftX = Math.cos(car.yaw);
    const leftZ = -Math.sin(car.yaw);

    // 작업 진행에 따라 살짝 패닝하는 방송용 피트박스 카메라
    const pan = (serviceProgress01 - 0.5) * 1.4;
    const targetX = car.x + fwdX * (4.8 + pan) + leftX * 4.4;
    const targetY = car.y + 2.35;
    const targetZ = car.z + fwdZ * (4.8 + pan) + leftZ * 4.4;

    const alpha = 1 - Math.exp(-5.5 * safeDt);
    camera.position.x += (targetX - camera.position.x) * alpha;
    camera.position.y += (targetY - camera.position.y) * alpha;
    camera.position.z += (targetZ - camera.position.z) * alpha;
    camera.lookAt(car.x + fwdX * 0.4, car.y + 0.72, car.z + fwdZ * 0.4);

    const targetFov = 54;
    if (Math.abs(camera.fov - targetFov) > 0.05) {
      camera.fov += (targetFov - camera.fov) * Math.min(1, safeDt * 7);
      camera.updateProjectionMatrix();
    }
    this.initialized = false;
  }

  /** 풀 레이스 시간제 퀄리파잉 개러지 대기 중 개러지 내부에 주차된 차량을 대각선 전방에서 비춘다. */
  public updateGarageView(
    camera: THREE.PerspectiveCamera,
    car: CameraTargetPose,
    dt: number,
    elapsedSec: number
  ): void {
    const safeDt = Math.max(0.001, Math.min(0.05, dt));
    const fwdX = Math.sin(car.yaw);
    const fwdZ = Math.cos(car.yaw);
    const leftX = Math.cos(car.yaw);
    const leftZ = -Math.sin(car.yaw);

    // 출차 원테이크 카메라와 동일한 극좌표(방위각·거리·높이)를 사용해 u=0 전환 시 1프레임 오차 없이 이어짐
    const azimuth = 0.59 + Math.sin(elapsedSec * 0.45) * 0.08;
    this.garageLastAzimuth = azimuth;
    this.exitLocked = false;
    const radius = 4.55;
    const height = 1.55;

    const targetX = car.x + (fwdX * Math.cos(azimuth) + leftX * Math.sin(azimuth)) * radius;
    const targetY = car.y + height;
    const targetZ = car.z + (fwdZ * Math.cos(azimuth) + leftZ * Math.sin(azimuth)) * radius;

    const alpha = 1 - Math.exp(-5.0 * safeDt);
    camera.position.x += (targetX - camera.position.x) * alpha;
    camera.position.y += (targetY - camera.position.y) * alpha;
    camera.position.z += (targetZ - camera.position.z) * alpha;
    camera.lookAt(car.x + fwdX * 0.35, car.y + 0.62, car.z + fwdZ * 0.35);

    const targetFov = 48;
    if (Math.abs(camera.fov - targetFov) > 0.05) {
      camera.fov += (targetFov - camera.fov) * Math.min(1, safeDt * 7);
      camera.updateProjectionMatrix();
    }
    this.initialized = false;
  }

  /**
   * 개러지 안에서 차량과 함께 출입구를 빠져나오며 좌측 측면 -> 후방 주행 시점까지
   * 벽 관통이나 컷 전환 없이 매끄럽게 이어지는 원테이크 카메라 무빙을 갱신한다.
   */
  public updateGarageExitView(
    camera: THREE.PerspectiveCamera,
    car: CameraTargetPose,
    _dt: number,
    progress01: number
  ): void {
    if (!this.exitLocked) {
      this.exitStartAzimuth = this.garageLastAzimuth;
      this.exitLocked = true;
    }

    const u = Math.max(0, Math.min(1, progress01));
    const s = u * u * u * (u * (u * 6 - 15) + 10);
    const speedRatio = Math.min(1, Math.max(0, car.speedMps / 90));

    const fwdX = Math.sin(car.yaw);
    const fwdZ = Math.cos(car.yaw);
    const leftX = Math.cos(car.yaw);
    const leftZ = -Math.sin(car.yaw);

    // 개방된 피트 에이프런(좌측 외곽)으로 반시계 공전하며 차량 후방(PI)으로 자연스럽게 진입
    const azimuth = this.exitStartAzimuth + (Math.PI - this.exitStartAzimuth) * s;
    const chaseDist = 7.2 + speedRatio * 1.15;
    const chaseHeight = 2.85 + speedRatio * 0.28;
    const chaseFov = 60 + speedRatio * 12;

    const radius = 4.55 + (chaseDist - 4.55) * s;
    const height = 1.55 + (chaseHeight - 1.55) * s;
    const lookAhead = 0.35 + (15.0 - 0.35) * s;
    const lookY = 0.62 + (1.05 - 0.62) * s;

    let posX = car.x + (fwdX * Math.cos(azimuth) + leftX * Math.sin(azimuth)) * radius;
    let posY = car.y + height;
    let posZ = car.z + (fwdZ * Math.cos(azimuth) + leftZ * Math.sin(azimuth)) * radius;
    let lookX = car.x + fwdX * lookAhead;
    let lookYTarget = car.y + lookY;
    let lookZ = car.z + fwdZ * lookAhead;
    let fov = 48 + (chaseFov - 48) * s;

    const topHeight = 44 + speedRatio * 24;
    const topLead = 8 + speedRatio * 14;

    // TCAM 또는 TOP 모드가 선택된 경우 후반부(0.68~1.0)에서 해당 주행 시점으로 매끄럽게 수렴
    if (this.mode !== 'CHASE' && u > 0.68) {
      const b = Math.max(0, Math.min(1, (u - 0.68) / 0.32));
      const sb = b * b * b * (b * (b * 6 - 15) + 10);
      if (this.mode === 'TCAM') {
        const tx = car.x - fwdX * 0.25;
        const ty = car.y + 1.38;
        const tz = car.z - fwdZ * 0.25;
        const lx = car.x + fwdX * 26;
        const ly = car.y + 0.82 - Math.sin(car.pitch) * 6;
        const lz = car.z + fwdZ * 26;
        const tfov = 72 + speedRatio * 8;
        posX += (tx - posX) * sb;
        posY += (ty - posY) * sb;
        posZ += (tz - posZ) * sb;
        lookX += (lx - lookX) * sb;
        lookYTarget += (ly - lookYTarget) * sb;
        lookZ += (lz - lookZ) * sb;
        fov += (tfov - fov) * sb;
      } else {
        const tx = car.x + fwdX * topLead;
        const ty = car.y + topHeight;
        const tz = car.z + fwdZ * topLead + 6;
        const lx = car.x + fwdX * topLead;
        const ly = car.y;
        const lz = car.z + fwdZ * topLead;
        posX += (tx - posX) * sb;
        posY += (ty - posY) * sb;
        posZ += (tz - posZ) * sb;
        lookX += (lx - lookX) * sb;
        lookYTarget += (ly - lookYTarget) * sb;
        lookZ += (lz - lookZ) * sb;
        fov += (54 - fov) * sb;
      }
    }

    camera.position.set(posX, posY, posZ);
    camera.lookAt(lookX, lookYTarget, lookZ);
    if (Math.abs(camera.fov - fov) > 0.05) {
      camera.fov = fov;
      camera.updateProjectionMatrix();
    }

    // 원테이크 종료 시 일반 주행 카메라(update)가 1프레임 튐 없이 이어받도록 내부 상태 동기화
    this.followYaw = car.yaw;
    this.smoothDist = chaseDist;
    this.smoothHeight = chaseHeight;
    this.smoothSideLag = 0;
    this.smoothTopHeight = topHeight;
    this.smoothTopLead = topLead;
    this.initialized = true;
  }

  /**
   * 퀄리파잉 피트박스 정차 후 크루 안내에 맞춰 개러지 베이로 후진 입차할 때,
   * 차량 후방에서 개방된 피트 에이프런을 돌아 개러지 내부 대기 시점까지 컷 없이 이어지는 역방향 원테이크를 갱신한다.
   */
  public updateGarageReturnView(
    camera: THREE.PerspectiveCamera,
    car: CameraTargetPose,
    dt: number,
    progress01: number
  ): void {
    this.exitLocked = false;
    const safeDt = Math.max(0.001, Math.min(0.05, dt));
    const u = Math.max(0, Math.min(1, progress01));
    const s = u * u * u * (u * (u * 6 - 15) + 10);

    const fwdX = Math.sin(car.yaw);
    const fwdZ = Math.cos(car.yaw);
    const leftX = Math.cos(car.yaw);
    const leftZ = -Math.sin(car.yaw);

    const endAzimuth = 0.59;
    const azimuth = Math.PI + (endAzimuth - Math.PI) * s;
    const radius = 7.2 + (4.55 - 7.2) * s;
    const height = 2.85 + (1.55 - 2.85) * s;
    const lookAhead = 12.0 + (0.35 - 12.0) * s;
    const lookY = 1.0 + (0.62 - 1.0) * s;
    const targetFov = 60 + (48 - 60) * s;

    const targetX = car.x + (fwdX * Math.cos(azimuth) + leftX * Math.sin(azimuth)) * radius;
    const targetY = car.y + height;
    const targetZ = car.z + (fwdZ * Math.cos(azimuth) + leftZ * Math.sin(azimuth)) * radius;

    // 초반부는 TCAM/TOP 등 어떤 시점에서 진입해도 튐이 없도록 지수 보간하고, 후반부는 정확한 개러지 뷰로 수렴
    const blendRate = 6.5 + s * 14.0;
    const alpha = 1 - Math.exp(-blendRate * safeDt);
    camera.position.x += (targetX - camera.position.x) * alpha;
    camera.position.y += (targetY - camera.position.y) * alpha;
    camera.position.z += (targetZ - camera.position.z) * alpha;
    camera.lookAt(car.x + fwdX * lookAhead, car.y + lookY, car.z + fwdZ * lookAhead);

    if (Math.abs(camera.fov - targetFov) > 0.05) {
      camera.fov += (targetFov - camera.fov) * Math.min(1, safeDt * 7);
      camera.updateProjectionMatrix();
    }

    this.garageLastAzimuth = endAzimuth;
    this.initialized = false;
  }
}
