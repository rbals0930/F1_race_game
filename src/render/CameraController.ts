import * as THREE from 'three';

export type CameraMode = 'CHASE' | 'TCAM' | 'TOP';

/** 프레임 보간(`alpha`)이 적용된 카메라 추적 대상 차량 포즈 */
export interface CameraTargetPose {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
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

  public cycleMode(): CameraMode {
    const idx = MODE_ORDER.indexOf(this.mode);
    this.mode = MODE_ORDER[(idx + 1) % MODE_ORDER.length];
    this.initialized = false;
    return this.mode;
  }

  public update(camera: THREE.PerspectiveCamera, car: CameraTargetPose, dt: number): void {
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

      camera.position.set(
        car.x - fwdX * this.smoothDist + rightX * this.smoothSideLag,
        car.y + this.smoothHeight,
        car.z - fwdZ * this.smoothDist + rightZ * this.smoothSideLag
      );
      camera.lookAt(
        car.x + fwdX * 15,
        car.y + 1.05,
        car.z + fwdZ * 15
      );
      targetFov = 60 + speedRatio * 12;
    } else if (this.mode === 'TCAM') {
      const fwdX = Math.sin(car.yaw);
      const fwdZ = Math.cos(car.yaw);
      camera.position.set(
        car.x - fwdX * 0.25,
        car.y + 1.38,
        car.z - fwdZ * 0.25
      );
      camera.lookAt(
        car.x + fwdX * 26,
        car.y + 0.82 - Math.sin(car.pitch) * 6,
        car.z + fwdZ * 26
      );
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
}
