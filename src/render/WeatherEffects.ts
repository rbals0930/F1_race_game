import * as THREE from 'three';

export interface WeatherSprayCarPose {
  x: number;
  y: number;
  z: number;
  yaw: number;
  speedMps: number;
  visible: boolean;
}

/** 11개 팀 개러지 지붕 내부에서 빗줄기 렌더링을 차단하기 위한 로컬 좌표 배제 구역 */
export interface GarageRoofExclusionZone {
  originX: number;
  originY: number;
  originZ: number;
  tx: number;
  tz: number;
  rx: number;
  rz: number;
  sMin: number;
  sMax: number;
  latMin: number;
  latMax: number;
  roofHeight: number;
  slopeYPerS: number;
}

export interface WeatherEffectsVisuals {
  group: THREE.Group;
  setGarageRoofExclusion: (zone: GarageRoofExclusionZone | null) => void;
  update: (
    dt: number,
    cameraPos: THREE.Vector3,
    rainIntensity: number,
    wetness: number,
    cars: ReadonlyArray<WeatherSprayCarPose>
  ) => void;
  dispose: () => void;
}

const RAIN_COUNT = 650;
const RAIN_BOX_XZ = 24;
const RAIN_TOP_Y = 21;
const RAIN_BOTTOM_Y = -3;

const SPRAY_COUNT = 450;

