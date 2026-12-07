import * as THREE from 'three';

export type VisualTireCompound = 'soft' | 'medium' | 'hard' | 'intermediate' | 'wet';

const TIRE_COMPOUND_HEX: Record<VisualTireCompound, number> = {
  soft: 0xef4444,
  medium: 0xfacc15,
  hard: 0xf8fafc,
  intermediate: 0x22c55e,
  wet: 0x3b82f6,
};

export interface CarVisuals {
  root: THREE.Group;
  frontLeftPivot: THREE.Group;
  frontRightPivot: THREE.Group;
  wheels: THREE.Mesh[];
  setLivery: (primaryHex: string, secondaryHex: string) => void;
  setDrsOpen: (open: boolean) => void;
  setDamage: (level: number) => void;
  /** 타이어 컴파운드(S/M/H/I/W)에 맞춰 4바퀴 사이드월 컬러 링을 갱신한다. */
  setTireCompound: (compound: VisualTireCompound) => void;
  /** 피트스톱 정차 중 차체 잭업(m) 및 4바퀴 탈거·장착 슬라이드 오프셋(m)을 적용한다. */
  setPitAnimation: (jackLiftM: number, wheelDetachM: number) => void;
  updatePose: (
    x: number,
    y: number,
    z: number,
    yaw: number,
    pitch: number,
    steerAngle: number,
    wheelSpinAngle: number
  ) => void;
}

interface SharedCarGeometries {
  chassis: THREE.BoxGeometry;
  nose: THREE.BoxGeometry;
  frontWing: THREE.BoxGeometry;
  frontEndplate: THREE.BoxGeometry;
  sidepod: THREE.BoxGeometry;
  floor: THREE.BoxGeometry;
  engineCover: THREE.BoxGeometry;
  tcamStem: THREE.BoxGeometry;
  tcamBar: THREE.BoxGeometry;
  helmet: THREE.SphereGeometry;
  halo: THREE.BoxGeometry;
  rearWingTop: THREE.BoxGeometry;
  rearEndplate: THREE.BoxGeometry;
  frontTire: THREE.CylinderGeometry;
  frontRim: THREE.CylinderGeometry;
  frontSidewall: THREE.CylinderGeometry;
  rearTire: THREE.CylinderGeometry;
  rearRim: THREE.CylinderGeometry;
  rearSidewall: THREE.CylinderGeometry;
}

let cachedGeos: SharedCarGeometries | null = null;

function getSharedCarGeometries(): SharedCarGeometries {
  if (cachedGeos) return cachedGeos;

  const frontTire = new THREE.CylinderGeometry(0.34, 0.34, 0.34, 12);
  frontTire.rotateZ(Math.PI / 2);
  const frontRim = new THREE.CylinderGeometry(0.34 * 0.55, 0.34 * 0.55, 0.36, 8);
  frontRim.rotateZ(Math.PI / 2);
  const frontSidewall = new THREE.CylinderGeometry(0.34 * 0.78, 0.34 * 0.78, 0.352, 12);
  frontSidewall.rotateZ(Math.PI / 2);

  const rearTire = new THREE.CylinderGeometry(0.36, 0.36, 0.42, 12);
  rearTire.rotateZ(Math.PI / 2);
  const rearRim = new THREE.CylinderGeometry(0.36 * 0.55, 0.36 * 0.55, 0.44, 8);
  rearRim.rotateZ(Math.PI / 2);
  const rearSidewall = new THREE.CylinderGeometry(0.36 * 0.78, 0.36 * 0.78, 0.432, 12);
  rearSidewall.rotateZ(Math.PI / 2);

  cachedGeos = {
    chassis: new THREE.BoxGeometry(0.95, 0.44, 3.3),
    nose: new THREE.BoxGeometry(0.54, 0.28, 1.45),
    frontWing: new THREE.BoxGeometry(2.05, 0.09, 0.56),
    frontEndplate: new THREE.BoxGeometry(0.08, 0.32, 0.62),
    sidepod: new THREE.BoxGeometry(0.45, 0.36, 1.85),
    floor: new THREE.BoxGeometry(1.78, 0.06, 3.2),
    engineCover: new THREE.BoxGeometry(0.55, 0.42, 1.55),
    tcamStem: new THREE.BoxGeometry(0.14, 0.26, 0.24),
    tcamBar: new THREE.BoxGeometry(0.52, 0.08, 0.16),
    helmet: new THREE.SphereGeometry(0.2, 8, 8),
    halo: new THREE.BoxGeometry(0.56, 0.07, 0.72),
    rearWingTop: new THREE.BoxGeometry(1.5, 0.14, 0.48),
    rearEndplate: new THREE.BoxGeometry(0.07, 0.68, 0.56),
    frontTire,
    frontRim,
    frontSidewall,
    rearTire,
    rearRim,
    rearSidewall,
  };
  return cachedGeos;
}

