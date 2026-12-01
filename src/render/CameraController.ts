import * as THREE from 'three';
import type { CarState } from '../physics/CarPhysics';

export type CameraMode = 'CHASE' | 'TCAM' | 'TOP';

const MODE_ORDER: CameraMode[] = ['CHASE', 'TCAM', 'TOP'];

export class CameraController {
  public mode: CameraMode = 'CHASE';
  private readonly currentPos = new THREE.Vector3();
  private readonly currentLook = new THREE.Vector3();
  private initialized = false;

  public cycleMode(): CameraMode {
    const idx = MODE_ORDER.indexOf(this.mode);
    this.mode = MODE_ORDER[(idx + 1) % MODE_ORDER.length];
    this.initialized = false;
    return this.mode;
  }

  public update(camera: THREE.PerspectiveCamera, car: CarState, dt: number): void {
    const forwardX = Math.sin(car.yaw);
    const forwardZ = Math.cos(car.yaw);
    const rightX = -Math.cos(car.yaw);
    const rightZ = Math.sin(car.yaw);
    const speedRatio = Math.min(1, car.speedMps / 90);

    const desiredPos = new THREE.Vector3();
    const desiredLook = new THREE.Vector3();
    let targetFov = 62;

    if (this.mode === 'CHASE') {
      const distBack = 7.4 + speedRatio * 1.4;
      const height = 2.95 + speedRatio * 0.35;
      const lagOffset = car.steerAngle * 1.1;

      desiredPos.set(
        car.x - forwardX * distBack + rightX * lagOffset,
        car.y + height,
        car.z - forwardZ * distBack + rightZ * lagOffset
      );
      desiredLook.set(
        car.x + forwardX * 14,
        car.y + 1.1,
        car.z + forwardZ * 14
      );
      targetFov = 60 + speedRatio * 14;
    } else if (this.mode === 'TCAM') {
      // Mounted at T-cam roll hoop looking over halo and nose cone
      desiredPos.set(
        car.x - forwardX * 0.25,
        car.y + 1.38,
        car.z - forwardZ * 0.25
      );
      desiredLook.set(
        car.x + forwardX * 26,
        car.y + 0.82 - Math.sin(car.pitch) * 6,
        car.z + forwardZ * 26
      );
      targetFov = 72 + speedRatio * 8;
    } else {
      // TOP VIEW: elevated overhead tracking with slight forward lead
      const height = 44 + speedRatio * 24;
      const lead = 8 + speedRatio * 14;
      desiredPos.set(
        car.x + forwardX * lead,
        car.y + height,
        car.z + forwardZ * lead + 6
      );
      desiredLook.set(
        car.x + forwardX * lead,
        car.y,
        car.z + forwardZ * lead
      );
      targetFov = 54;
    }

    if (!this.initialized || this.mode === 'TCAM') {
      this.currentPos.copy(desiredPos);
      this.currentLook.copy(desiredLook);
      this.initialized = true;
    } else {
      const posLerp = 1 - Math.exp(-10 * dt);
      const lookLerp = 1 - Math.exp(-14 * dt);
      this.currentPos.lerp(desiredPos, posLerp);
      this.currentLook.lerp(desiredLook, lookLerp);
    }

    camera.position.copy(this.currentPos);
    camera.lookAt(this.currentLook);
    if (Math.abs(camera.fov - targetFov) > 0.05) {
      camera.fov += (targetFov - camera.fov) * Math.min(1, dt * 8);
      camera.updateProjectionMatrix();
    }
  }
}
