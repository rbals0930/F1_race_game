import * as THREE from 'three';

export type VisualTireCompound = 'soft' | 'medium' | 'hard' | 'intermediate' | 'wet';

const TIRE_COMPOUND_HEX: Record<VisualTireCompound, number> = {
  soft: 0xef4444,
  medium: 0xfacc15,
  hard: 0xf8fafc,
  intermediate: 0x22c55e,
  wet: 0x3b82f6,
};

/** 차량 리버리에 함께 표시할 드라이버·팀 메타 정보 */
export interface CarLiveryMeta {
  driverNumber?: number;
  teamShortName?: string;
  /** 팀 내 2번 드라이버 구분용 형광 옐로우 T-Cam 여부 */
  tCamYellow?: boolean;
  helmetHex?: string;
}

export interface CarVisuals {
  root: THREE.Group;
  frontLeftPivot: THREE.Group;
  frontRightPivot: THREE.Group;
  wheels: THREE.Mesh[];
  setLivery: (primaryHex: string, secondaryHex: string, meta?: CarLiveryMeta) => void;
  setDrsOpen: (open: boolean) => void;
  setDamage: (level: number) => void;
  /** 타이어 컴파운드(S/M/H/I/W)에 맞춰 4바퀴 사이드월 컬러 링을 갱신한다. */
  setTireCompound: (compound: VisualTireCompound) => void;
  /** 피트스톱 정차 중 차체 잭업(m) 및 4바퀴 탈거·장착 슬라이드 오프셋(m)을 적용한다. */
  setPitAnimation: (jackLiftM: number, wheelDetachM: number) => void;
  /** 고스트 모드 활성화 시 차량 전체를 반투명 고스트 재질로 전환한다. */
  setGhostMode: (ghost: boolean) => void;
  /** 브레이크 발열 디스크 및 우천/감속 리어 LED 점멸 등 실시간 주행 시각 효과를 갱신한다. */
  setTelemetryVisuals: (brake: number, speedMps: number, wetness: number, timeSec: number) => void;
  updatePose: (
    x: number,
    y: number,
    z: number,
    yaw: number,
    pitch: number,
    steerAngle: number,
    wheelSpinAngle: number,
    roll?: number
  ) => void;
}

interface HullStation {
  z: number;
  yBot: number;
  yMid: number;
  yTop: number;
  halfWBot: number;
  halfWMid: number;
  halfWTop: number;
}

interface SidepodStation {
  z: number;
  yBot: number;
  yMid: number;
  yTop: number;
  innerX: number;
  outerXBot: number;
  outerXMid: number;
  outerXTop: number;
}

interface SharedCarGeometries {
  monocoque: THREE.BufferGeometry;
  noseStripe: THREE.BufferGeometry;
  cockpitTub: THREE.BufferGeometry;
  cockpitRim: THREE.BufferGeometry;
  steeringWheel: THREE.BufferGeometry;
  floor: THREE.BufferGeometry;
  bargeboardOuter: THREE.BufferGeometry;
  bargeboardInner: THREE.BufferGeometry;
  diffuserChannel: THREE.BufferGeometry;
  rearCrashStructure: THREE.BufferGeometry;
  rearLightLed: THREE.BufferGeometry;
  sidepodLeft: THREE.BufferGeometry;
  sidepodRight: THREE.BufferGeometry;
  sidepodInlet: THREE.BufferGeometry;
  sidepodAccentLeft: THREE.BufferGeometry;
  sidepodAccentRight: THREE.BufferGeometry;
  coolingLouver: THREE.BufferGeometry;
  engineCover: THREE.BufferGeometry;
  sharkFin: THREE.BufferGeometry;
  airboxInlet: THREE.BufferGeometry;
  tcamStem: THREE.BufferGeometry;
  tcamBar: THREE.BufferGeometry;
  haloArch: THREE.BufferGeometry;
  haloPillar: THREE.BufferGeometry;
  mirrorArm: THREE.BufferGeometry;
  mirrorHousing: THREE.BufferGeometry;
  helmetDome: THREE.BufferGeometry;
  helmetVisor: THREE.BufferGeometry;
  frontWingMain: THREE.BufferGeometry;
  frontWingMid: THREE.BufferGeometry;
  frontWingFlap: THREE.BufferGeometry;
  frontEndplate: THREE.BufferGeometry;
  frontDiveplane: THREE.BufferGeometry;
  frontWingPillar: THREE.BufferGeometry;
  rearBeamWing: THREE.BufferGeometry;
  rearWingMain: THREE.BufferGeometry;
  rearWingFlap: THREE.BufferGeometry;
  rearEndplate: THREE.BufferGeometry;
  swanNeckPillar: THREE.BufferGeometry;
  drsActuatorPod: THREE.BufferGeometry;
  wishboneArm: THREE.BufferGeometry;
  brakeDisc: THREE.BufferGeometry;
  brakeCaliper: THREE.BufferGeometry;
  brakeDuct: THREE.BufferGeometry;
  noseDecalPlane: THREE.BufferGeometry;
  sideDecalPlane: THREE.BufferGeometry;
  frontTire: THREE.BufferGeometry;
  frontRimBarrel: THREE.BufferGeometry;
  frontSpoke: THREE.BufferGeometry;
  frontHubNut: THREE.BufferGeometry;
  frontSidewall: THREE.BufferGeometry;
  rearTire: THREE.BufferGeometry;
  rearRimBarrel: THREE.BufferGeometry;
  rearSpoke: THREE.BufferGeometry;
  rearHubNut: THREE.BufferGeometry;
  rearSidewall: THREE.BufferGeometry;
}

let cachedGeos: SharedCarGeometries | null = null;
let cachedCarbonTex: THREE.CanvasTexture | null = null;
let cachedSidewallTex: THREE.CanvasTexture | null = null;

/** 절차적 카본 파이버 직조 패턴 텍스처를 1회 생성해 모든 차량이 공유한다. */
function getCarbonWeaveTexture(): THREE.CanvasTexture | null {
  if (typeof document === 'undefined') return null;
  if (cachedCarbonTex) return cachedCarbonTex;

  const canvas = document.createElement('canvas');
  canvas.width = 64;
  canvas.height = 64;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#151820';
    ctx.fillRect(0, 0, 64, 64);
    for (let y = 0; y < 64; y += 8) {
      for (let x = 0; x < 64; x += 8) {
        const diag = ((x + y) / 8) % 2 === 0;
        ctx.fillStyle = diag ? '#222733' : '#11141a';
        ctx.fillRect(x, y, 7, 3);
        ctx.fillStyle = diag ? '#191d26' : '#262c3a';
        ctx.fillRect(x + 1, y + 4, 6, 3);
      }
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(8, 8);
  cachedCarbonTex = tex;
  return tex;
}

/** 피렐리 스타일 타이어 사이드월 컴파운드 아크 텍스처를 1회 생성해 공유한다. */
function getTireSidewallTexture(): THREE.CanvasTexture | null {
  if (typeof document === 'undefined') return null;
  if (cachedSidewallTex) return cachedSidewallTex;

  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 32;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.clearRect(0, 0, 256, 32);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(10, 4, 96, 24);
    ctx.fillRect(138, 4, 96, 24);
    ctx.fillRect(114, 10, 16, 12);
    ctx.fillRect(242, 10, 12, 12);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  cachedSidewallTex = tex;
  return tex;
}

/**
 * 2D 측면 프로파일 (zCoord -> Shape.x, yCoord -> Shape.y)을 폭 width만큼 좌우 대칭 돌출해
 * +Z 전방, +Y 상단 규약에 맞춘 지오메트리를 생성한다. (얇은 핀·엔드플레이트용)
 */
function extrudeSideProfile(
  points: readonly [number, number][],
  width: number,
  bevelSize = 0.008
): THREE.BufferGeometry {
  const shape = new THREE.Shape();
  shape.moveTo(points[0][0], points[0][1]);
  for (let i = 1; i < points.length; i++) {
    shape.lineTo(points[i][0], points[i][1]);
  }
  shape.closePath();

  const innerDepth = Math.max(0.012, width - bevelSize * 2);
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: innerDepth,
    bevelEnabled: bevelSize > 0,
    bevelThickness: bevelSize,
    bevelSize,
    bevelSegments: 2,
    curveSegments: 8,
  });
  geo.translate(0, 0, -innerDepth * 0.5);
  geo.rotateY(-Math.PI / 2);
  geo.computeVertexNormals();
  return geo;
}

