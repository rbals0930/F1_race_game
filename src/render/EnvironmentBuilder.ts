import * as THREE from 'three';
import { computeRacingLineProfile } from '../track/RacingLineOptimizer';
import { TrackSpline } from '../track/TrackSpline';
import type { TrackEnvironmentTheme, TrackSample } from '../track/types';

export interface EnvironmentVisuals {
  group: THREE.Group;
  update: (dt: number) => void;
  /** 운량(0~1)과 강우 강도(0~1)에 맞춰 하늘·태양·구름 색조 및 이동 속도를 갱신한다. */
  setWeather: (cloudCover: number, rainIntensity: number) => void;
  dispose: () => void;
}

interface TrackEnvBounds {
  centerX: number;
  centerZ: number;
  halfSpanX: number;
  halfSpanZ: number;
  boundRadius: number;
  minY: number;
  maxY: number;
}

interface CloudEntry {
  mesh: THREE.Group;
  speed: number;
  baseZ: number;
}

/** Three.js 그룹 내 모든 지오메트리·재질·캔버스 텍스처를 일괄 해제한다. */
function disposeEnvGroup(root: THREE.Group): void {
  const geometries = new Set<THREE.BufferGeometry>();
  const materials = new Set<THREE.Material>();
  const textures = new Set<THREE.Texture>();

  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (mesh.geometry) {
      geometries.add(mesh.geometry);
    }
    const mat = mesh.material;
    if (Array.isArray(mat)) {
      mat.forEach((m) => materials.add(m));
    } else if (mat) {
      materials.add(mat);
    }
  });

  materials.forEach((m) => {
    const withMap = m as THREE.Material & { map?: THREE.Texture | null };
    if (withMap.map) textures.add(withMap.map);
    m.dispose();
  });
  textures.forEach((t) => t.dispose());
  geometries.forEach((g) => g.dispose());
}

function computeTrackBounds(samples: TrackSample[]): TrackEnvBounds {
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  for (const s of samples) {
    if (s.position.x < minX) minX = s.position.x;
    if (s.position.x > maxX) maxX = s.position.x;
    if (s.position.z < minZ) minZ = s.position.z;
    if (s.position.z > maxZ) maxZ = s.position.z;
    if (s.position.y < minY) minY = s.position.y;
    if (s.position.y > maxY) maxY = s.position.y;
  }

  const centerX = (minX + maxX) * 0.5;
  const centerZ = (minZ + maxZ) * 0.5;
  const halfSpanX = Math.max(200, (maxX - minX) * 0.5);
  const halfSpanZ = Math.max(200, (maxZ - minZ) * 0.5);
  const boundRadius = Math.hypot(halfSpanX, halfSpanZ);

  return { centerX, centerZ, halfSpanX, halfSpanZ, boundRadius, minY, maxY };
}

function createSignTexture(
  text: string,
  bgHex: string,
  fgHex: string,
  accentHex?: string,
  width = 512,
  height = 128
): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = bgHex;
    ctx.fillRect(0, 0, width, height);
    if (accentHex) {
      ctx.fillStyle = accentHex;
      ctx.fillRect(0, 0, width, 14);
      ctx.fillRect(0, height - 14, width, 14);
    }
    ctx.fillStyle = fgHex;
    const baseFontPx = Math.round(height * 0.56);
    ctx.font = `900 ${baseFontPx}px Inter, system-ui, sans-serif`;
    const measuredW = ctx.measureText(text).width;
    const maxTextW = width * 0.9;
    if (measuredW > maxTextW && measuredW > 0) {
      const scaledPx = Math.max(18, Math.floor(baseFontPx * (maxTextW / measuredW)));
      ctx.font = `900 ${scaledPx}px Inter, system-ui, sans-serif`;
    }
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, width / 2, height / 2 + 2);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function isClearOfTrack(
  samples: TrackSample[],
  wx: number,
  wz: number,
  minDist: number
): boolean {
  const minDistSq = minDist * minDist;
  for (let i = 0; i < samples.length; i += 6) {
    const p = samples[i].position;
    const dx = wx - p.x;
    const dz = wz - p.z;
    if (dx * dx + dz * dz < minDistSq) {
      return false;
    }
  }
  return true;
}

/** 서킷 테마(이몰라 / 스파)와 트랙 바운딩 박스에 맞춘 주변 3D 환경을 생성한다. */
export function buildTrackEnvironment(track: TrackSpline): EnvironmentVisuals {
  const group = new THREE.Group();
  const samples = track.samples;
  const theme: TrackEnvironmentTheme = track.definition.environmentTheme ?? 'imola';
  const bounds = computeTrackBounds(samples);
  const skyRadius = Math.max(2350, bounds.boundRadius * 2.35);
  const cloudSpan = Math.max(1950, bounds.boundRadius * 1.55);

  // 1. 그라데이션 스카이 돔, 태양, 이동하는 구름 (서킷 크기에 비례 확장)
  const { skyMat, sunMesh } = addSkyDomeAndSun(
    group,
    bounds.centerX,
    bounds.centerZ,
    bounds.minY,
    skyRadius,
    theme
  );
  const { clouds, cloudMat } = addDriftingClouds(
    group,
    bounds.centerX,
    bounds.centerZ,
    cloudSpan,
    bounds.maxY
  );
  let cloudSpeedMult = 1.0;

  const skyDryTint = new THREE.Color(0xffffff);
  const skyCloudyTint = new THREE.Color(0x94a3b8);
  const skyStormTint = new THREE.Color(0x475569);
  const cloudDryColor = new THREE.Color(0xf8fafc);
  const cloudOvercastColor = new THREE.Color(0x64748b);
  const cloudStormColor = new THREE.Color(0x283548);

  // 2. 테마별 지형(산/언덕/강), 섹터 관중석, 스폰서 브리지, 수목 배치
  if (theme === 'spa') {
    addArdennesHills(group, samples, bounds);
    addPitBuildingAndTower(group, samples);
    addSectorGrandstands(group, samples, theme);
    addSponsorBridges(group, samples, theme);
    addBrakingBoards(group, track);
    addArdennesForestAndChalets(group, samples, bounds);
  } else {
    addSanternoRiver(group);
    addSurroundingHills(group, samples, bounds);
    addPitBuildingAndTower(group, samples);
    addSectorGrandstands(group, samples, theme);
    addSponsorBridges(group, samples, theme);
    addBrakingBoards(group, track);
    addInstancedForestAndVillas(group, samples);
  }

  addTracksideLightPoles(group, samples, Math.max(40, Math.round(track.totalLength / 105)));

  return {
    group,
    update: (dt: number) => {
      for (const c of clouds) {
        c.mesh.position.x += c.speed * cloudSpeedMult * dt;
        if (c.mesh.position.x > bounds.centerX + cloudSpan) {
          c.mesh.position.x = bounds.centerX - cloudSpan;
          c.mesh.position.z = c.baseZ;
        }
      }
    },
    setWeather: (cloudCover: number, rainIntensity: number) => {
      const c = Math.max(0, Math.min(1, cloudCover));
      const r = Math.max(0, Math.min(1, rainIntensity));
      if (r > 0.05) {
        skyMat.color.copy(skyCloudyTint).lerp(skyStormTint, r);
      } else {
        skyMat.color.copy(skyDryTint).lerp(skyCloudyTint, c);
      }
      sunMesh.visible = c < 0.72;
      if (r > 0.05) {
        cloudMat.color.copy(cloudOvercastColor).lerp(cloudStormColor, r);
      } else {
        cloudMat.color.copy(cloudDryColor).lerp(cloudOvercastColor, c);
      }
      cloudMat.emissiveIntensity = 0.35 * (1 - c * 0.88);
      cloudSpeedMult = 1 + r * 1.45;
    },
    dispose: () => {
      disposeEnvGroup(group);
    },
  };
}