function createSprayTexture(): THREE.CanvasTexture | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = 32;
  canvas.height = 32;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const grad = ctx.createRadialGradient(16, 16, 1, 16, 16, 15);
    grad.addColorStop(0, 'rgba(235, 244, 255, 0.72)');
    grad.addColorStop(0.55, 'rgba(203, 213, 225, 0.32)');
    grad.addColorStop(1, 'rgba(203, 213, 225, 0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 32, 32);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

/**
 * 60fps 성능을 유지하는 단일 드로우콜 3D 빗줄기(LineSegments)와
 * 젖은 노면 차량 후륜 물보라(Points 링 버퍼) 파티클 시스템을 생성한다.
 */
export function buildWeatherEffects(): WeatherEffectsVisuals {
  const group = new THREE.Group();

  // 1. 카메라 추종형 3D 빗줄기 (단일 LineSegments)
  const rainOffsets = new Float32Array(RAIN_COUNT * 3);
  const rainPositions = new Float32Array(RAIN_COUNT * 2 * 3);
  for (let i = 0; i < RAIN_COUNT; i++) {
    rainOffsets[i * 3] = (Math.random() - 0.5) * RAIN_BOX_XZ * 2;
    rainOffsets[i * 3 + 1] = RAIN_BOTTOM_Y + Math.random() * (RAIN_TOP_Y - RAIN_BOTTOM_Y);
    rainOffsets[i * 3 + 2] = (Math.random() - 0.5) * RAIN_BOX_XZ * 2;
  }
  const rainGeo = new THREE.BufferGeometry();
  const rainPosAttr = new THREE.BufferAttribute(rainPositions, 3);
  rainPosAttr.setUsage(THREE.DynamicDrawUsage);
  rainGeo.setAttribute('position', rainPosAttr);

  const rainMat = new THREE.LineBasicMaterial({
    color: 0xcbd5e1,
    transparent: true,
    opacity: 0.45,
    depthWrite: false,
  });
  const rainLines = new THREE.LineSegments(rainGeo, rainMat);
  rainLines.frustumCulled = false;
  rainLines.visible = false;
  group.add(rainLines);

  // 2. 젖은 노면 후륜 물보라 (Points 링 버퍼)
  const sprayPos = new Float32Array(SPRAY_COUNT * 3);
  const sprayVel = new Float32Array(SPRAY_COUNT * 3);
  const sprayLife = new Float32Array(SPRAY_COUNT);
  for (let i = 0; i < SPRAY_COUNT; i++) {
    sprayPos[i * 3 + 1] = -9999;
    sprayLife[i] = 0;
  }
  let sprayCursor = 0;
  let sprayEmitAccum = 0;
  let garageExclusion: GarageRoofExclusionZone | null = null;

  const sprayGeo = new THREE.BufferGeometry();
  const sprayPosAttr = new THREE.BufferAttribute(sprayPos, 3);
  sprayPosAttr.setUsage(THREE.DynamicDrawUsage);
  sprayGeo.setAttribute('position', sprayPosAttr);

  const sprayTex = createSprayTexture();
  const sprayMat = new THREE.PointsMaterial({
    color: 0xe2e8f0,
    size: 1.55,
    map: sprayTex ?? undefined,
    transparent: true,
    opacity: 0.42,
    depthWrite: false,
    sizeAttenuation: true,
  });
  const sprayPoints = new THREE.Points(sprayGeo, sprayMat);
  sprayPoints.frustumCulled = false;
  sprayPoints.visible = false;
  group.add(sprayPoints);

  const emitSprayParticle = (
    px: number,
    py: number,
    pz: number,
    vx: number,
    vy: number,
    vz: number,
    life: number
  ): void => {
    const idx = sprayCursor;
    sprayCursor = (sprayCursor + 1) % SPRAY_COUNT;
    sprayPos[idx * 3] = px;
    sprayPos[idx * 3 + 1] = py;
    sprayPos[idx * 3 + 2] = pz;
    sprayVel[idx * 3] = vx;
    sprayVel[idx * 3 + 1] = vy;
    sprayVel[idx * 3 + 2] = vz;
    sprayLife[idx] = life;
  };

  return {
    group,
    setGarageRoofExclusion: (zone) => {
      garageExclusion = zone;
    },
    update: (
      dt: number,
      cameraPos: THREE.Vector3,
      rainIntensity: number,
      wetness: number,
      cars: ReadonlyArray<WeatherSprayCarPose>
    ) => {
      const clampedDt = Math.min(0.05, Math.max(0, dt));
      const rain = Math.max(0, Math.min(1, rainIntensity));
      const wet = Math.max(0, Math.min(1, wetness));

      // 빗줄기 갱신
      if (rain <= 0.01) {
        rainLines.visible = false;
      } else {
        rainLines.visible = true;
        const activeCount = Math.max(60, Math.round(RAIN_COUNT * rain));
        const fallSpeed = 26 + rain * 14;
        const streakLen = 1.05 + rain * 0.75;
        const windX = 2.6 + rain * 1.4;

        for (let i = 0; i < activeCount; i++) {
          let ox = rainOffsets[i * 3] + windX * clampedDt;
          let oy = rainOffsets[i * 3 + 1] - fallSpeed * clampedDt;
          let oz = rainOffsets[i * 3 + 2] + 0.8 * clampedDt;

          if (oy < RAIN_BOTTOM_Y) {
            oy = RAIN_TOP_Y - Math.random() * 1.5;
            ox = (Math.random() - 0.5) * RAIN_BOX_XZ * 2;
            oz = (Math.random() - 0.5) * RAIN_BOX_XZ * 2;
          }
          if (ox > RAIN_BOX_XZ) ox -= RAIN_BOX_XZ * 2;
          if (ox < -RAIN_BOX_XZ) ox += RAIN_BOX_XZ * 2;
          if (oz > RAIN_BOX_XZ) oz -= RAIN_BOX_XZ * 2;
          if (oz < -RAIN_BOX_XZ) oz += RAIN_BOX_XZ * 2;

          rainOffsets[i * 3] = ox;
          rainOffsets[i * 3 + 1] = oy;
          rainOffsets[i * 3 + 2] = oz;

          const wx = cameraPos.x + ox;
          const wy = cameraPos.y + oy;
          const wz = cameraPos.z + oz;
          let occludedByGarage = false;
          if (garageExclusion !== null) {
            const dxG = wx - garageExclusion.originX;
            const dzG = wz - garageExclusion.originZ;
            const along = dxG * garageExclusion.tx + dzG * garageExclusion.tz;
            if (along >= garageExclusion.sMin && along <= garageExclusion.sMax) {
              const right = dxG * garageExclusion.rx + dzG * garageExclusion.rz;
              if (right >= garageExclusion.latMin && right <= garageExclusion.latMax) {
                const localRoofY =
                  garageExclusion.originY +
                  along * garageExclusion.slopeYPerS +
                  garageExclusion.roofHeight;
                if (wy <= localRoofY) {
                  occludedByGarage = true;
                }
              }
            }
          }
          const vBase = i * 6;
          if (occludedByGarage) {
            rainPositions[vBase] = wx;
            rainPositions[vBase + 1] = -9999;
            rainPositions[vBase + 2] = wz;
            rainPositions[vBase + 3] = wx;
            rainPositions[vBase + 4] = -9999;
            rainPositions[vBase + 5] = wz;
          } else {
            rainPositions[vBase] = wx;
            rainPositions[vBase + 1] = wy;
            rainPositions[vBase + 2] = wz;
            rainPositions[vBase + 3] = wx - windX * 0.045;
            rainPositions[vBase + 4] = wy + streakLen;
            rainPositions[vBase + 5] = wz - 0.02;
          }
        }
        rainGeo.setDrawRange(0, activeCount * 2);
        rainPosAttr.needsUpdate = true;
        rainMat.opacity = 0.22 + rain * 0.42;
      }

      // 물보라 파티클 적분 및 젖은 노면 주행 차량 방출
      let anyAlive = false;
      for (let i = 0; i < SPRAY_COUNT; i++) {
        if (sprayLife[i] <= 0) continue;
        sprayLife[i] -= clampedDt;
        if (sprayLife[i] <= 0) {
          sprayPos[i * 3 + 1] = -9999;
          continue;
        }
        anyAlive = true;
        sprayPos[i * 3] += sprayVel[i * 3] * clampedDt;
        sprayPos[i * 3 + 1] += sprayVel[i * 3 + 1] * clampedDt;
        sprayPos[i * 3 + 2] += sprayVel[i * 3 + 2] * clampedDt;
        sprayVel[i * 3] *= Math.max(0, 1 - clampedDt * 2.2);
        sprayVel[i * 3 + 1] -= 4.8 * clampedDt;
        sprayVel[i * 3 + 2] *= Math.max(0, 1 - clampedDt * 2.2);
      }

      if (wet > 0.14 && cars.length > 0) {
        sprayEmitAccum += clampedDt * (35 + wet * 85);
        const emitRounds = Math.min(4, Math.floor(sprayEmitAccum));
        if (emitRounds > 0) {
          sprayEmitAccum -= emitRounds;
          for (let c = 0; c < cars.length; c++) {
            const car = cars[c];
            if (!car.visible || car.speedMps < 14) continue;
            const dx = car.x - cameraPos.x;
            const dz = car.z - cameraPos.z;
            if (dx * dx + dz * dz > 110 * 110) continue;

            const fwdX = Math.sin(car.yaw);
            const fwdZ = Math.cos(car.yaw);
            const rightX = -fwdZ;
            const rightZ = fwdX;
            const speedNorm = Math.min(1, (car.speedMps - 14) / 60);
            if (Math.random() > 0.35 + speedNorm * 0.65) continue;

            const sideSign = Math.random() < 0.5 ? -0.95 : 0.95;
            const px = car.x - fwdX * 2.15 + rightX * sideSign + (Math.random() - 0.5) * 0.3;
            const py = car.y + 0.32 + Math.random() * 0.18;
            const pz = car.z - fwdZ * 2.15 + rightZ * sideSign + (Math.random() - 0.5) * 0.3;
            const backSpeed = 3.5 + speedNorm * 6.5;
            const vx = -fwdX * backSpeed + (Math.random() - 0.5) * 2.4;
            const vy = 1.6 + speedNorm * 2.6 + Math.random() * 1.1;
            const vz = -fwdZ * backSpeed + (Math.random() - 0.5) * 2.4;
            emitSprayParticle(px, py, pz, vx, vy, vz, 0.32 + wet * 0.25);
            anyAlive = true;
          }
        }
      }

      sprayPoints.visible = anyAlive;
      if (anyAlive) {
        sprayMat.opacity = Math.max(0.18, Math.min(0.5, 0.18 + wet * 0.32));
        sprayPosAttr.needsUpdate = true;
      }
    },
    dispose: () => {
      rainGeo.dispose();
      rainMat.dispose();
      sprayGeo.dispose();
      sprayMat.dispose();
      if (sprayTex) sprayTex.dispose();
    },
  };
}