/**
 * 평면 윤곽 (xCoord -> Shape.x, zCoord -> Shape.y)을 두께 thickness로 수직 돌출해
 * 화살형 프론트 윙과 스컬프티드 플로어 등 탑뷰 곡선을 구현한다.
 */
function extrudeTopProfile(
  pointsXZ: readonly [number, number][],
  thickness: number,
  bevelSize = 0.006
): THREE.BufferGeometry {
  const shape = new THREE.Shape();
  shape.moveTo(pointsXZ[0][0], pointsXZ[0][1]);
  for (let i = 1; i < pointsXZ.length; i++) {
    shape.lineTo(pointsXZ[i][0], pointsXZ[i][1]);
  }
  shape.closePath();

  const innerDepth = Math.max(0.008, thickness - bevelSize * 2);
  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: innerDepth,
    bevelEnabled: bevelSize > 0,
    bevelThickness: bevelSize,
    bevelSize,
    bevelSegments: 2,
    curveSegments: 8,
  });
  // ExtrudeGeometry depth(+Z) -> rotateX(+PI/2) => y ∈ [-innerDepth, 0], Shape.y -> +Z 전방
  geo.rotateX(Math.PI / 2);
  geo.translate(0, innerDepth * 0.5, 0);
  geo.computeVertexNormals();
  return geo;
}

/**
 * z 오름차순 단면 링을 8점 단면 로프팅해 전후/상하 폭이 자유롭게 가늘어지는
 * 좌우 대칭 F1 모노코크·노즈·엔진 커버 곡면 지오메트리를 생성한다.
 */