export const buildImolaEnvironment = buildTrackEnvironment;

function addSkyDomeAndSun(
  group: THREE.Group,
  centerX: number,
  centerZ: number,
  minY: number,
  skyRadius: number,
  theme: TrackEnvironmentTheme
): { skyMat: THREE.MeshBasicMaterial; sunMesh: THREE.Mesh } {
  const skyGeo = new THREE.SphereGeometry(skyRadius, 24, 16);
  const posAttr = skyGeo.getAttribute('position') as THREE.BufferAttribute;
  const colors = new Float32Array(posAttr.count * 3);

  const zenithColor = new THREE.Color(theme === 'spa' ? 0x205493 : 0x2563a8);
  const midColor = new THREE.Color(theme === 'spa' ? 0x6ba6d9 : 0x76b4e6);
  const horizonColor = new THREE.Color(theme === 'spa' ? 0xd8eaf6 : 0xd5ebfa);
  const groundColor = new THREE.Color(theme === 'spa' ? 0x8db3ce : 0x9bc4df);
  const tmp = new THREE.Color();

  for (let i = 0; i < posAttr.count; i++) {
    const yNorm = posAttr.getY(i) / skyRadius;
    if (yNorm >= 0.25) {
      tmp.copy(midColor).lerp(zenithColor, (yNorm - 0.25) / 0.75);
    } else if (yNorm >= 0) {
      tmp.copy(horizonColor).lerp(midColor, yNorm / 0.25);
    } else {
      tmp.copy(horizonColor).lerp(groundColor, Math.min(1, -yNorm * 3));
    }
    colors[i * 3] = tmp.r;
    colors[i * 3 + 1] = tmp.g;
    colors[i * 3 + 2] = tmp.b;
  }

  skyGeo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  const skyMat = new THREE.MeshBasicMaterial({
    vertexColors: true,
    side: THREE.BackSide,
    fog: false,
    depthWrite: false,
  });
  const skyMesh = new THREE.Mesh(skyGeo, skyMat);
  skyMesh.position.set(centerX, minY, centerZ);
  group.add(skyMesh);

  // 방향광(320, 460, -240) 각도와 일치하는 태양 구체 배치
  const sunDir = new THREE.Vector3(320, 460, -240).normalize();
  const sunRadius = Math.max(68, skyRadius * 0.029);
  const sunMesh = new THREE.Mesh(
    new THREE.IcosahedronGeometry(sunRadius, 1),
    new THREE.MeshBasicMaterial({ color: 0xfff3b0, fog: false })
  );
  sunMesh.position.set(centerX, minY, centerZ).addScaledVector(sunDir, skyRadius * 0.83);
  group.add(sunMesh);
  return { skyMat, sunMesh };
}

function addDriftingClouds(
  group: THREE.Group,
  centerX: number,
  centerZ: number,
  cloudSpan: number,
  maxY: number
): { clouds: CloudEntry[]; cloudMat: THREE.MeshLambertMaterial } {
  const clouds: CloudEntry[] = [];
  const cloudMat = new THREE.MeshLambertMaterial({
    color: 0xf8fafc,
    emissive: 0xdbeafe,
    emissiveIntensity: 0.35,
    flatShading: true,
    fog: false,
  });

  const puffGeo = new THREE.DodecahedronGeometry(1, 0);
  const spreadZ = cloudSpan * 0.72;
  const baseAlt = maxY + 210;

  for (let i = 0; i < 28; i++) {
    const cGroup = new THREE.Group();
    const puffCount = 3 + (i % 3);
    for (let p = 0; p < puffCount; p++) {
      const puff = new THREE.Mesh(puffGeo, cloudMat);
      const sx = 24 + ((i * 7 + p * 11) % 20);
      const sy = 10 + ((i + p) % 6) * 1.8;
      const sz = 18 + ((i * 5 + p * 9) % 14);
      puff.scale.set(sx, sy, sz);
      puff.position.set((p - 1) * 20, (p % 2) * 5, ((p * 7) % 10) - 5);
      cGroup.add(puff);
    }

    const x = centerX - cloudSpan * 0.92 + ((i * 419) % Math.round(cloudSpan * 1.84));
    const y = baseAlt + ((i * 43) % 110);
    const z = centerZ - spreadZ + ((i * 541) % Math.round(spreadZ * 2));
    cGroup.position.set(x, y, z);
    group.add(cGroup);
    clouds.push({ mesh: cGroup, speed: 4.5 + (i % 5) * 1.3, baseZ: z });
  }

  return { clouds, cloudMat };
}