const sharedCarbonMat = new THREE.MeshLambertMaterial({ color: 0x161920 });
const sharedTireMat = new THREE.MeshLambertMaterial({ color: 0x121316 });
const sharedRimMat = new THREE.MeshLambertMaterial({ color: 0x94a3b8 });
const sharedHelmetMat = new THREE.MeshLambertMaterial({ color: 0xfacc15 });

export function buildCarVisuals(primaryHex: string, secondaryHex: string): CarVisuals {
  const geos = getSharedCarGeometries();
  const root = new THREE.Group();
  root.rotation.order = 'YXZ';

  const primaryMat = new THREE.MeshLambertMaterial({ color: primaryHex });
  const secondaryMat = new THREE.MeshLambertMaterial({ color: secondaryHex });
  const frontWingMat = new THREE.MeshLambertMaterial({ color: secondaryHex });
  const sidewallMat = new THREE.MeshBasicMaterial({ color: TIRE_COMPOUND_HEX.medium });

  // 피트스톱 잭업 애니메이션 시 차체 전체를 일괄 상승시키는 서브 그룹
  const bodyGroup = new THREE.Group();
  root.add(bodyGroup);

  // Main monocoque body (aligned with +Z forward)
  const chassis = new THREE.Mesh(geos.chassis, primaryMat);
  chassis.position.set(0, 0.42, 0.05);
  bodyGroup.add(chassis);

  // Tapered nose cone (+Z)
  const nose = new THREE.Mesh(geos.nose, primaryMat);
  nose.position.set(0, 0.34, 2.15);
  nose.rotation.x = 0.09;
  bodyGroup.add(nose);

  // Front wing assembly (tilts visibly on impact damage)
  const frontWingGroup = new THREE.Group();
  frontWingGroup.position.set(0, 0.16, 2.75);
  const frontWing = new THREE.Mesh(geos.frontWing, frontWingMat);
  const fEndL = new THREE.Mesh(geos.frontEndplate, primaryMat);
  fEndL.position.set(1.02, 0.1, 0);
  const fEndR = new THREE.Mesh(geos.frontEndplate, primaryMat);
  fEndR.position.set(-1.02, 0.1, 0);
  frontWingGroup.add(frontWing, fEndL, fEndR);
  bodyGroup.add(frontWingGroup);

  // Sidepods
  const podL = new THREE.Mesh(geos.sidepod, primaryMat);
  podL.position.set(0.68, 0.38, -0.15);
  const podR = new THREE.Mesh(geos.sidepod, primaryMat);
  podR.position.set(-0.68, 0.38, -0.15);
  bodyGroup.add(podL, podR);

  // Floor plank
  const floor = new THREE.Mesh(geos.floor, sharedCarbonMat);
  floor.position.set(0, 0.16, -0.15);
  bodyGroup.add(floor);

  // Engine cover & shark fin
  const engineCover = new THREE.Mesh(geos.engineCover, secondaryMat);
  engineCover.position.set(0, 0.72, -0.85);
  bodyGroup.add(engineCover);

  // Airbox / T-cam pod
  const tcamStem = new THREE.Mesh(geos.tcamStem, sharedCarbonMat);
  tcamStem.position.set(0, 1.08, -0.25);
  const tcamBar = new THREE.Mesh(geos.tcamBar, primaryMat);
  tcamBar.position.set(0, 1.22, -0.25);
  bodyGroup.add(tcamStem, tcamBar);

  // Driver helmet & Halo
  const helmet = new THREE.Mesh(geos.helmet, sharedHelmetMat);
  helmet.position.set(0, 0.76, 0.15);
  const halo = new THREE.Mesh(geos.halo, sharedCarbonMat);
  halo.position.set(0, 0.87, 0.32);
  bodyGroup.add(helmet, halo);

  // Rear wing + DRS flap
  const rearWingFlap = new THREE.Mesh(geos.rearWingTop, secondaryMat);
  rearWingFlap.position.set(0, 0.98, -2.15);
  const rEndL = new THREE.Mesh(geos.rearEndplate, primaryMat);
  rEndL.position.set(0.75, 0.72, -2.15);
  const rEndR = new THREE.Mesh(geos.rearEndplate, primaryMat);
  rEndR.position.set(-0.75, 0.72, -2.15);
  bodyGroup.add(rearWingFlap, rEndL, rEndR);

  const makeWheel = (isFront: boolean): THREE.Mesh => {
    const wheel = new THREE.Mesh(isFront ? geos.frontTire : geos.rearTire, sharedTireMat);
    const sidewall = new THREE.Mesh(
      isFront ? geos.frontSidewall : geos.rearSidewall,
      sidewallMat
    );
    const rim = new THREE.Mesh(isFront ? geos.frontRim : geos.rearRim, sharedRimMat);
    wheel.add(sidewall, rim);
    return wheel;
  };

  const wheels: THREE.Mesh[] = [];

  const frontLeftPivot = new THREE.Group();
  frontLeftPivot.position.set(0.95, 0.34, 1.65);
  const flWheel = makeWheel(true);
  frontLeftPivot.add(flWheel);
  root.add(frontLeftPivot);
  wheels.push(flWheel);

  const frontRightPivot = new THREE.Group();
  frontRightPivot.position.set(-0.95, 0.34, 1.65);
  const frWheel = makeWheel(true);
  frontRightPivot.add(frWheel);
  root.add(frontRightPivot);
  wheels.push(frWheel);

  const rlWheel = makeWheel(false);
  rlWheel.position.set(0.98, 0.36, -1.55);
  const rrWheel = makeWheel(false);
  rrWheel.position.set(-0.98, 0.36, -1.55);
  root.add(rlWheel, rrWheel);
  wheels.push(rlWheel, rrWheel);

  let currentSecondary = new THREE.Color(secondaryHex);
  const damageTint = new THREE.Color(0x334155);

  return {
    root,
    frontLeftPivot,
    frontRightPivot,
    wheels,
    setLivery: (nextPrimaryHex, nextSecondaryHex) => {
      primaryMat.color.set(nextPrimaryHex);
      secondaryMat.color.set(nextSecondaryHex);
      currentSecondary = new THREE.Color(nextSecondaryHex);
      frontWingMat.color.copy(currentSecondary);
    },
    setDrsOpen: (open) => {
      rearWingFlap.rotation.x = open ? -0.45 : 0;
      rearWingFlap.position.y = open ? 1.03 : 0.98;
    },
    setDamage: (level) => {
      const clamped = Math.max(0, Math.min(0.4, level));
      frontWingGroup.rotation.z = clamped * 0.28;
      frontWingGroup.position.y = 0.16 - clamped * 0.06;
      frontWingMat.color.copy(currentSecondary).lerp(damageTint, clamped * 1.4);
    },
    setTireCompound: (compound) => {
      sidewallMat.color.setHex(TIRE_COMPOUND_HEX[compound]);
    },
    setPitAnimation: (jackLiftM, wheelDetachM) => {
      const lift = Math.max(0, jackLiftM);
      const detach = Math.max(0, wheelDetachM);
      bodyGroup.position.y = lift;
      frontLeftPivot.position.set(0.95 + detach, 0.34 + lift * 0.75, 1.65);
      frontRightPivot.position.set(-0.95 - detach, 0.34 + lift * 0.75, 1.65);
      rlWheel.position.set(0.98 + detach, 0.36 + lift * 0.75, -1.55);
      rrWheel.position.set(-0.98 - detach, 0.36 + lift * 0.75, -1.55);
    },
    updatePose: (x, y, z, yaw, pitch, steerAngle, wheelSpinAngle) => {
      root.position.set(x, y, z);
      root.rotation.y = yaw;
      root.rotation.x = -pitch;

      frontLeftPivot.rotation.y = -steerAngle;
      frontRightPivot.rotation.y = -steerAngle;

      for (const w of wheels) {
        w.rotation.x = wheelSpinAngle;
      }
    },
  };
}