function buildLoftedHull(stations: readonly HullStation[]): THREE.BufferGeometry {
  const ringPts = 8;
  const positions: number[] = [];
  const indices: number[] = [];

  for (let i = 0; i < stations.length; i++) {
    const s = stations[i];
    const yShoulderBot = s.yBot + (s.yMid - s.yBot) * 0.22;
    const yShoulderTop = s.yTop - (s.yTop - s.yMid) * 0.22;
    const ring: [number, number, number][] = [
      [0, s.yBot, s.z],
      [-s.halfWBot, yShoulderBot, s.z],
      [-s.halfWMid, s.yMid, s.z],
      [-s.halfWTop, yShoulderTop, s.z],
      [0, s.yTop, s.z],
      [s.halfWTop, yShoulderTop, s.z],
      [s.halfWMid, s.yMid, s.z],
      [s.halfWBot, yShoulderBot, s.z],
    ];
    for (const p of ring) {
      positions.push(p[0], p[1], p[2]);
    }
  }

  for (let i = 0; i < stations.length - 1; i++) {
    const r0 = i * ringPts;
    const r1 = (i + 1) * ringPts;
    for (let k = 0; k < ringPts; k++) {
      const next = (k + 1) % ringPts;
      indices.push(r0 + k, r1 + k, r0 + next);
      indices.push(r1 + k, r1 + next, r0 + next);
    }
  }

  // 시작(-Z) 및 끝(+Z) 단면 캡 닫기
  const sFirst = stations[0];
  const firstCenterIdx = positions.length / 3;
  positions.push(0, sFirst.yMid, sFirst.z);
  for (let k = 0; k < ringPts; k++) {
    const next = (k + 1) % ringPts;
    indices.push(firstCenterIdx, next, k);
  }

  const sLast = stations[stations.length - 1];
  const lastBase = (stations.length - 1) * ringPts;
  const lastCenterIdx = positions.length / 3;
  positions.push(0, sLast.yMid, sLast.z);
  for (let k = 0; k < ringPts; k++) {
    const next = (k + 1) % ringPts;
    indices.push(lastCenterIdx, lastBase + k, lastBase + next);
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

/**
 * 좌(+1)/우(-1) 비대칭 코크보틀 곡선을 갖는 사이드포드 로프팅 지오메트리를 생성한다.
 * 항상 동일한 X-Y 링 회전 순서를 유지해 양쪽 외향 법선이 정확히 바깥을 향한다.
 */
function buildSidepodLoftedHull(
  stations: readonly SidepodStation[],
  sideSign: -1 | 1
): THREE.BufferGeometry {
  const ringPts = 8;
  const positions: number[] = [];
  const indices: number[] = [];

  for (let i = 0; i < stations.length; i++) {
    const s = stations[i];
    const minBot = sideSign > 0 ? s.innerX : -s.outerXBot;
    const maxBot = sideSign > 0 ? s.outerXBot : -s.innerX;
    const minMid = sideSign > 0 ? s.innerX : -s.outerXMid;
    const maxMid = sideSign > 0 ? s.outerXMid : -s.innerX;
    const minTop = sideSign > 0 ? s.innerX : -s.outerXTop;
    const maxTop = sideSign > 0 ? s.outerXTop : -s.innerX;

    const cxBot = 0.5 * (minBot + maxBot);
    const cxTop = 0.5 * (minTop + maxTop);
    const yShoulderBot = s.yBot + (s.yMid - s.yBot) * 0.25;
    const yShoulderTop = s.yTop - (s.yTop - s.yMid) * 0.22;

    const ring: [number, number, number][] = [
      [cxBot, s.yBot, s.z],
      [minBot, yShoulderBot, s.z],
      [minMid, s.yMid, s.z],
      [minTop, yShoulderTop, s.z],
      [cxTop, s.yTop, s.z],
      [maxTop, yShoulderTop, s.z],
      [maxMid, s.yMid, s.z],
      [maxBot, yShoulderBot, s.z],
    ];
    for (const p of ring) {
      positions.push(p[0], p[1], p[2]);
    }
  }

  for (let i = 0; i < stations.length - 1; i++) {
    const r0 = i * ringPts;
    const r1 = (i + 1) * ringPts;
    for (let k = 0; k < ringPts; k++) {
      const next = (k + 1) % ringPts;
      indices.push(r0 + k, r1 + k, r0 + next);
      indices.push(r1 + k, r1 + next, r0 + next);
    }
  }

  const sFirst = stations[0];
  const firstCx = sideSign > 0 ? 0.5 * (sFirst.innerX + sFirst.outerXMid) : -0.5 * (sFirst.innerX + sFirst.outerXMid);
  const firstCenterIdx = positions.length / 3;
  positions.push(firstCx, sFirst.yMid, sFirst.z);
  for (let k = 0; k < ringPts; k++) {
    const next = (k + 1) % ringPts;
    indices.push(firstCenterIdx, next, k);
  }

  const sLast = stations[stations.length - 1];
  const lastCx = sideSign > 0 ? 0.5 * (sLast.innerX + sLast.outerXMid) : -0.5 * (sLast.innerX + sLast.outerXMid);
  const lastBase = (stations.length - 1) * ringPts;
  const lastCenterIdx = positions.length / 3;
  positions.push(lastCx, sLast.yMid, sLast.z);
  for (let k = 0; k < ringPts; k++) {
    const next = (k + 1) % ringPts;
    indices.push(lastCenterIdx, lastBase + k, lastBase + next);
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

/** 2026 오픈 스포크 타이어 단면(부드러운 숄더 포함)을 회전 생성한다. */
function buildTireLatheGeometry(radius: number, width: number): THREE.BufferGeometry {
  const halfW = width * 0.5;
  const rInner = radius * 0.56;
  const rShoulder = radius * 0.94;
  const profile = [
    new THREE.Vector2(rInner, -halfW * 0.94),
    new THREE.Vector2(rShoulder, -halfW),
    new THREE.Vector2(radius, -halfW * 0.8),
    new THREE.Vector2(radius, halfW * 0.8),
    new THREE.Vector2(rShoulder, halfW),
    new THREE.Vector2(rInner, halfW * 0.94),
  ];
  const geo = new THREE.LatheGeometry(profile, 22);
  geo.rotateZ(Math.PI / 2);
  geo.computeVertexNormals();
  return geo;
}

function getSharedCarGeometries(): SharedCarGeometries {
  if (cachedGeos) return cachedGeos;

  // 1. 2026 슬림 테이퍼 모노코크 & 노즈 (탑뷰 기준 기어박스·노즈 끝단 모두 날카롭게 수렴)
  const monocoque = buildLoftedHull([
    { z: -1.96, yBot: 0.25, yMid: 0.34, yTop: 0.43, halfWBot: 0.06, halfWMid: 0.085, halfWTop: 0.065 },
    { z: -1.45, yBot: 0.22, yMid: 0.37, yTop: 0.51, halfWBot: 0.13, halfWMid: 0.165, halfWTop: 0.125 },
    { z: -0.78, yBot: 0.2, yMid: 0.43, yTop: 0.65, halfWBot: 0.21, halfWMid: 0.25, halfWTop: 0.195 },
    { z: -0.15, yBot: 0.2, yMid: 0.48, yTop: 0.72, halfWBot: 0.27, halfWMid: 0.32, halfWTop: 0.25 },
    { z: 0.32, yBot: 0.2, yMid: 0.44, yTop: 0.625, halfWBot: 0.275, halfWMid: 0.325, halfWTop: 0.26 },
    { z: 0.92, yBot: 0.21, yMid: 0.42, yTop: 0.615, halfWBot: 0.2, halfWMid: 0.235, halfWTop: 0.19 },
    { z: 1.55, yBot: 0.22, yMid: 0.38, yTop: 0.52, halfWBot: 0.125, halfWMid: 0.145, halfWTop: 0.115 },
    { z: 2.25, yBot: 0.21, yMid: 0.33, yTop: 0.43, halfWBot: 0.095, halfWMid: 0.108, halfWTop: 0.082 },
    { z: 2.78, yBot: 0.185, yMid: 0.255, yTop: 0.315, halfWBot: 0.068, halfWMid: 0.075, halfWTop: 0.056 },
    { z: 3.01, yBot: 0.18, yMid: 0.215, yTop: 0.245, halfWBot: 0.028, halfWMid: 0.036, halfWTop: 0.024 },
  ]);

  // 노즈 테이퍼를 그대로 따르는 투톤 레이싱 스트라이프
  const noseStripe = buildLoftedHull([
    { z: 0.94, yBot: 0.605, yMid: 0.62, yTop: 0.633, halfWBot: 0.115, halfWMid: 0.12, halfWTop: 0.1 },
    { z: 1.56, yBot: 0.51, yMid: 0.525, yTop: 0.538, halfWBot: 0.078, halfWMid: 0.082, halfWTop: 0.068 },
    { z: 2.26, yBot: 0.42, yMid: 0.435, yTop: 0.448, halfWBot: 0.056, halfWMid: 0.06, halfWTop: 0.048 },
    { z: 2.94, yBot: 0.25, yMid: 0.264, yTop: 0.275, halfWBot: 0.026, halfWMid: 0.03, halfWTop: 0.022 },
  ]);

  // 2. 코크보틀(Coke-bottle) S-커브 + 언더컷 + 다운워시 사이드포드
  const sidepodStations: SidepodStation[] = [
    { z: -1.62, yBot: 0.2, yMid: 0.26, yTop: 0.32, innerX: 0.09, outerXBot: 0.13, outerXMid: 0.155, outerXTop: 0.125 },
    { z: -1.12, yBot: 0.19, yMid: 0.28, yTop: 0.36, innerX: 0.14, outerXBot: 0.25, outerXMid: 0.29, outerXTop: 0.23 },
    { z: -0.58, yBot: 0.2, yMid: 0.34, yTop: 0.46, innerX: 0.18, outerXBot: 0.44, outerXMid: 0.52, outerXTop: 0.42 },
    { z: -0.05, yBot: 0.21, yMid: 0.39, yTop: 0.54, innerX: 0.22, outerXBot: 0.61, outerXMid: 0.69, outerXTop: 0.58 },
    { z: 0.42, yBot: 0.26, yMid: 0.43, yTop: 0.58, innerX: 0.24, outerXBot: 0.63, outerXMid: 0.72, outerXTop: 0.61 },
    { z: 0.7, yBot: 0.35, yMid: 0.46, yTop: 0.56, innerX: 0.22, outerXBot: 0.52, outerXMid: 0.6, outerXTop: 0.54 },
    { z: 0.8, yBot: 0.44, yMid: 0.51, yTop: 0.555, innerX: 0.21, outerXBot: 0.44, outerXMid: 0.48, outerXTop: 0.46 },
  ];
  const sidepodLeft = buildSidepodLoftedHull(sidepodStations, 1);
  const sidepodRight = buildSidepodLoftedHull(sidepodStations, -1);

  // 사이드포드 측면 코크보틀 곡선을 따라가는 악센트 리본
  const accentStations: SidepodStation[] = [
    { z: -1.42, yBot: 0.29, yMid: 0.31, yTop: 0.33, innerX: 0.18, outerXBot: 0.22, outerXMid: 0.235, outerXTop: 0.22 },
    { z: -0.78, yBot: 0.37, yMid: 0.395, yTop: 0.42, innerX: 0.37, outerXBot: 0.43, outerXMid: 0.445, outerXTop: 0.43 },
    { z: -0.1, yBot: 0.45, yMid: 0.475, yTop: 0.5, innerX: 0.59, outerXBot: 0.65, outerXMid: 0.675, outerXTop: 0.65 },
    { z: 0.46, yBot: 0.47, yMid: 0.495, yTop: 0.52, innerX: 0.62, outerXBot: 0.69, outerXMid: 0.715, outerXTop: 0.69 },
    { z: 0.72, yBot: 0.45, yMid: 0.475, yTop: 0.5, innerX: 0.51, outerXBot: 0.58, outerXMid: 0.605, outerXTop: 0.58 },
  ];
  const sidepodAccentLeft = buildSidepodLoftedHull(accentStations, 1);
  const sidepodAccentRight = buildSidepodLoftedHull(accentStations, -1);

  // 3. 물방울형(Teardrop) 테이퍼 엔진 커버 & 슬림 샤크핀
  const engineCover = buildLoftedHull([
    { z: -1.78, yBot: 0.36, yMid: 0.43, yTop: 0.5, halfWBot: 0.065, halfWMid: 0.055, halfWTop: 0.032 },
    { z: -1.25, yBot: 0.43, yMid: 0.57, yTop: 0.71, halfWBot: 0.135, halfWMid: 0.115, halfWTop: 0.068 },
    { z: -0.68, yBot: 0.47, yMid: 0.66, yTop: 0.86, halfWBot: 0.21, halfWMid: 0.175, halfWTop: 0.115 },
    { z: -0.24, yBot: 0.5, yMid: 0.73, yTop: 0.955, halfWBot: 0.235, halfWMid: 0.195, halfWTop: 0.138 },
    { z: -0.1, yBot: 0.62, yMid: 0.78, yTop: 0.92, halfWBot: 0.17, halfWMid: 0.155, halfWTop: 0.115 },
  ]);

  const sharkFin = extrudeSideProfile(
    [
      [-1.74, 0.48],
      [-0.45, 0.87],
      [-0.45, 0.985],
      [-1.3, 0.83],
      [-1.78, 0.62],
    ],
    0.032,
    0.003
  );

  // 4. 스컬프티드 카본 플로어 (탑뷰 기준 바지보드 날개 · 리어 타이어 컷아웃 · 디퓨저 꼬리 구현)
  const floor = extrudeTopProfile(
    [
      [-0.22, 1.38], // 전방 스플리터 팁 우측
      [-0.78, 1.12], // 우측 인워시 바지보드 코너
      [-0.84, 0.58], // 플로어 엣지 전단
      [-0.82, -0.78], // 플로어 엣지 후단
      [-0.56, -1.04], // 리어 타이어 앞 컷아웃
      [-0.52, -1.94], // 디퓨저 우측
      [0.52, -1.94], // 디퓨저 좌측
      [0.56, -1.04], // 리어 타이어 앞 컷아웃 좌측
      [0.82, -0.78],
      [0.84, 0.58],
      [0.78, 1.12],
      [0.22, 1.38],
    ],
    0.042,
    0.005
  );

  // 5. 2026 좁아진 3단 화살형(Swept-back) 프론트 윙 & 액티브 에어로 플랩
  const frontWingMain = extrudeTopProfile(
    [
      [-0.91, -0.22],
      [-0.26, -0.1],
      [0.0, -0.08],
      [0.26, -0.1],
      [0.91, -0.22],
      [0.91, 0.04],
      [0.24, 0.22],
      [0.0, 0.25],
      [-0.24, 0.22],
      [-0.91, 0.04],
    ],
    0.036,
    0.004
  );

  const frontWingMid = extrudeTopProfile(
    [
      [-0.88, -0.18],
      [-0.2, -0.06],
      [0.0, -0.04],
      [0.2, -0.06],
      [0.88, -0.18],
      [0.88, -0.01],
      [0.2, 0.12],
      [0.0, 0.14],
      [-0.2, 0.12],
      [-0.88, -0.01],
    ],
    0.028,
    0.004
  );

  const frontWingFlap = extrudeTopProfile(
    [
      [-0.86, -0.16],
      [-0.18, -0.07],
      [0.0, -0.05],
      [0.18, -0.07],
      [0.86, -0.16],
      [0.86, -0.01],
      [0.18, 0.09],
      [0.0, 0.1],
      [-0.18, 0.09],
      [-0.86, -0.01],
    ],
    0.024,
    0.003
  );

  const frontEndplate = extrudeSideProfile(
    [
      [-0.28, 0.0],
      [0.14, 0.0],
      [0.11, 0.18],
      [-0.04, 0.29],
      [-0.26, 0.3],
    ],
    0.042,
    0.004
  );
  const frontDiveplane = new THREE.BoxGeometry(0.11, 0.02, 0.26);
  const frontWingPillar = new THREE.BoxGeometry(0.036, 0.15, 0.22);

  // 6. 2026 액티브 에어로 리어 윙 + 테이퍼 엔드플레이트 + 스완넥 필러
  const rearBeamWing = extrudeTopProfile(
    [
      [-0.5, -0.12],
      [0.0, -0.08],
      [0.5, -0.12],
      [0.5, 0.08],
      [0.0, 0.12],
      [-0.5, 0.08],
    ],
    0.034,
    0.004
  );
  const rearWingMain = extrudeTopProfile(
    [
      [-0.68, -0.15],
      [0.0, -0.11],
      [0.68, -0.15],
      [0.68, 0.1],
      [0.0, 0.15],
      [-0.68, 0.1],
    ],
    0.044,
    0.005
  );
  const rearWingFlap = extrudeTopProfile(
    [
      [-0.66, -0.12],
      [0.0, -0.09],
      [0.66, -0.12],
      [0.66, 0.09],
      [0.0, 0.12],
      [-0.66, 0.09],
    ],
    0.034,
    0.004
  );
  const rearEndplate = extrudeSideProfile(
    [
      [-0.25, 0.0],
      [0.18, 0.0],
      [0.24, 0.56],
      [0.16, 0.72],
      [-0.26, 0.72],
    ],
    0.044,
    0.005
  );
  const swanNeckPillar = extrudeSideProfile(
    [
      [-0.08, 0.0],
      [0.06, 0.0],
      [0.15, 0.44],
      [-0.02, 0.56],
      [-0.12, 0.48],
    ],
    0.036,
    0.003
  );

  // 7. 곡면 튜브형 티타늄 헤일로
  const haloCurve = new THREE.CatmullRomCurve3([
    new THREE.Vector3(0.28, 0.67, -0.06),
    new THREE.Vector3(0.29, 0.75, 0.25),
    new THREE.Vector3(0.19, 0.8, 0.53),
    new THREE.Vector3(0, 0.81, 0.65),
    new THREE.Vector3(-0.19, 0.8, 0.53),
    new THREE.Vector3(-0.29, 0.75, 0.25),
    new THREE.Vector3(-0.28, 0.67, -0.06),
  ]);
  const haloArch = new THREE.TubeGeometry(haloCurve, 26, 0.03, 8, false);
  const haloPillar = new THREE.CylinderGeometry(0.022, 0.028, 0.25, 8);

  // 8. 2026 인워시 바지보드
  const bargeboardOuter = extrudeSideProfile(
    [
      [-0.22, 0.0],
      [0.24, 0.0],
      [0.16, 0.28],
      [-0.18, 0.22],
    ],
    0.024,
    0.002
  );
  const bargeboardInner = extrudeSideProfile(
    [
      [-0.16, 0.0],
      [0.18, 0.0],
      [0.11, 0.21],
      [-0.14, 0.16],
    ],
    0.02,
    0.002
  );

  // 9. 2026 오픈 스포크 18인치 휠 (전륜 폭 0.31m, 후륜 폭 0.39m)
  const frontTire = buildTireLatheGeometry(0.34, 0.31);
  const frontRimBarrel = new THREE.CylinderGeometry(0.215, 0.215, 0.24, 18, 1, true);
  frontRimBarrel.rotateZ(Math.PI / 2);
  const frontSpoke = new THREE.BoxGeometry(0.03, 0.39, 0.028);
  const frontHubNut = new THREE.CylinderGeometry(0.045, 0.05, 0.29, 8);
  frontHubNut.rotateZ(Math.PI / 2);
  const frontSidewall = new THREE.CylinderGeometry(0.268, 0.268, 0.314, 20, 1, true);
  frontSidewall.rotateZ(Math.PI / 2);

  const rearTire = buildTireLatheGeometry(0.36, 0.39);
  const rearRimBarrel = new THREE.CylinderGeometry(0.225, 0.225, 0.3, 18, 1, true);
  rearRimBarrel.rotateZ(Math.PI / 2);
  const rearSpoke = new THREE.BoxGeometry(0.032, 0.41, 0.03);
  const rearHubNut = new THREE.CylinderGeometry(0.048, 0.054, 0.36, 8);
  rearHubNut.rotateZ(Math.PI / 2);
  const rearSidewall = new THREE.CylinderGeometry(0.284, 0.284, 0.394, 20, 1, true);
  rearSidewall.rotateZ(Math.PI / 2);

  const brakeDisc = new THREE.CylinderGeometry(0.17, 0.17, 0.045, 16);
  brakeDisc.rotateZ(Math.PI / 2);

  cachedGeos = {
    monocoque,
    noseStripe,
    cockpitTub: new THREE.BoxGeometry(0.46, 0.2, 0.84),
    cockpitRim: new THREE.BoxGeometry(0.54, 0.06, 0.9),
    steeringWheel: new THREE.BoxGeometry(0.24, 0.13, 0.045),
    floor,
    bargeboardOuter,
    bargeboardInner,
    diffuserChannel: new THREE.BoxGeometry(0.04, 0.2, 0.52),
    rearCrashStructure: new THREE.BoxGeometry(0.13, 0.14, 0.42),
    rearLightLed: new THREE.BoxGeometry(0.075, 0.085, 0.04),
    sidepodLeft,
    sidepodRight,
    sidepodInlet: new THREE.BoxGeometry(0.32, 0.15, 0.11),
    sidepodAccentLeft,
    sidepodAccentRight,
    coolingLouver: new THREE.BoxGeometry(0.17, 0.014, 0.06),
    engineCover,
    sharkFin,
    airboxInlet: new THREE.BoxGeometry(0.21, 0.18, 0.11),
    tcamStem: new THREE.BoxGeometry(0.055, 0.16, 0.14),
    tcamBar: new THREE.BoxGeometry(0.42, 0.048, 0.11),
    haloArch,
    haloPillar,
    mirrorArm: new THREE.BoxGeometry(0.19, 0.022, 0.04),
    mirrorHousing: new THREE.BoxGeometry(0.16, 0.075, 0.1),
    helmetDome: new THREE.SphereGeometry(0.175, 14, 12),
    helmetVisor: new THREE.CylinderGeometry(0.178, 0.178, 0.08, 12, 1, false, -0.95, 1.9),
    frontWingMain,
    frontWingMid,
    frontWingFlap,
    frontEndplate,
    frontDiveplane,
    frontWingPillar,
    rearBeamWing,
    rearWingMain,
    rearWingFlap,
    rearEndplate,
    swanNeckPillar,
    drsActuatorPod: new THREE.BoxGeometry(0.06, 0.068, 0.22),
    wishboneArm: new THREE.BoxGeometry(0.7, 0.02, 0.036),
    brakeDisc,
    brakeCaliper: new THREE.BoxGeometry(0.055, 0.11, 0.09),
    brakeDuct: new THREE.BoxGeometry(0.07, 0.24, 0.26),
    noseDecalPlane: new THREE.PlaneGeometry(0.2, 0.22),
    sideDecalPlane: new THREE.PlaneGeometry(0.74, 0.18),
    frontTire,
    frontRimBarrel,
    frontSpoke,
    frontHubNut,
    frontSidewall,
    rearTire,
    rearRimBarrel,
    rearSpoke,
    rearHubNut,
    rearSidewall,
  };
  return cachedGeos;
}

/** 노즈 상단 드라이버 엔트리 번호 데칼을 그린다. */
function drawNoseNumberCanvas(
  canvas: HTMLCanvasElement,
  driverNumber: number,
  primaryHex: string,
  secondaryHex: string
): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  const pri = new THREE.Color(primaryHex);
  const lum = 0.299 * pri.r + 0.587 * pri.g + 0.114 * pri.b;
  const textCol = lum > 0.58 ? '#0f172a' : '#f8fafc';

  ctx.strokeStyle = secondaryHex;
  ctx.lineWidth = 6;
  ctx.font = '900 84px Inter, system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const label = String(driverNumber);
  ctx.strokeText(label, 64, 66);
  ctx.fillStyle = textCol;
  ctx.fillText(label, 64, 66);
}

/** 샤크핀/엔진커버 측면 팀 약칭·드라이버 번호 배지를 그린다. */
function drawSideBadgeCanvas(
  canvas: HTMLCanvasElement,
  driverNumber: number,
  teamShortName: string,
  secondaryHex: string
): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  ctx.fillStyle = 'rgba(15, 23, 42, 0.72)';
  ctx.fillRect(4, 6, 248, 52);
  ctx.fillStyle = secondaryHex;
  ctx.fillRect(4, 6, 10, 52);

  ctx.fillStyle = '#f8fafc';
  ctx.font = '900 32px Inter, system-ui, sans-serif';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.fillText(`#${driverNumber}`, 22, 33);

  ctx.fillStyle = '#e2e8f0';
  ctx.font = '700 18px Inter, system-ui, sans-serif';
  ctx.textAlign = 'right';
  ctx.fillText(teamShortName.slice(0, 12), 242, 33);
}

export function buildCarVisuals(
  primaryHex: string,
  secondaryHex: string,
  initialMeta?: CarLiveryMeta
): CarVisuals {
  const geos = getSharedCarGeometries();
  const root = new THREE.Group();
  root.rotation.order = 'YXZ';

  const carbonTex = getCarbonWeaveTexture();
  const sidewallTex = getTireSidewallTexture();

  const primaryMat = new THREE.MeshPhysicalMaterial({
    color: primaryHex,
    metalness: 0.34,
    roughness: 0.24,
    clearcoat: 0.88,
    clearcoatRoughness: 0.14,
  });
  const secondaryMat = new THREE.MeshPhysicalMaterial({
    color: secondaryHex,
    metalness: 0.3,
    roughness: 0.26,
    clearcoat: 0.82,
    clearcoatRoughness: 0.16,
  });
  const frontWingMat = new THREE.MeshPhysicalMaterial({
    color: secondaryHex,
    metalness: 0.28,
    roughness: 0.26,
    clearcoat: 0.8,
    clearcoatRoughness: 0.16,
  });
  const carbonMat = new THREE.MeshStandardMaterial({
    color: 0x1e232e,
    map: carbonTex,
    metalness: 0.34,
    roughness: 0.36,
  });
  const darkCockpitMat = new THREE.MeshStandardMaterial({
    color: 0x0b0d12,
    metalness: 0.15,
    roughness: 0.82,
  });
  const titaniumMat = new THREE.MeshStandardMaterial({
    color: 0x334155,
    metalness: 0.72,
    roughness: 0.28,
  });
  const tireMat = new THREE.MeshStandardMaterial({
    color: 0x14161a,
    metalness: 0.05,
    roughness: 0.84,
  });
  const rimMat = new THREE.MeshStandardMaterial({
    color: 0x94a3b8,
    metalness: 0.84,
    roughness: 0.26,
  });
  const leftNutMat = new THREE.MeshStandardMaterial({
    color: 0xef4444,
    metalness: 0.68,
    roughness: 0.25,
  });
  const rightNutMat = new THREE.MeshStandardMaterial({
    color: 0x38bdf8,
    metalness: 0.68,
    roughness: 0.25,
  });
  const sidewallMat = new THREE.MeshBasicMaterial({
    color: TIRE_COMPOUND_HEX.medium,
    map: sidewallTex,
    transparent: Boolean(sidewallTex),
    alphaTest: sidewallTex ? 0.15 : 0,
    side: THREE.DoubleSide,
  });
  const brakeDiscMat = new THREE.MeshStandardMaterial({
    color: 0x334155,
    emissive: 0xff4500,
    emissiveIntensity: 0,
    metalness: 0.65,
    roughness: 0.38,
  });
  const rearLightMat = new THREE.MeshBasicMaterial({
    color: 0x450a0a,
  });
  const tcamBarMat = new THREE.MeshStandardMaterial({
    color: initialMeta?.tCamYellow ? 0xfacc15 : 0x111827,
    metalness: 0.2,
    roughness: 0.35,
  });
  const helmetMat = new THREE.MeshPhysicalMaterial({
    color: initialMeta?.helmetHex ?? 0xfacc15,
    metalness: 0.28,
    roughness: 0.18,
    clearcoat: 0.9,
  });
  const visorMat = new THREE.MeshPhysicalMaterial({
    color: 0x0f172a,
    metalness: 0.92,
    roughness: 0.08,
    clearcoat: 1.0,
  });

  let curDriverNum = initialMeta?.driverNumber ?? 1;
  let curTeamShort = initialMeta?.teamShortName ?? 'APEX GP';

  let noseCanvas: HTMLCanvasElement | null = null;
  let noseTex: THREE.CanvasTexture | null = null;
  let sideCanvas: HTMLCanvasElement | null = null;
  let sideTex: THREE.CanvasTexture | null = null;

  if (typeof document !== 'undefined') {
    noseCanvas = document.createElement('canvas');
    noseCanvas.width = 128;
    noseCanvas.height = 128;
    drawNoseNumberCanvas(noseCanvas, curDriverNum, primaryHex, secondaryHex);
    noseTex = new THREE.CanvasTexture(noseCanvas);

    sideCanvas = document.createElement('canvas');
    sideCanvas.width = 256;
    sideCanvas.height = 64;
    drawSideBadgeCanvas(sideCanvas, curDriverNum, curTeamShort, secondaryHex);
    sideTex = new THREE.CanvasTexture(sideCanvas);
  }

  const noseDecalMat = new THREE.MeshBasicMaterial({
    map: noseTex,
    transparent: true,
    opacity: noseTex ? 1 : 0,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
  });
  const sideDecalMat = new THREE.MeshBasicMaterial({
    map: sideTex,
    transparent: true,
    opacity: sideTex ? 1 : 0,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    side: THREE.DoubleSide,
  });

  const materialRegistry: Array<{
    mat: THREE.Material;
    baseTransparent: boolean;
    baseOpacity: number;
    baseDepthWrite: boolean;
  }> = [
    primaryMat,
    secondaryMat,
    frontWingMat,
    carbonMat,
    darkCockpitMat,
    titaniumMat,
    tireMat,
    rimMat,
    leftNutMat,
    rightNutMat,
    sidewallMat,
    brakeDiscMat,
    rearLightMat,
    tcamBarMat,
    helmetMat,
    visorMat,
    noseDecalMat,
    sideDecalMat,
  ].map((mat) => ({
    mat,
    baseTransparent: mat.transparent,
    baseOpacity: mat.opacity,
    baseDepthWrite: mat.depthWrite,
  }));
  let ghostEnabled = false;

  const bodyGroup = new THREE.Group();
  root.add(bodyGroup);

  // 1. 슬림 테이퍼 모노코크 & 노즈 콘 + 투톤 스트라이프
  const monocoque = new THREE.Mesh(geos.monocoque, primaryMat);
  const noseStripe = new THREE.Mesh(geos.noseStripe, secondaryMat);
  bodyGroup.add(monocoque, noseStripe);

  const noseDecal = new THREE.Mesh(geos.noseDecalPlane, noseDecalMat);
  noseDecal.position.set(0, 0.468, 1.98);
  noseDecal.rotation.x = -Math.PI / 2 + 0.145;
  noseDecal.rotation.z = Math.PI;
  if (noseTex) bodyGroup.add(noseDecal);

  // 2. 콕핏 오프닝, 스티어링 휠, 곡면 헤일로, 헬멧, 미러
  const cockpitTub = new THREE.Mesh(geos.cockpitTub, darkCockpitMat);
  cockpitTub.position.set(0, 0.56, 0.16);
  const cockpitRim = new THREE.Mesh(geos.cockpitRim, carbonMat);
  cockpitRim.position.set(0, 0.62, 0.16);
  const steeringWheel = new THREE.Mesh(geos.steeringWheel, carbonMat);
  steeringWheel.position.set(0, 0.615, 0.44);
  steeringWheel.rotation.x = -0.35;
  bodyGroup.add(cockpitTub, cockpitRim, steeringWheel);

  const helmetGroup = new THREE.Group();
  helmetGroup.position.set(0, 0.71, 0.08);
  const helmetDome = new THREE.Mesh(geos.helmetDome, helmetMat);
  const helmetVisor = new THREE.Mesh(geos.helmetVisor, visorMat);
  helmetVisor.position.set(0, 0.015, 0.008);
  helmetGroup.add(helmetDome, helmetVisor);
  bodyGroup.add(helmetGroup);

  const haloArch = new THREE.Mesh(geos.haloArch, carbonMat);
  const haloPillar = new THREE.Mesh(geos.haloPillar, titaniumMat);
  haloPillar.position.set(0, 0.71, 0.66);
  haloPillar.rotation.x = 0.28;
  bodyGroup.add(haloArch, haloPillar);

  for (const sSign of [-1, 1] as const) {
    const mArm = new THREE.Mesh(geos.mirrorArm, carbonMat);
    mArm.position.set(sSign * 0.41, 0.615, 0.58);
    const mHead = new THREE.Mesh(geos.mirrorHousing, secondaryMat);
    mHead.position.set(sSign * 0.51, 0.635, 0.57);
    bodyGroup.add(mArm, mHead);
  }

  // 3. 스컬프티드 플로어 + 인워시 바지보드 + 3채널 디퓨저 + 중앙 크래시 구조체 + 레인 LED
  const floor = new THREE.Mesh(geos.floor, carbonMat);
  floor.position.set(0, 0.155, -0.02);
  bodyGroup.add(floor);

  for (const sSign of [-1, 1] as const) {
    const bOut = new THREE.Mesh(geos.bargeboardOuter, carbonMat);
    bOut.position.set(sSign * 0.72, 0.165, 0.98);
    bOut.rotation.y = sSign * -0.18;
    const bIn = new THREE.Mesh(geos.bargeboardInner, secondaryMat);
    bIn.position.set(sSign * 0.54, 0.165, 1.06);
    bIn.rotation.y = sSign * -0.24;
    bodyGroup.add(bOut, bIn);
  }

  for (const dx of [-0.42, -0.14, 0.14, 0.42]) {
    const fin = new THREE.Mesh(geos.diffuserChannel, carbonMat);
    fin.position.set(dx, 0.2, -1.78);
    fin.rotation.x = 0.16;
    bodyGroup.add(fin);
  }

  const crashStruct = new THREE.Mesh(geos.rearCrashStructure, carbonMat);
  crashStruct.position.set(0, 0.34, -1.96);
  const rearLight = new THREE.Mesh(geos.rearLightLed, rearLightMat);
  rearLight.position.set(0, 0.35, -2.18);
  bodyGroup.add(crashStruct, rearLight);

  // 4. 코크보틀(Coke-bottle) 좌/우 사이드포드 + 흡기구 + 곡선 악센트 + 루버 + 측면 배지
  const podLeft = new THREE.Mesh(geos.sidepodLeft, primaryMat);
  const podRight = new THREE.Mesh(geos.sidepodRight, primaryMat);
  const accentLeft = new THREE.Mesh(geos.sidepodAccentLeft, secondaryMat);
  const accentRight = new THREE.Mesh(geos.sidepodAccentRight, secondaryMat);
  bodyGroup.add(podLeft, podRight, accentLeft, accentRight);

  for (const sSign of [-1, 1] as const) {
    const inlet = new THREE.Mesh(geos.sidepodInlet, darkCockpitMat);
    inlet.position.set(sSign * 0.41, 0.44, 0.73);
    bodyGroup.add(inlet);

    for (let li = 0; li < 5; li++) {
      const louver = new THREE.Mesh(geos.coolingLouver, darkCockpitMat);
      const lz = 0.22 - li * 0.16;
      const lx = sSign * (0.44 - li * 0.032);
      louver.position.set(lx, 0.55 - li * 0.034, lz);
      louver.rotation.x = 0.18;
      louver.rotation.y = sSign * 0.14;
      bodyGroup.add(louver);
    }

    if (sideTex) {
      const sDecal = new THREE.Mesh(geos.sideDecalPlane, sideDecalMat);
      sDecal.position.set(sSign * 0.038, 0.76, -1.04);
      sDecal.rotation.y = sSign > 0 ? Math.PI / 2 : -Math.PI / 2;
      bodyGroup.add(sDecal);
    }
  }

  // 5. 물방울형 테이퍼 엔진 커버 + 슬림 샤크핀 + 에어박스 + T-Cam
  const engineCover = new THREE.Mesh(geos.engineCover, primaryMat);
  const sharkFin = new THREE.Mesh(geos.sharkFin, secondaryMat);
  const airboxInlet = new THREE.Mesh(geos.airboxInlet, darkCockpitMat);
  airboxInlet.position.set(0, 0.84, -0.15);
  const tcamStem = new THREE.Mesh(geos.tcamStem, carbonMat);
  tcamStem.position.set(0, 1.01, -0.24);
  const tcamBar = new THREE.Mesh(geos.tcamBar, tcamBarMat);
  tcamBar.position.set(0, 1.11, -0.24);
  bodyGroup.add(engineCover, sharkFin, airboxInlet, tcamStem, tcamBar);

  // 6. 2026 좁아진 화살형 3단 프론트 윙 + 액티브 에어로 플랩
  const frontWingGroup = new THREE.Group();
  frontWingGroup.position.set(0, 0.145, 2.74);

  const fwMain = new THREE.Mesh(geos.frontWingMain, carbonMat);
  fwMain.position.set(0, 0, 0.02);
  const fwMid = new THREE.Mesh(geos.frontWingMid, primaryMat);
  fwMid.position.set(0, 0.042, -0.05);
  fwMid.rotation.x = -0.08;

  const frontActiveFlapPivot = new THREE.Group();
  frontActiveFlapPivot.position.set(0, 0.085, -0.1);
  const fwFlap = new THREE.Mesh(geos.frontWingFlap, frontWingMat);
  fwFlap.position.set(0, 0.022, -0.06);
  fwFlap.rotation.x = 0.24;
  frontActiveFlapPivot.add(fwFlap);

  for (const sSign of [-1, 1] as const) {
    const fEnd = new THREE.Mesh(geos.frontEndplate, primaryMat);
    fEnd.position.set(sSign * 0.91, -0.005, -0.08);
    const fDive = new THREE.Mesh(geos.frontDiveplane, secondaryMat);
    fDive.position.set(sSign * 0.95, 0.11, -0.1);
    const fPillar = new THREE.Mesh(geos.frontWingPillar, carbonMat);
    fPillar.position.set(sSign * 0.065, 0.075, 0.06);
    frontWingGroup.add(fEnd, fDive, fPillar);
  }
  frontWingGroup.add(fwMain, fwMid, frontActiveFlapPivot);
  bodyGroup.add(frontWingGroup);

  // 7. 2026 액티브 에어로 리어 윙 + 스완넥 필러 + DRS 액추에이터 포드
  const rwBeam = new THREE.Mesh(geos.rearBeamWing, carbonMat);
  rwBeam.position.set(0, 0.48, -2.04);
  rwBeam.rotation.x = -0.1;

  const rwMain = new THREE.Mesh(geos.rearWingMain, primaryMat);
  rwMain.position.set(0, 0.82, -2.12);
  rwMain.rotation.x = 0.14;

  const rearWingFlapPivot = new THREE.Group();
  rearWingFlapPivot.position.set(0, 0.96, -2.28);
  const rwFlap = new THREE.Mesh(geos.rearWingFlap, secondaryMat);
  rwFlap.position.set(0, -0.015, 0.1);
  rwFlap.rotation.x = 0.34;
  rearWingFlapPivot.add(rwFlap);

  const drsPod = new THREE.Mesh(geos.drsActuatorPod, carbonMat);
  drsPod.position.set(0, 0.92, -2.18);
  const swanNeck = new THREE.Mesh(geos.swanNeckPillar, carbonMat);
  swanNeck.position.set(0, 0.44, -2.06);

  bodyGroup.add(rwBeam, rwMain, rearWingFlapPivot, drsPod, swanNeck);

  for (const sSign of [-1, 1] as const) {
    const rEnd = new THREE.Mesh(geos.rearEndplate, primaryMat);
    rEnd.position.set(sSign * 0.69, 0.34, -2.14);
    bodyGroup.add(rEnd);
  }

  // 8. 날렵해진 노즈·기어박스에서 뻗어 나오는 노출 V자 더블 위시본 서스펜션 암
  const addWishbones = (zAxle: number, halfSpan: number, innerX: number, hubY: number) => {
    const armLen = halfSpan - innerX;
    for (const sSign of [-1, 1] as const) {
      const cx = sSign * (innerX + armLen * 0.5);
      for (const yOff of [-0.045, 0.065]) {
        for (const zTilt of [-0.15, 0.15]) {
          const arm = new THREE.Mesh(geos.wishboneArm, carbonMat);
          arm.scale.x = armLen / 0.7;
          arm.position.set(cx, hubY + yOff, zAxle + zTilt * 0.5);
          arm.rotation.y = sSign * (zTilt > 0 ? -0.28 : 0.28);
          bodyGroup.add(arm);
        }
      }
    }
  };
  addWishbones(1.65, 0.88, 0.125, 0.34);
  addWishbones(-1.55, 0.9, 0.095, 0.36);

  // 9. 4개 휠 허브(고정 브레이크 덕트·발광 디스크) + 탈착 가능한 2026 오픈 스포크 18인치 타이어
  const makeWheelMesh = (isFront: boolean, isLeft: boolean): THREE.Mesh => {
    const tireGeo = isFront ? geos.frontTire : geos.rearTire;
    const rimGeo = isFront ? geos.frontRimBarrel : geos.rearRimBarrel;
    const spokeGeo = isFront ? geos.frontSpoke : geos.rearSpoke;
    const nutGeo = isFront ? geos.frontHubNut : geos.rearHubNut;
    const swGeo = isFront ? geos.frontSidewall : geos.rearSidewall;

    const wheel = new THREE.Mesh(tireGeo, tireMat);
    const sidewall = new THREE.Mesh(swGeo, sidewallMat);
    const rimBarrel = new THREE.Mesh(rimGeo, rimMat);
    const nut = new THREE.Mesh(nutGeo, isLeft ? leftNutMat : rightNutMat);
    wheel.add(sidewall, rimBarrel, nut);

    const spokeOffset = isLeft ? (isFront ? 0.095 : 0.115) : -(isFront ? 0.095 : 0.115);
    for (let si = 0; si < 5; si++) {
      const spoke = new THREE.Mesh(spokeGeo, rimMat);
      spoke.position.x = spokeOffset;
      spoke.rotation.x = (si * Math.PI) / 5;
      wheel.add(spoke);
    }
    return wheel;
  };

  const attachBrakeHub = (parent: THREE.Group, isLeft: boolean) => {
    const sideSign = isLeft ? 1 : -1;
    const disc = new THREE.Mesh(geos.brakeDisc, brakeDiscMat);
    disc.position.x = -sideSign * 0.055;
    const caliper = new THREE.Mesh(geos.brakeCaliper, titaniumMat);
    caliper.position.set(-sideSign * 0.06, 0.05, -0.09);
    const duct = new THREE.Mesh(geos.brakeDuct, carbonMat);
    duct.position.set(-sideSign * 0.11, 0, -0.02);
    parent.add(disc, caliper, duct);
  };

  const wheels: THREE.Mesh[] = [];

  const frontLeftPivot = new THREE.Group();
  frontLeftPivot.position.set(0.95, 0.34, 1.65);
  attachBrakeHub(frontLeftPivot, true);
  const flWheel = makeWheelMesh(true, true);
  frontLeftPivot.add(flWheel);
  root.add(frontLeftPivot);
  wheels.push(flWheel);

  const frontRightPivot = new THREE.Group();
  frontRightPivot.position.set(-0.95, 0.34, 1.65);
  attachBrakeHub(frontRightPivot, false);
  const frWheel = makeWheelMesh(true, false);
  frontRightPivot.add(frWheel);
  root.add(frontRightPivot);
  wheels.push(frWheel);

  const rearLeftHub = new THREE.Group();
  rearLeftHub.position.set(0.98, 0.36, -1.55);
  attachBrakeHub(rearLeftHub, true);
  const rlWheel = makeWheelMesh(false, true);
  rearLeftHub.add(rlWheel);
  root.add(rearLeftHub);
  wheels.push(rlWheel);

  const rearRightHub = new THREE.Group();
  rearRightHub.position.set(-0.98, 0.36, -1.55);
  attachBrakeHub(rearRightHub, false);
  const rrWheel = makeWheelMesh(false, false);
  rearRightHub.add(rrWheel);
  root.add(rearRightHub);
  wheels.push(rrWheel);

  let currentPrimaryHex = primaryHex;
  let currentSecondary = new THREE.Color(secondaryHex);
  const damageTint = new THREE.Color(0x334155);
  let brakeHeat = 0;

  return {
    root,
    frontLeftPivot,
    frontRightPivot,
    wheels,
    setLivery: (nextPrimaryHex, nextSecondaryHex, meta) => {
      currentPrimaryHex = nextPrimaryHex;
      primaryMat.color.set(nextPrimaryHex);
      secondaryMat.color.set(nextSecondaryHex);
      currentSecondary = new THREE.Color(nextSecondaryHex);
      frontWingMat.color.copy(currentSecondary);

      if (meta?.driverNumber !== undefined) curDriverNum = meta.driverNumber;
      if (meta?.teamShortName !== undefined) curTeamShort = meta.teamShortName;
      if (meta?.tCamYellow !== undefined) {
        tcamBarMat.color.setHex(meta.tCamYellow ? 0xfacc15 : 0x111827);
      }
      if (meta?.helmetHex !== undefined) {
        helmetMat.color.set(meta.helmetHex);
      } else if (meta?.tCamYellow !== undefined) {
        helmetMat.color.setHex(meta.tCamYellow ? 0x38bdf8 : 0xfacc15);
      }

      if (noseCanvas && noseTex) {
        drawNoseNumberCanvas(noseCanvas, curDriverNum, currentPrimaryHex, nextSecondaryHex);
        noseTex.needsUpdate = true;
      }
      if (sideCanvas && sideTex) {
        drawSideBadgeCanvas(sideCanvas, curDriverNum, curTeamShort, nextSecondaryHex);
        sideTex.needsUpdate = true;
      }
    },
    setDrsOpen: (open) => {
      rearWingFlapPivot.rotation.x = open ? -0.34 : 0;
      frontActiveFlapPivot.rotation.x = open ? -0.22 : 0;
    },
    setDamage: (level) => {
      const clamped = Math.max(0, Math.min(0.4, level));
      frontWingGroup.rotation.z = clamped * 0.28;
      frontWingGroup.position.y = 0.145 - clamped * 0.06;
      frontWingMat.color.copy(currentSecondary).lerp(damageTint, clamped * 1.4);
    },
    setTireCompound: (compound) => {
      sidewallMat.color.setHex(TIRE_COMPOUND_HEX[compound]);
    },
    setPitAnimation: (jackLiftM, wheelDetachM) => {
      const lift = Math.max(0, jackLiftM);
      const detach = Math.max(0, wheelDetachM);
      bodyGroup.position.y = lift;
      frontLeftPivot.position.set(0.95, 0.34 + lift * 0.75, 1.65);
      frontRightPivot.position.set(-0.95, 0.34 + lift * 0.75, 1.65);
      rearLeftHub.position.set(0.98, 0.36 + lift * 0.75, -1.55);
      rearRightHub.position.set(-0.98, 0.36 + lift * 0.75, -1.55);

      flWheel.position.x = detach;
      frWheel.position.x = -detach;
      rlWheel.position.x = detach;
      rrWheel.position.x = -detach;
    },
    setGhostMode: (ghost) => {
      if (ghost === ghostEnabled) return;
      ghostEnabled = ghost;
      for (const entry of materialRegistry) {
        if (ghost) {
          entry.mat.transparent = true;
          entry.mat.opacity = Math.min(entry.baseOpacity, 0.44);
          entry.mat.depthWrite = false;
        } else {
          entry.mat.transparent = entry.baseTransparent;
          entry.mat.opacity = entry.baseOpacity;
          entry.mat.depthWrite = entry.baseDepthWrite;
        }
        entry.mat.needsUpdate = true;
      }
    },
    setTelemetryVisuals: (brake, speedMps, wetness, timeSec) => {
      const targetHeat =
        brake > 0.22 && speedMps > 16
          ? Math.min(1, brake * Math.min(1, speedMps / 65))
          : 0;
      brakeHeat += (targetHeat - brakeHeat) * (targetHeat > brakeHeat ? 0.35 : 0.08);
      brakeDiscMat.emissiveIntensity = brakeHeat * 2.4;

      const ledBlinkActive = wetness > 0.12 || (brake > 0.35 && speedMps > 20);
      const ledOn = ledBlinkActive && Math.floor(timeSec * 8) % 2 === 0;
      rearLightMat.color.setHex(ledOn ? 0xff1e1e : 0x3b0707);
    },
    updatePose: (x, y, z, yaw, pitch, steerAngle, wheelSpinAngle, roll = 0) => {
      root.position.set(x, y, z);
      root.rotation.order = 'YXZ';
      root.rotation.y = yaw;
      root.rotation.x = -pitch;
      root.rotation.z = roll;

      frontLeftPivot.rotation.y = -steerAngle;
      frontRightPivot.rotation.y = -steerAngle;

      for (const w of wheels) {
        w.rotation.x = wheelSpinAngle;
      }
    },
  };
}