function addSanternoRiver(group: THREE.Group): void {
  // Winding Santerno river just north of the circuit perimeter (z < -515m)
  const riverPts: THREE.Vector3[] = [];
  for (let i = 0; i <= 32; i++) {
    const x = -1900 + i * 120;
    const z = -565 + Math.sin(i * 0.42) * 38 - Math.max(0, (Math.abs(x) - 850) * 0.08);
    riverPts.push(new THREE.Vector3(x, -0.32, z));
  }

  const buildRibbon = (width: number, y: number, colorHex: number) => {
    const pos: number[] = [];
    const idx: number[] = [];
    for (let i = 0; i < riverPts.length; i++) {
      const p = riverPts[i];
      pos.push(p.x, y, p.z - width * 0.5, p.x, y, p.z + width * 0.5);
      if (i < riverPts.length - 1) {
        const b = i * 2;
        idx.push(b, b + 1, b + 2, b + 1, b + 3, b + 2);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    return new THREE.Mesh(
      geo,
      new THREE.MeshLambertMaterial({ color: colorHex, side: THREE.DoubleSide })
    );
  };

  group.add(buildRibbon(54, -0.45, 0xb8a47c)); // sandy riverbanks
  group.add(buildRibbon(34, -0.32, 0x2b7cb8)); // Santerno river water
}

function addSurroundingHills(
  group: THREE.Group,
  samples: TrackSample[],
  bounds: TrackEnvBounds
): void {
  const hillGeo = new THREE.ConeGeometry(1, 1, 7);
  const innerMat = new THREE.MeshLambertMaterial({ color: 0x3b6e35, flatShading: true });
  const midMat = new THREE.MeshLambertMaterial({ color: 0x4b7746, flatShading: true });
  const peakMat = new THREE.MeshLambertMaterial({ color: 0x627c85, flatShading: true });

  const placeClearHill = (
    initX: number,
    initZ: number,
    r: number,
    h: number,
    rotY: number,
    mat: THREE.Material,
    yBase: number,
    stretchZ: number
  ): void => {
    let x = initX;
    let z = initZ;
    const minClearance = r + 110;
    let ok = false;
    for (let attempt = 0; attempt < 8; attempt++) {
      if (isClearOfTrack(samples, x, z, minClearance)) {
        ok = true;
        break;
      }
      x = bounds.centerX + (x - bounds.centerX) * 1.12;
      z = bounds.centerZ + (z - bounds.centerZ) * 1.12;
    }
    if (!ok) return;

    const mesh = new THREE.Mesh(hillGeo, mat);
    mesh.position.set(x, h * 0.42 + yBase, z);
    mesh.scale.set(r, h, r * stretchZ);
    mesh.rotation.y = rotY;
    group.add(mesh);
  };

  // Inner Emilia-Romagna rolling hills (strictly outside circuit + runoff)
  for (let i = 0; i < 30; i++) {
    const angle = (i / 30) * Math.PI * 2 + 0.08;
    const radiusX = bounds.halfSpanX + 420 + ((i * 73) % 260);
    const radiusZ = bounds.halfSpanZ + 380 + ((i * 59) % 260);
    const x = bounds.centerX + Math.cos(angle) * radiusX;
    const z = bounds.centerZ + Math.sin(angle) * radiusZ;
    const h = 55 + ((i * 31) % 65);
    const r = 175 + ((i * 47) % 110);
    placeClearHill(
      x,
      z,
      r,
      h,
      i * 0.7,
      i % 2 === 0 ? innerMat : midMat,
      bounds.minY - 2,
      0.85 + (i % 3) * 0.15
    );
  }

  // Distant Apennine mountain ridge (strongest to the South/West)
  for (let i = 0; i < 28; i++) {
    const angle = (i / 28) * Math.PI * 2;
    const radiusX = bounds.halfSpanX + 850 + ((i * 89) % 400);
    const radiusZ = bounds.halfSpanZ + 780 + ((i * 67) % 360);
    const southBias = Math.sin(angle) > 0 ? 1.35 : 0.8;
    const x = bounds.centerX + Math.cos(angle) * radiusX;
    const z = bounds.centerZ + Math.sin(angle) * radiusZ;
    const h = (120 + ((i * 53) % 130)) * southBias;
    const r = 280 + ((i * 61) % 140);
    placeClearHill(x, z, r, h, i * 1.1, peakMat, bounds.minY - 4, 0.9);
  }
}

/** 스파-프랑코르샹(아르덴 산악·침엽수림) 외곽 산맥과 구릉을 트랙 바운딩 박스에 맞춰 배치한다. */
function addArdennesHills(
  group: THREE.Group,
  samples: TrackSample[],
  bounds: TrackEnvBounds
): void {
  const hillGeo = new THREE.ConeGeometry(1, 1, 7);
  const forestHillMat = new THREE.MeshLambertMaterial({ color: 0x234f2b, flatShading: true });
  const ridgeMat = new THREE.MeshLambertMaterial({ color: 0x2d5c37, flatShading: true });
  const mistPeakMat = new THREE.MeshLambertMaterial({ color: 0x4a6670, flatShading: true });

  const placeArdennesHill = (
    initX: number,
    initZ: number,
    r: number,
    h: number,
    rotY: number,
    mat: THREE.Material,
    yBase: number,
    stretchZ: number
  ): void => {
    let x = initX;
    let z = initZ;
    const minClearance = r + 135;
    let ok = false;
    for (let attempt = 0; attempt < 9; attempt++) {
      if (isClearOfTrack(samples, x, z, minClearance)) {
        ok = true;
        break;
      }
      x = bounds.centerX + (x - bounds.centerX) * 1.14;
      z = bounds.centerZ + (z - bounds.centerZ) * 1.14;
    }
    if (!ok) return;

    const mesh = new THREE.Mesh(hillGeo, mat);
    mesh.position.set(x, h * 0.42 + yBase, z);
    mesh.scale.set(r, h, r * stretchZ);
    mesh.rotation.y = rotY;
    group.add(mesh);
  };

  // 근거리 아르덴 구릉지 (트랙 주변 360도 에워쌈)
  for (let i = 0; i < 36; i++) {
    const angle = (i / 36) * Math.PI * 2 + 0.05;
    const radiusX = bounds.halfSpanX + 360 + ((i * 73) % 320);
    const radiusZ = bounds.halfSpanZ + 320 + ((i * 59) % 300);
    const x = bounds.centerX + Math.cos(angle) * radiusX;
    const z = bounds.centerZ + Math.sin(angle) * radiusZ;
    const h = 85 + ((i * 37) % 85);
    const r = 210 + ((i * 47) % 130);
    placeArdennesHill(
      x,
      z,
      r,
      h,
      i * 0.75,
      i % 2 === 0 ? forestHillMat : ridgeMat,
      bounds.minY - 3,
      0.82 + (i % 3) * 0.16
    );
  }

  // 원거리 아르덴 고원 산맥
  for (let i = 0; i < 32; i++) {
    const angle = (i / 32) * Math.PI * 2;
    const radiusX = bounds.halfSpanX + 760 + ((i * 97) % 440);
    const radiusZ = bounds.halfSpanZ + 700 + ((i * 79) % 450);
    const x = bounds.centerX + Math.cos(angle) * radiusX;
    const z = bounds.centerZ + Math.sin(angle) * radiusZ;
    const h = 145 + ((i * 53) % 115);
    const r = 320 + ((i * 61) % 160);
    placeArdennesHill(x, z, r, h, i * 1.15, i % 3 === 0 ? ridgeMat : mistPeakMat, bounds.minY - 5, 0.9);
  }
}

function addPitBuildingAndTower(group: THREE.Group, samples: TrackSample[]): void {
  const start = samples[0];
  const yaw = Math.atan2(start.tangent.x, start.tangent.z);
  const pitPosX = start.position.x - start.right.x * 38;
  const pitPosZ = start.position.z - start.right.z * 38;

  if (!isClearOfTrack(samples, pitPosX, pitPosZ, 28)) return;

  const pitGroup = new THREE.Group();
  pitGroup.position.set(start.position.x, start.position.y, start.position.z);
  pitGroup.rotation.y = yaw;

  const wallMat = new THREE.MeshLambertMaterial({ color: 0xe2e8f0 });
  const trimMat = new THREE.MeshLambertMaterial({ color: 0x1e293b });
  const bayMat = new THREE.MeshLambertMaterial({ color: 0x0f172a });
  const glassMat = new THREE.MeshLambertMaterial({
    color: 0x38bdf8,
    emissive: 0x0ea5e9,
    emissiveIntensity: 0.18,
  });

  // Main 2-story Pit Garage Complex (local +X is opposite the -X grandstand, behind 30.5m barrier)
  const building = new THREE.Mesh(new THREE.BoxGeometry(14, 8.5, 128), wallMat);
  building.position.set(40, 4.25, 0);
  const roofTrim = new THREE.Mesh(new THREE.BoxGeometry(15.2, 1.1, 130), trimMat);
  roofTrim.position.set(40, 9.0, 0);
  pitGroup.add(building, roofTrim);

  // 11 Team Garage Bays facing the track
  const bayGeo = new THREE.BoxGeometry(0.4, 3.6, 8.2);
  for (let i = -5; i <= 5; i++) {
    const bay = new THREE.Mesh(bayGeo, bayMat);
    bay.position.set(32.9, 1.8, i * 11);
    pitGroup.add(bay);
  }

  // Pit Paddock VIP Glass Windows (2nd floor)
  const vipWindow = new THREE.Mesh(new THREE.BoxGeometry(0.35, 2.2, 118), glassMat);
  vipWindow.position.set(32.9, 6.2, 0);
  pitGroup.add(vipWindow);

  // Imola Race Control Tower
  const towerBase = new THREE.Mesh(new THREE.BoxGeometry(9, 18, 12), trimMat);
  towerBase.position.set(41, 9, -76);
  const towerCab = new THREE.Mesh(new THREE.BoxGeometry(11, 5, 14), glassMat);
  towerCab.position.set(41, 19.5, -76);
  const towerRoof = new THREE.Mesh(new THREE.BoxGeometry(12, 1.2, 15), wallMat);
  towerRoof.position.set(41, 22.5, -76);
  pitGroup.add(towerBase, towerCab, towerRoof);

  group.add(pitGroup);
}

function addSectorGrandstands(
  group: THREE.Group,
  samples: TrackSample[],
  theme: TrackEnvironmentTheme
): void {
  const specs =
    theme === 'spa'
      ? [
          { t: 0.11, color: 0xe10600 }, // Eau Rouge / Raidillon
          { t: 0.27, color: 0xfacc15 }, // Les Combes
          { t: 0.49, color: 0x2563eb }, // Pouhon
          { t: 0.94, color: 0x16a34a }, // Bus Stop Chicane
        ]
      : [
          { t: 0.30, color: 0x2563eb }, // Tosa Hairpin
          { t: 0.56, color: 0x16a34a }, // Acque Minerali
          { t: 0.82, color: 0xdc2626 }, // Rivazza
        ];

  const baseMat = new THREE.MeshLambertMaterial({ color: 0x475569 });
  const tierMat = new THREE.MeshLambertMaterial({ color: 0x64748b });

  for (const spec of specs) {
    const idx = Math.floor(spec.t * samples.length) % samples.length;
    const s = samples[idx];

    // Prefer outside of corner; verify safe clearance behind widened 30.5m barrier
    const preferSide = s.curvature >= 0 ? 1 : -1;
    let chosenSide: number | null = null;
    for (const side of [preferSide, -preferSide]) {
      const wx = s.position.x + s.right.x * 40 * side;
      const wz = s.position.z + s.right.z * 40 * side;
      if (isClearOfTrack(samples, wx, wz, 33)) {
        chosenSide = side;
        break;
      }
    }
    if (chosenSide === null) continue;

    const standGroup = new THREE.Group();
    const wx = s.position.x + s.right.x * 40 * chosenSide;
    const wz = s.position.z + s.right.z * 40 * chosenSide;
    standGroup.position.set(wx, s.position.y - 0.5, wz);
    standGroup.rotation.y = Math.atan2(s.tangent.x, s.tangent.z);

    const roofMat = new THREE.MeshLambertMaterial({ color: spec.color });
    const base = new THREE.Mesh(new THREE.BoxGeometry(10, 4.5, 42), baseMat);
    base.position.y = 2.25;
    const tier = new THREE.Mesh(new THREE.BoxGeometry(7, 3.2, 42), tierMat);
    tier.position.set(chosenSide * 1.5, 5.5, 0);
    const roof = new THREE.Mesh(new THREE.BoxGeometry(12, 0.7, 44), roofMat);
    roof.position.set(0, 8.6, 0);

    standGroup.add(base, tier, roof);
    group.add(standGroup);
  }
}

function addSponsorBridges(
  group: THREE.Group,
  samples: TrackSample[],
  theme: TrackEnvironmentTheme
): void {
  const bridges =
    theme === 'spa'
      ? [
          { t: 0.06, label: 'BELGIAN GP', bg: '#0f172a', fg: '#facc15', accent: '#e10600' },
          { t: 0.20, label: 'SPA-FRANCORCHAMPS', bg: '#1e1b4b', fg: '#f8fafc', accent: '#ff8000' },
          { t: 0.72, label: 'EAU ROUGE · RAIDILLON', bg: '#7f1d1d', fg: '#fef2f2', accent: '#facc15' },
          { t: 0.91, label: 'ARDENNES APEX GP', bg: '#14532d', fg: '#ffffff', accent: '#22c55e' },
        ]
      : [
          { t: 0.08, label: 'IMOLA GP', bg: '#0f172a', fg: '#f8fafc', accent: '#ff8000' },
          { t: 0.42, label: 'APEX RACING', bg: '#1e1b4b', fg: '#facc15', accent: '#e10600' },
          { t: 0.76, label: 'SIMCADE F1', bg: '#14532d', fg: '#ffffff', accent: '#22c55e' },
        ];

  const steelMat = new THREE.MeshLambertMaterial({ color: 0x334155 });

  for (const b of bridges) {
    const idx = Math.floor(b.t * samples.length) % samples.length;
    const s = samples[idx];
    const span = s.widthLeft + s.widthRight + 5.6;

    const bGroup = new THREE.Group();
    bGroup.position.set(s.position.x, s.position.y, s.position.z);
    bGroup.rotation.y = Math.atan2(s.tangent.x, s.tangent.z);

    const pillarGeo = new THREE.BoxGeometry(0.8, 7.6, 0.8);
    const pLeft = new THREE.Mesh(pillarGeo, steelMat);
    pLeft.position.set(span * 0.5, 3.8, 0);
    const pRight = new THREE.Mesh(pillarGeo, steelMat);
    pRight.position.set(-span * 0.5, 3.8, 0);

    const tex = createSignTexture(b.label, b.bg, b.fg, b.accent);
    const deckMat = [
      steelMat,
      steelMat,
      steelMat,
      steelMat,
      new THREE.MeshBasicMaterial({ map: tex }),
      new THREE.MeshBasicMaterial({ map: tex }),
    ];
    const deck = new THREE.Mesh(new THREE.BoxGeometry(span + 1.2, 1.9, 1.3), deckMat);
    deck.position.set(0, 7.4, 0);

    bGroup.add(pLeft, pRight, deck);
    group.add(bGroup);
  }
}

export interface BrakingBoardSpec {
  /** 코너 진입(턴인 시작) 샘플 인덱스 */
  entryIndex: number;
  /** 표지판이 설치될 샘플 인덱스 */
  boardIndex: number;
  /** 코너 진입 지점까지의 실제 거리 (150 | 100 | 50m) */
  distanceM: 150 | 100 | 50;
  /** 트랙 좌/우 코너 바깥쪽 설치 방향 (-1=좌측, +1=우측) */
  sideSign: -1 | 1;
  /** 진입 시 감속 폭 (km/h) */
  speedDropKmh: number;
}

const BOARD_REFERENCE_STATS = {
  topSpeed: 90,
  acceleration: 90,
  cornering: 90,
  braking: 90,
  tireManagement: 90,
};

/**
 * 레코드라인 기반 실제 감속 코너만 선별해 FIA 기준(코너 진입점 기준 150/100/50m, 바깥쪽)으로
 * 코너 거리 표지판 배치 명세를 산출한다.
 */
export function computeBrakingBoardSpecs(track: TrackSpline): BrakingBoardSpec[] {
  const samples = track.samples;
  const n = samples.length;
  const ds = track.totalLength / n;
  const profile = computeRacingLineProfile(track, BOARD_REFERENCE_STATS);

  const isBrake = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    isBrake[i] = profile.brakeIntensity[i] >= 0.6 ? 1 : 0;
  }

  // 1. 연속된 실제 브레이킹 구간 추출 (S/F 경계 래핑 포함)
  const rawZones: Array<{ startIdx: number; endIdx: number }> = [];
  for (let i = 0; i < n; i++) {
    if (isBrake[i] === 1 && isBrake[(i - 1 + n) % n] === 0) {
      let len = 1;
      while (len < n && isBrake[(i + len) % n] === 1) {
        len++;
      }
      rawZones.push({ startIdx: i, endIdx: (i + len - 1) % n });
    }
  }
  if (rawZones.length === 0) return [];

  // 2. 120m 이내로 이어진 소구간들은 하나의 코너 복합 구간으로 병합
  const mergeGapSamples = Math.round(120 / ds);
  const mergedZones: Array<{ startIdx: number; endIdx: number }> = [{ ...rawZones[0] }];
  for (let z = 1; z < rawZones.length; z++) {
    const prev = mergedZones[mergedZones.length - 1];
    const curr = rawZones[z];
    const gap = (curr.startIdx - prev.endIdx - 1 + n) % n;
    if (gap <= mergeGapSamples) {
      prev.endIdx = curr.endIdx;
    } else {
      mergedZones.push({ ...curr });
    }
  }
  if (mergedZones.length > 1) {
    const first = mergedZones[0];
    const last = mergedZones[mergedZones.length - 1];
    const wrapGap = (first.startIdx - last.endIdx - 1 + n) % n;
    if (wrapGap <= mergeGapSamples) {
      first.startIdx = last.startIdx;
      mergedZones.pop();
    }
  }

  // 3. 주요 브레이킹 코너 필터링 및 진입점(0m) 기준 정확한 표지판 위치 산출
  const minZoneSpacingSamples = Math.round(230 / ds);
  const acceptedEntries: number[] = [];
  const specs: BrakingBoardSpec[] = [];

  for (const zone of mergedZones) {
    const zoneLenSamples = (zone.endIdx - zone.startIdx + n) % n;
    const vStartKmh = profile.targetSpeeds[zone.startIdx] * 3.6;

    let vMinKmh = vStartKmh;
    const minScanSamples = zoneLenSamples + Math.round(120 / ds);
    for (let k = 0; k <= minScanSamples; k++) {
      const v = profile.targetSpeeds[(zone.startIdx + k) % n] * 3.6;
      if (v < vMinKmh) vMinKmh = v;
    }
    const speedDropKmh = vStartKmh - vMinKmh;
    if (speedDropKmh < 50) continue;

    // 코너 진입(턴인 시작: 실제 곡률 |2*c| >= 0.009) 지점을 0m 기준점으로 산출
    let entryIdx = zone.endIdx;
    const entryScanMax = zoneLenSamples + Math.round(90 / ds);
    for (let k = 0; k <= entryScanMax; k++) {
      const idx = (zone.startIdx + k) % n;
      if (Math.abs(samples[idx].curvature * 2.0) >= 0.009) {
        entryIdx = idx;
        break;
      }
    }

    // 중복 코너(S/F 래핑 거리 포함 230m 이내) 제외
    let tooClose = false;
    for (const prevEntry of acceptedEntries) {
      const diff = Math.abs(entryIdx - prevEntry);
      const circSamples = Math.min(diff, n - diff);
      if (circSamples < minZoneSpacingSamples) {
        tooClose = true;
        break;
      }
    }
    if (tooClose) continue;

    // 진입점 전방 100m 이내 최대 곡률 부호로 코너 좌/우 바깥쪽 판정
    let peakCurv = 0;
    const apexScanSamples = Math.round(100 / ds);
    for (let k = 0; k <= apexScanSamples; k++) {
      const c = samples[(entryIdx + k) % n].curvature;
      if (Math.abs(c) > Math.abs(peakCurv)) peakCurv = c;
    }
    const sideSign: -1 | 1 = peakCurv >= 0 ? 1 : -1;

    // 진입점 이전 직선/완만 접근 구간 길이 측정 (115m 미만이면 시케인/연속 코너 중간이므로 제외)
    let cleanApproachM = 0;
    const maxApproachScan = Math.round(220 / ds);
    for (let k = 1; k <= maxApproachScan; k++) {
      const idx = (entryIdx - k + n) % n;
      if (Math.abs(samples[idx].curvature * 2.0) > 0.011) break;
      cleanApproachM = k * ds;
    }
    if (cleanApproachM < 115) continue;

    acceptedEntries.push(entryIdx);
    const distances: Array<150 | 100 | 50> =
      cleanApproachM >= 165 ? [150, 100, 50] : [100, 50];

    for (const dist of distances) {
      const boardIndex = (entryIdx - Math.round(dist / ds) + n) % n;
      specs.push({
        entryIndex: entryIdx,
        boardIndex,
        distanceM: dist,
        sideSign,
        speedDropKmh,
      });
    }
  }

  return specs;
}

function addBrakingBoards(group: THREE.Group, track: TrackSpline): void {
  const samples = track.samples;
  const specs = computeBrakingBoardSpecs(track);

  const postMat = new THREE.MeshLambertMaterial({ color: 0xe2e8f0 });
  const backMat = new THREE.MeshLambertMaterial({ color: 0x1e293b });
  const boardMaterials: Record<number, THREE.Material[]> = {};

  for (const dist of [150, 100, 50]) {
    const tex = createSignTexture(String(dist), '#f8fafc', '#0f172a', '#e10600', 256, 160);
    const faceMat = new THREE.MeshBasicMaterial({ map: tex });
    boardMaterials[dist] = [backMat, backMat, backMat, backMat, faceMat, faceMat];
  }

  for (const spec of specs) {
    const bs = samples[spec.boardIndex];
    const lat = (spec.sideSign > 0 ? bs.widthRight : bs.widthLeft) + 3.4;
    const wx = bs.position.x + bs.right.x * lat * spec.sideSign;
    const wz = bs.position.z + bs.right.z * lat * spec.sideSign;

    const boardGroup = new THREE.Group();
    boardGroup.position.set(wx, bs.position.y, wz);
    boardGroup.rotation.y = Math.atan2(bs.tangent.x, bs.tangent.z);

    const post = new THREE.Mesh(new THREE.BoxGeometry(0.12, 1.5, 0.12), postMat);
    post.position.y = 0.75;
    const panel = new THREE.Mesh(
      new THREE.BoxGeometry(1.5, 0.95, 0.12),
      boardMaterials[spec.distanceM]
    );
    panel.position.y = 1.65;

    boardGroup.add(post, panel);
    group.add(boardGroup);
  }
}

function addInstancedForestAndVillas(group: THREE.Group, samples: TrackSample[]): void {
  const cypressMax = 280;
  const pineMax = 240;
  const villaMax = 44;

  const trunkGeo = new THREE.CylinderGeometry(0.28, 0.42, 2.2, 5);
  const trunkMat = new THREE.MeshLambertMaterial({ color: 0x5c4033 });
  const cypressGeo = new THREE.ConeGeometry(1.35, 8.8, 6);
  const cypressMat = new THREE.MeshLambertMaterial({ color: 0x1b4d2e, flatShading: true });
  const pineGeo = new THREE.ConeGeometry(2.7, 5.4, 6);
  const pineMat = new THREE.MeshLambertMaterial({ color: 0x2d6a36, flatShading: true });

  const cypressTrunks = new THREE.InstancedMesh(trunkGeo, trunkMat, cypressMax);
  const cypressCrowns = new THREE.InstancedMesh(cypressGeo, cypressMat, cypressMax);
  const pineTrunks = new THREE.InstancedMesh(trunkGeo, trunkMat, pineMax);
  const pineCrowns = new THREE.InstancedMesh(pineGeo, pineMat, pineMax);

  const wallGeo = new THREE.BoxGeometry(8.5, 4.8, 7.2);
  const wallMat = new THREE.MeshLambertMaterial({ color: 0xf1e7d2 });
  const roofGeo = new THREE.ConeGeometry(6.6, 2.8, 4);
  roofGeo.rotateY(Math.PI / 4);
  const roofMat = new THREE.MeshLambertMaterial({ color: 0xc2593f, flatShading: true });

  const villaWalls = new THREE.InstancedMesh(wallGeo, wallMat, villaMax);
  const villaRoofs = new THREE.InstancedMesh(roofGeo, roofMat, villaMax);

  const dummy = new THREE.Object3D();

  // Place Italian Cypresses
  let cPlaced = 0;
  for (let i = 0; i < cypressMax * 2 && cPlaced < cypressMax; i++) {
    const s = samples[(i * 19) % samples.length];
    const side = i % 2 === 0 ? 1 : -1;
    const dist = 38 + ((i * 23) % 75);
    const wx = s.position.x + s.right.x * dist * side;
    const wz = s.position.z + s.right.z * dist * side;
    if (!isClearOfTrack(samples, wx, wz, 35)) continue;

    const scale = 0.85 + ((i * 11) % 9) * 0.08;
    const baseY = Math.max(-0.5, s.position.y * 0.45);

    dummy.position.set(wx, baseY + 1.1 * scale, wz);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.setScalar(scale);
    dummy.updateMatrix();
    cypressTrunks.setMatrixAt(cPlaced, dummy.matrix);

    dummy.position.set(wx, baseY + 5.6 * scale, wz);
    dummy.updateMatrix();
    cypressCrowns.setMatrixAt(cPlaced, dummy.matrix);
    cPlaced++;
  }

  // Place Mediterranean Pines
  let pPlaced = 0;
  for (let i = 0; i < pineMax * 2 && pPlaced < pineMax; i++) {
    const s = samples[(i * 29 + 7) % samples.length];
    const side = i % 2 === 0 ? -1 : 1;
    const dist = 38 + ((i * 31) % 85);
    const wx = s.position.x + s.right.x * dist * side;
    const wz = s.position.z + s.right.z * dist * side;
    if (!isClearOfTrack(samples, wx, wz, 35)) continue;

    const scale = 0.8 + ((i * 17) % 10) * 0.07;
    const baseY = Math.max(-0.5, s.position.y * 0.45);

    dummy.position.set(wx, baseY + 1.1 * scale, wz);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.setScalar(scale);
    dummy.updateMatrix();
    pineTrunks.setMatrixAt(pPlaced, dummy.matrix);

    dummy.position.set(wx, baseY + 4.4 * scale, wz);
    dummy.updateMatrix();
    pineCrowns.setMatrixAt(pPlaced, dummy.matrix);
    pPlaced++;
  }

  // Place Emilia-Romagna Terracotta Villas on outer hillsides
  let vPlaced = 0;
  for (let i = 0; i < villaMax * 3 && vPlaced < villaMax; i++) {
    const s = samples[(i * 41 + 13) % samples.length];
    const side = i % 2 === 0 ? 1 : -1;
    const dist = 95 + ((i * 37) % 140);
    const wx = s.position.x + s.right.x * dist * side;
    const wz = s.position.z + s.right.z * dist * side;
    if (!isClearOfTrack(samples, wx, wz, 82)) continue;

    const scale = 0.9 + (i % 4) * 0.15;
    const rotY = (i * 0.65) % (Math.PI * 2);

    dummy.position.set(wx, 2.2 * scale - 0.4, wz);
    dummy.rotation.set(0, rotY, 0);
    dummy.scale.setScalar(scale);
    dummy.updateMatrix();
    villaWalls.setMatrixAt(vPlaced, dummy.matrix);

    dummy.position.set(wx, 5.8 * scale - 0.4, wz);
    dummy.updateMatrix();
    villaRoofs.setMatrixAt(vPlaced, dummy.matrix);
    vPlaced++;
  }

  cypressTrunks.count = cPlaced;
  cypressCrowns.count = cPlaced;
  pineTrunks.count = pPlaced;
  pineCrowns.count = pPlaced;
  villaWalls.count = vPlaced;
  villaRoofs.count = vPlaced;

  cypressTrunks.instanceMatrix.needsUpdate = true;
  cypressCrowns.instanceMatrix.needsUpdate = true;
  pineTrunks.instanceMatrix.needsUpdate = true;
  pineCrowns.instanceMatrix.needsUpdate = true;
  villaWalls.instanceMatrix.needsUpdate = true;
  villaRoofs.instanceMatrix.needsUpdate = true;

  group.add(
    cypressTrunks,
    cypressCrowns,
    pineTrunks,
    pineCrowns,
    villaWalls,
    villaRoofs
  );
}

/** 스파 아르덴 숲의 울창한 가문비/소나무 숲과 외곽 샬레를 경사 지형에 맞춰 배치한다. */
function addArdennesForestAndChalets(
  group: THREE.Group,
  samples: TrackSample[],
  bounds: TrackEnvBounds
): void {
  const spruceMax = 420;
  const pineMax = 320;
  const chaletMax = 24;

  const trunkGeo = new THREE.CylinderGeometry(0.28, 0.46, 2.5, 5);
  const trunkMat = new THREE.MeshLambertMaterial({ color: 0x4b3426 });
  const spruceGeo = new THREE.ConeGeometry(1.9, 8.6, 6);
  const spruceMat = new THREE.MeshLambertMaterial({ color: 0x164226, flatShading: true });
  const pineGeo = new THREE.ConeGeometry(2.6, 6.4, 6);
  const pineMat = new THREE.MeshLambertMaterial({ color: 0x225832, flatShading: true });

  const spruceTrunks = new THREE.InstancedMesh(trunkGeo, trunkMat, spruceMax);
  const spruceCrowns = new THREE.InstancedMesh(spruceGeo, spruceMat, spruceMax);
  const pineTrunks = new THREE.InstancedMesh(trunkGeo, trunkMat, pineMax);
  const pineCrowns = new THREE.InstancedMesh(pineGeo, pineMat, pineMax);

  const wallGeo = new THREE.BoxGeometry(9.2, 4.6, 7.6);
  const wallMat = new THREE.MeshLambertMaterial({ color: 0xd9cdb8 });
  const roofGeo = new THREE.ConeGeometry(7.0, 3.2, 4);
  roofGeo.rotateY(Math.PI / 4);
  const roofMat = new THREE.MeshLambertMaterial({ color: 0x475569, flatShading: true });

  const chaletWalls = new THREE.InstancedMesh(wallGeo, wallMat, chaletMax);
  const chaletRoofs = new THREE.InstancedMesh(roofGeo, roofMat, chaletMax);
  const dummy = new THREE.Object3D();

  let sPlaced = 0;
  for (let i = 0; i < spruceMax * 2 && sPlaced < spruceMax; i++) {
    const s = samples[(i * 17) % samples.length];
    const side = i % 2 === 0 ? 1 : -1;
    const dist = 39 + ((i * 23) % 92);
    const wx = s.position.x + s.right.x * dist * side;
    const wz = s.position.z + s.right.z * dist * side;
    if (!isClearOfTrack(samples, wx, wz, 36)) continue;

    const scale = 0.85 + ((i * 11) % 10) * 0.08;
    const baseY = Math.max(bounds.minY - 0.5, s.position.y - Math.max(0.4, (dist - 31) * 0.22));

    dummy.position.set(wx, baseY + 1.2 * scale, wz);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.setScalar(scale);
    dummy.updateMatrix();
    spruceTrunks.setMatrixAt(sPlaced, dummy.matrix);

    dummy.position.set(wx, baseY + 5.7 * scale, wz);
    dummy.updateMatrix();
    spruceCrowns.setMatrixAt(sPlaced, dummy.matrix);
    sPlaced++;
  }

  let pPlaced = 0;
  for (let i = 0; i < pineMax * 2 && pPlaced < pineMax; i++) {
    const s = samples[(i * 29 + 11) % samples.length];
    const side = i % 2 === 0 ? -1 : 1;
    const dist = 42 + ((i * 31) % 108);
    const wx = s.position.x + s.right.x * dist * side;
    const wz = s.position.z + s.right.z * dist * side;
    if (!isClearOfTrack(samples, wx, wz, 36)) continue;

    const scale = 0.85 + ((i * 13) % 9) * 0.08;
    const baseY = Math.max(bounds.minY - 0.5, s.position.y - Math.max(0.4, (dist - 31) * 0.24));

    dummy.position.set(wx, baseY + 1.2 * scale, wz);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.setScalar(scale);
    dummy.updateMatrix();
    pineTrunks.setMatrixAt(pPlaced, dummy.matrix);

    dummy.position.set(wx, baseY + 4.8 * scale, wz);
    dummy.updateMatrix();
    pineCrowns.setMatrixAt(pPlaced, dummy.matrix);
    pPlaced++;
  }

  let cPlaced = 0;
  for (let i = 0; i < chaletMax * 3 && cPlaced < chaletMax; i++) {
    const s = samples[(i * 47 + 19) % samples.length];
    const side = i % 2 === 0 ? 1 : -1;
    const dist = 120 + ((i * 41) % 160);
    const wx = s.position.x + s.right.x * dist * side;
    const wz = s.position.z + s.right.z * dist * side;
    if (!isClearOfTrack(samples, wx, wz, 96)) continue;

    const scale = 0.95 + (i % 4) * 0.14;
    const rotY = (i * 0.75) % (Math.PI * 2);
    const baseY = bounds.minY - 0.4;

    dummy.position.set(wx, baseY + 2.3 * scale, wz);
    dummy.rotation.set(0, rotY, 0);
    dummy.scale.setScalar(scale);
    dummy.updateMatrix();
    chaletWalls.setMatrixAt(cPlaced, dummy.matrix);

    dummy.position.set(wx, baseY + 6.1 * scale, wz);
    dummy.updateMatrix();
    chaletRoofs.setMatrixAt(cPlaced, dummy.matrix);
    cPlaced++;
  }

  spruceTrunks.count = sPlaced;
  spruceCrowns.count = sPlaced;
  pineTrunks.count = pPlaced;
  pineCrowns.count = pPlaced;
  chaletWalls.count = cPlaced;
  chaletRoofs.count = cPlaced;

  spruceTrunks.instanceMatrix.needsUpdate = true;
  spruceCrowns.instanceMatrix.needsUpdate = true;
  pineTrunks.instanceMatrix.needsUpdate = true;
  pineCrowns.instanceMatrix.needsUpdate = true;
  chaletWalls.instanceMatrix.needsUpdate = true;
  chaletRoofs.instanceMatrix.needsUpdate = true;

  group.add(
    spruceTrunks,
    spruceCrowns,
    pineTrunks,
    pineCrowns,
    chaletWalls,
    chaletRoofs
  );
}

function addTracksideLightPoles(group: THREE.Group, samples: TrackSample[], count = 48): void {
  const poleGeo = new THREE.CylinderGeometry(0.12, 0.16, 6.5, 6);
  const poleMat = new THREE.MeshLambertMaterial({ color: 0x94a3b8 });
  const headGeo = new THREE.BoxGeometry(1.1, 0.25, 0.45);
  const headMat = new THREE.MeshBasicMaterial({ color: 0xfef08a });

  const poles = new THREE.InstancedMesh(poleGeo, poleMat, count);
  const heads = new THREE.InstancedMesh(headGeo, headMat, count);
  const dummy = new THREE.Object3D();

  let placed = 0;
  const step = Math.floor(samples.length / count);
  for (let i = 0; i < count; i++) {
    const s = samples[(i * step) % samples.length];
    const side = i % 2 === 0 ? 1 : -1;
    const dist = 31.5 * side;
    const wx = s.position.x + s.right.x * dist;
    const wz = s.position.z + s.right.z * dist;
    if (!isClearOfTrack(samples, wx, wz, 28.5)) continue;
    const yaw = Math.atan2(s.tangent.x, s.tangent.z);

    dummy.position.set(wx, s.position.y + 3.25, wz);
    dummy.rotation.set(0, yaw, 0);
    dummy.scale.setScalar(1);
    dummy.updateMatrix();
    poles.setMatrixAt(placed, dummy.matrix);

    dummy.position.set(
      wx - s.right.x * 0.45 * side,
      s.position.y + 6.55,
      wz - s.right.z * 0.45 * side
    );
    dummy.updateMatrix();
    heads.setMatrixAt(placed, dummy.matrix);
    placed++;
  }

  poles.count = placed;
  heads.count = placed;
  poles.instanceMatrix.needsUpdate = true;
  heads.instanceMatrix.needsUpdate = true;
  group.add(poles, heads);
}
