import * as THREE from 'three';
import { computeRacingLineProfile } from '../track/RacingLineOptimizer';
import { TrackSpline } from '../track/TrackSpline';
import type { TrackEnvironmentTheme, TrackSample } from '../track/types';
import { createTrackGroundHeightSampler } from './TrackMeshBuilder';

/** 라스베이거스 MSG 스피어 LED 표면에 실시간 표시할 레이스 상태 정보 */
export interface SphereRaceDisplayInfo {
  sessionLabel: string;
  leaderCode: string;
  leaderTeamColor: string;
  playerPos: number;
  totalRacers: number;
  lap: number;
  raceLaps: number;
  isYellowFlag: boolean;
  isCheckered: boolean;
  isRain: boolean;
  drsActive: boolean;
}

export interface EnvironmentVisuals {
  group: THREE.Group;
  update: (dt: number) => void;
  /** 운량(0~1)과 강우 강도(0~1)에 맞춰 하늘·태양·구름 색조 및 이동 속도를 갱신한다. */
  setWeather: (cloudCover: number, rainIntensity: number) => void;
  /** 라스베이거스 MSG 스피어 등 실시간 레이스 정보 연동 랜드마크를 갱신한다. */
  updateRaceInfo?: (info: SphereRaceDisplayInfo) => void;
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
    const withMap = m as THREE.Material & {
      map?: THREE.Texture | null;
      emissiveMap?: THREE.Texture | null;
    };
    if (withMap.map) textures.add(withMap.map);
    if (withMap.emissiveMap) textures.add(withMap.emissiveMap);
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
  for (let i = 0; i < samples.length; i += 2) {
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
  const sampleGroundY = createTrackGroundHeightSampler(track);
  const skyRadius = Math.max(2350, bounds.boundRadius * 2.35);
  const cloudSpan = Math.max(1950, bounds.boundRadius * 1.55);

  // 1. 그라데이션 스카이 돔, 태양/달·별빛, 이동하는 구름 (서킷 크기에 비례 확장)
  const { skyMat, sunMesh, starsPoints } = addSkyDomeAndSun(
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
    bounds.maxY,
    theme
  );
  let cloudSpeedMult = 1.0;

  const isNight = theme === 'lasvegas';
  const skyDryTint = new THREE.Color(0xffffff);
  const skyCloudyTint = new THREE.Color(isNight ? 0x64748b : 0x94a3b8);
  const skyStormTint = new THREE.Color(isNight ? 0x2a3347 : 0x475569);
  const cloudDryColor = new THREE.Color(isNight ? 0x1d263f : 0xf8fafc);
  const cloudOvercastColor = new THREE.Color(isNight ? 0x161d31 : 0x64748b);
  const cloudStormColor = new THREE.Color(isNight ? 0x0d1322 : 0x283548);

  const animatedCallbacks: Array<(dt: number) => void> = [];
  let updateSphereRaceInfo: ((info: SphereRaceDisplayInfo) => void) | undefined;

  // 2. 테마별 지형(산/언덕/강/도심), 섹터 관중석, 스폰서 브리지, 수목/랜드마크 배치
  if (theme === 'spa') {
    addArdennesHills(group, samples, bounds);
    addPitBuildingAndTower(group, samples, bounds, theme);
    addSectorGrandstands(group, samples, theme, bounds);
    addSponsorBridges(group, samples, theme);
    addBrakingBoards(group, track);
    addArdennesForestAndChalets(group, samples, bounds, sampleGroundY);
  } else if (theme === 'redbullring') {
    addAlpineMountains(group, samples, bounds);
    addPitBuildingAndTower(group, samples, bounds, theme);
    addSectorGrandstands(group, samples, theme, bounds);
    addSponsorBridges(group, samples, theme);
    addBrakingBoards(group, track);
    addAlpineForestAndChalets(group, samples, bounds, sampleGroundY);
  } else if (theme === 'lasvegas') {
    const sphereSite = selectLasVegasSphereSite(samples, bounds);
    addPitBuildingAndTower(group, samples, bounds, theme, track);
    addSectorGrandstands(group, samples, theme, bounds, track, sphereSite);
    addSponsorBridges(group, samples, theme);
    addBrakingBoards(group, track);
    const lvCtrl = addLasVegasCityAndLandmarks(group, samples, bounds, sampleGroundY, sphereSite);
    animatedCallbacks.push(lvCtrl.update);
    updateSphereRaceInfo = lvCtrl.updateRaceInfo;
  } else {
    addSanternoRiver(group, bounds);
    addSurroundingHills(group, samples, bounds);
    addPitBuildingAndTower(group, samples, bounds, theme);
    addSectorGrandstands(group, samples, theme, bounds);
    addSponsorBridges(group, samples, theme);
    addBrakingBoards(group, track);
    addInstancedForestAndVillas(group, samples, sampleGroundY);
  }

  if (theme === 'lasvegas') {
    addLasVegasStreetLights(group, track, sampleGroundY);
  } else {
    addTracksideLightPoles(
      group,
      samples,
      Math.max(40, Math.round(track.totalLength / 105)),
      sampleGroundY,
      false
    );
  }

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
      for (const cb of animatedCallbacks) {
        cb(dt);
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
      if (starsPoints) {
        starsPoints.visible = c < 0.65 && r < 0.25;
      }
      if (r > 0.05) {
        cloudMat.color.copy(cloudOvercastColor).lerp(cloudStormColor, r);
      } else {
        cloudMat.color.copy(cloudDryColor).lerp(cloudOvercastColor, c);
      }
      cloudMat.emissiveIntensity = isNight ? 0.14 * (1 - c * 0.65) : 0.35 * (1 - c * 0.88);
      cloudSpeedMult = 1 + r * 1.45;
    },
    updateRaceInfo: updateSphereRaceInfo,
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
): { skyMat: THREE.MeshBasicMaterial; sunMesh: THREE.Mesh; starsPoints: THREE.Points | null } {
  const skyGeo = new THREE.SphereGeometry(skyRadius, 24, 16);
  const posAttr = skyGeo.getAttribute('position') as THREE.BufferAttribute;
  const colors = new Float32Array(posAttr.count * 3);
  const isNight = theme === 'lasvegas';

  const zenithColor = new THREE.Color(
    isNight ? 0x02040d : theme === 'redbullring' ? 0x1d5fa7 : theme === 'spa' ? 0x205493 : 0x2563a8
  );
  const midColor = new THREE.Color(
    isNight ? 0x091128 : theme === 'redbullring' ? 0x62a9e3 : theme === 'spa' ? 0x6ba6d9 : 0x76b4e6
  );
  const horizonColor = new THREE.Color(
    isNight ? 0x24163e : theme === 'redbullring' ? 0xdff0fc : theme === 'spa' ? 0xd8eaf6 : 0xd5ebfa
  );
  const groundColor = new THREE.Color(
    isNight ? 0x0a0d1a : theme === 'redbullring' ? 0x92bdd9 : theme === 'spa' ? 0x8db3ce : 0x9bc4df
  );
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

  // 방향광(320, 460, -240) 각도와 일치하는 태양 또는 야간 보름달 구체 배치
  const sunDir = new THREE.Vector3(320, 460, -240).normalize();
  const sunRadius = Math.max(isNight ? 42 : 68, skyRadius * (isNight ? 0.017 : 0.029));
  const sunMesh = new THREE.Mesh(
    new THREE.IcosahedronGeometry(sunRadius, 1),
    new THREE.MeshBasicMaterial({ color: isNight ? 0xe2e8f0 : 0xfff3b0, fog: false })
  );
  sunMesh.position.set(centerX, minY, centerZ).addScaledVector(sunDir, skyRadius * 0.83);
  group.add(sunMesh);

  // 야간 서킷 전용 밤하늘 별빛 포인트 클라우드
  let starsPoints: THREE.Points | null = null;
  if (isNight) {
    const starCount = 480;
    const starPos = new Float32Array(starCount * 3);
    for (let i = 0; i < starCount; i++) {
      const theta = ((i * 137.508) % 360) * (Math.PI / 180);
      const u = 0.14 + (((i * 29) % 100) / 100) * 0.82;
      const phi = Math.acos(u);
      const rad = skyRadius * 0.91;
      starPos[i * 3] = centerX + rad * Math.sin(phi) * Math.cos(theta);
      starPos[i * 3 + 1] = minY + rad * Math.cos(phi);
      starPos[i * 3 + 2] = centerZ + rad * Math.sin(phi) * Math.sin(theta);
    }
    const starGeo = new THREE.BufferGeometry();
    starGeo.setAttribute('position', new THREE.BufferAttribute(starPos, 3));
    const starMat = new THREE.PointsMaterial({
      color: 0xe2e8f0,
      size: 6.5,
      sizeAttenuation: true,
      fog: false,
    });
    starsPoints = new THREE.Points(starGeo, starMat);
    group.add(starsPoints);
  }

  return { skyMat, sunMesh, starsPoints };
}

function addDriftingClouds(
  group: THREE.Group,
  centerX: number,
  centerZ: number,
  cloudSpan: number,
  maxY: number,
  theme: TrackEnvironmentTheme = 'imola'
): { clouds: CloudEntry[]; cloudMat: THREE.MeshLambertMaterial } {
  const clouds: CloudEntry[] = [];
  const isNight = theme === 'lasvegas';
  const cloudMat = new THREE.MeshLambertMaterial({
    color: isNight ? 0x1d263f : 0xf8fafc,
    emissive: isNight ? 0x11172a : 0xdbeafe,
    emissiveIntensity: isNight ? 0.14 : 0.35,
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

/** 이몰라 서킷 북쪽 외곽(트랙 바운딩 박스 바깥쪽)을 따라 흐르는 산테르노 강을 배치한다. */
function addSanternoRiver(group: THREE.Group, bounds: TrackEnvBounds): void {
  // Winding Santerno river just north of the circuit perimeter
  const spanHalf = Math.max(1650, bounds.halfSpanX * 1.65);
  const baseZ = bounds.centerZ - bounds.halfSpanZ - 160;
  const riverPts: THREE.Vector3[] = [];
  for (let i = 0; i <= 32; i++) {
    const u = i / 32;
    const x = bounds.centerX - spanHalf + u * spanHalf * 2;
    const dx = Math.abs(x - bounds.centerX);
    const z =
      baseZ + Math.sin(i * 0.42) * 34 - Math.max(0, (dx - bounds.halfSpanX * 0.85) * 0.08);
    riverPts.push(new THREE.Vector3(x, bounds.minY - 0.32, z));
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

  group.add(buildRibbon(54, bounds.minY - 0.45, 0xb8a47c)); // sandy riverbanks
  group.add(buildRibbon(34, bounds.minY - 0.32, 0x2b7cb8)); // Santerno river water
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

/** 레드불 링(오스트리아 슈타이어마르크 알프스) 초원 구릉과 설산 봉우리 외곽 산맥을 배치한다. */
function addAlpineMountains(
  group: THREE.Group,
  samples: TrackSample[],
  bounds: TrackEnvBounds
): void {
  const hillGeo = new THREE.ConeGeometry(1, 1, 7);
  const meadowHillMat = new THREE.MeshLambertMaterial({ color: 0x3b7a3d, flatShading: true });
  const slatePeakMat = new THREE.MeshLambertMaterial({ color: 0x5c6f7e, flatShading: true });
  const snowCapMat = new THREE.MeshLambertMaterial({ color: 0xf1f5f9, flatShading: true });

  const placeAlpinePeak = (
    initX: number,
    initZ: number,
    r: number,
    h: number,
    rotY: number,
    mat: THREE.Material,
    yBase: number,
    withSnowCap: boolean
  ): void => {
    let x = initX;
    let z = initZ;
    // 알프스 원뿔 기저부가 트랙 숄더/노반까지 절대 침범하지 않도록 반경 + 165m 안전 이격 확보
    const minClearance = r + 165;
    let ok = false;
    for (let attempt = 0; attempt < 9; attempt++) {
      if (isClearOfTrack(samples, x, z, minClearance)) {
        ok = true;
        break;
      }
      x = bounds.centerX + (x - bounds.centerX) * 1.15;
      z = bounds.centerZ + (z - bounds.centerZ) * 1.15;
    }
    if (!ok) return;

    const base = new THREE.Mesh(hillGeo, mat);
    base.position.set(x, h * 0.42 + yBase, z);
    base.scale.set(r, h, r * 0.92);
    base.rotation.y = rotY;
    group.add(base);

    if (withSnowCap) {
      const cap = new THREE.Mesh(hillGeo, snowCapMat);
      cap.position.set(x, h * 0.78 + yBase, z);
      cap.scale.set(r * 0.36, h * 0.34, r * 0.36 * 0.92);
      cap.rotation.y = rotY;
      group.add(cap);
    }
  };

  // 근거리 슈타이어마르크 초원 구릉
  for (let i = 0; i < 32; i++) {
    const angle = (i / 32) * Math.PI * 2 + 0.08;
    const radiusX = bounds.halfSpanX + 340 + ((i * 67) % 300);
    const radiusZ = bounds.halfSpanZ + 320 + ((i * 53) % 280);
    const x = bounds.centerX + Math.cos(angle) * radiusX;
    const z = bounds.centerZ + Math.sin(angle) * radiusZ;
    const h = 95 + ((i * 41) % 85);
    const r = 215 + ((i * 43) % 120);
    placeAlpinePeak(x, z, r, h, i * 0.85, meadowHillMat, bounds.minY - 3, false);
  }

  // 원거리 알프스 설산 봉우리
  for (let i = 0; i < 28; i++) {
    const angle = (i / 28) * Math.PI * 2;
    const radiusX = bounds.halfSpanX + 760 + ((i * 97) % 420);
    const radiusZ = bounds.halfSpanZ + 720 + ((i * 83) % 420);
    const x = bounds.centerX + Math.cos(angle) * radiusX;
    const z = bounds.centerZ + Math.sin(angle) * radiusZ;
    const h = 210 + ((i * 59) % 150);
    const r = 320 + ((i * 71) % 150);
    placeAlpinePeak(x, z, r, h, i * 1.15, slatePeakMat, bounds.minY - 6, true);
  }
}

function addPitBuildingAndTower(
  group: THREE.Group,
  samples: TrackSample[],
  bounds: TrackEnvBounds,
  theme: TrackEnvironmentTheme = 'imola',
  track?: TrackSpline
): void {
  const isVegas = theme === 'lasvegas';
  if (isVegas && track) {
    // 라스베이거스 Grand Prix Plaza: 좌측 11개 팀 개러지(s ∈ [-165, -15]) 바로 뒤쪽에 대형 F1 피트빌딩 배치
    const total = track.totalLength;
    const n = samples.length;
    const centerS = ((total - 90) % total + total) % total;
    const idx = Math.floor((centerS / total) * n) % n;
    const anchor = samples[idx];
    const yaw = Math.atan2(anchor.tangent.x, anchor.tangent.z);
    const pitPosX = anchor.position.x - anchor.right.x * 40;
    const pitPosZ = anchor.position.z - anchor.right.z * 40;
    if (!isClearOfTrack(samples, pitPosX, pitPosZ, 30)) return;

    const pitGroup = new THREE.Group();
    pitGroup.position.set(anchor.position.x, anchor.position.y, anchor.position.z);
    pitGroup.rotation.y = yaw;

    const plinthMat = new THREE.MeshLambertMaterial({ color: 0x1e293b });
    const facadeMat = new THREE.MeshLambertMaterial({ color: 0x111827 });
    const glassMat = new THREE.MeshLambertMaterial({
      color: 0x38bdf8,
      emissive: 0x0284c7,
      emissiveIntensity: 0.32,
    });
    const trimMat = new THREE.MeshLambertMaterial({
      color: 0xf43f5e,
      emissive: 0xbe123c,
      emissiveIntensity: 0.45,
    });
    const neonCrownMat = new THREE.MeshBasicMaterial({ color: 0x0ea5e9 });

    const plinthH = Math.max(2.0, anchor.position.y - (bounds.minY - 1.6));
    const bldgPlinth = new THREE.Mesh(new THREE.BoxGeometry(17.0, plinthH, 174), plinthMat);
    bldgPlinth.position.set(40.5, -plinthH * 0.5, 0);
    // 본선 좌측(+X) 개러지 뒷면(x≈31m)과 자연스럽게 맞닿는 3층 패독 클럽 피트빌딩
    const building = new THREE.Mesh(new THREE.BoxGeometry(16, 12.5, 170), facadeMat);
    building.position.set(40.5, 6.25, 0);
    const roofTrim = new THREE.Mesh(new THREE.BoxGeometry(17.0, 1.0, 172), trimMat);
    roofTrim.position.set(40.5, 13.0, 0);
    const neonCrown = new THREE.Mesh(new THREE.BoxGeometry(17.4, 0.38, 172.6), neonCrownMat);
    neonCrown.position.set(40.5, 13.7, 0);
    const vipGlass2 = new THREE.Mesh(new THREE.BoxGeometry(0.4, 2.2, 162), glassMat);
    vipGlass2.position.set(32.4, 7.2, 0);
    const vipGlass3 = new THREE.Mesh(new THREE.BoxGeometry(0.4, 2.2, 162), glassMat);
    vipGlass3.position.set(32.4, 10.6, 0);

    // Grand Prix Plaza 레이스 컨트롤 타워 (Harmon/Koval 교차로 측)
    const towerBase = new THREE.Mesh(new THREE.BoxGeometry(10, 21, 13), facadeMat);
    towerBase.position.set(41, 10.5, -92);
    const towerCab = new THREE.Mesh(new THREE.BoxGeometry(11.6, 4.6, 14.4), glassMat);
    towerCab.position.set(41, 22.8, -92);
    const towerRoof = new THREE.Mesh(new THREE.BoxGeometry(12.4, 1.1, 15.2), trimMat);
    towerRoof.position.set(41, 25.6, -92);

    pitGroup.add(
      bldgPlinth,
      building,
      roofTrim,
      neonCrown,
      vipGlass2,
      vipGlass3,
      towerBase,
      towerCab,
      towerRoof
    );
    group.add(pitGroup);
    return;
  }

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
  const plinthMat = new THREE.MeshLambertMaterial({ color: 0x475569 });
  const bayMat = new THREE.MeshLambertMaterial({ color: 0x0f172a });
  const glassMat = new THREE.MeshLambertMaterial({
    color: 0x38bdf8,
    emissive: 0x0ea5e9,
    emissiveIntensity: 0.18,
  });

  // 고지대 홈 스트레이트에서도 건물이 바닥과 이어지도록 콘크리트 기초 플랫폼 연장
  const plinthH = Math.max(2.0, start.position.y - (bounds.minY - 1.6));
  const bldgPlinth = new THREE.Mesh(new THREE.BoxGeometry(15.4, plinthH, 130.6), plinthMat);
  bldgPlinth.position.set(40, -plinthH * 0.5, 0);
  const towerPlinth = new THREE.Mesh(new THREE.BoxGeometry(10.4, plinthH, 13.4), plinthMat);
  towerPlinth.position.set(41, -plinthH * 0.5, -76);
  pitGroup.add(bldgPlinth, towerPlinth);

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
  theme: TrackEnvironmentTheme,
  bounds: TrackEnvBounds,
  track?: TrackSpline,
  sphereExclusion?: { x: number; z: number; radius: number }
): void {
  const specs: Array<{ t: number; color: number; forceSide?: -1 | 1 }> =
    theme === 'spa'
      ? [
          { t: 0.11, color: 0xe10600 }, // Eau Rouge / Raidillon
          { t: 0.27, color: 0xfacc15 }, // Les Combes
          { t: 0.49, color: 0x2563eb }, // Pouhon
          { t: 0.94, color: 0x16a34a }, // Bus Stop Chicane
        ]
      : theme === 'redbullring'
        ? [
            { t: 0.07, color: 0xe11d48 }, // T1 Niki Lauda Kurve
            { t: 0.29, color: 0xfacc15 }, // T3 Remus Hairpin
            { t: 0.49, color: 0x2563eb }, // T4 Schlossgold
            { t: 0.85, color: 0x16a34a }, // T9-T10 Rindt / Final
          ]
        : theme === 'lasvegas'
          ? [
              // East Harmon Zone (T2~T4 펜스 바로 뒤)
              { t: 0.045, color: 0xec4899, forceSide: 1 },
              { t: 0.085, color: 0x06b6d4, forceSide: -1 },
              { t: 0.135, color: 0xfacc15, forceSide: 1 },
              // Koval Zone (T4~T5 양측)
              { t: 0.185, color: 0xe11d48, forceSide: 1 },
              { t: 0.235, color: 0x38bdf8, forceSide: -1 },
              // T-Mobile Sphere Zone (T5~T9 외곽·내측)
              { t: 0.275, color: 0xa855f7, forceSide: 1 },
              { t: 0.315, color: 0xec4899, forceSide: 1 },
              { t: 0.355, color: 0x06b6d4, forceSide: 1 },
              { t: 0.41, color: 0xfacc15, forceSide: 1 },
              // Sands Ave Zone (T10~T12)
              { t: 0.48, color: 0x38bdf8, forceSide: -1 },
              { t: 0.56, color: 0xe11d48, forceSide: 1 },
              // Strip Zone (T12~T14)
              { t: 0.64, color: 0xfacc15, forceSide: -1 },
              { t: 0.74, color: 0x06b6d4, forceSide: -1 },
              { t: 0.81, color: 0xec4899, forceSide: -1 },
              // West Harmon / Lewis Hamilton Zone (T14~T17)
              { t: 0.865, color: 0xe11d48, forceSide: 1 },
              { t: 0.915, color: 0x38bdf8, forceSide: 1 },
            ]
          : [
              { t: 0.30, color: 0x2563eb }, // Tosa Hairpin
              { t: 0.56, color: 0x16a34a }, // Acque Minerali
              { t: 0.82, color: 0xdc2626 }, // Rivazza
            ];

  const isVegas = theme === 'lasvegas';
  const baseMat = new THREE.MeshLambertMaterial({
    color: isVegas ? 0x1e293b : 0x475569,
    emissive: isVegas ? 0x090e1a : 0x000000,
  });
  const tierMat = new THREE.MeshLambertMaterial({
    color: isVegas ? 0x334155 : 0x64748b,
    emissive: isVegas ? 0x0f172a : 0x000000,
  });
  const plinthMat = new THREE.MeshLambertMaterial({ color: isVegas ? 0x1e293b : 0x334155 });
  const pitSign = track ? track.getPitSideSign() : 1;
  const pitEntryOpenStartS = (track ? track.getPitEntryStartS(-255) : -255) - 20;
  const pitExitEndS = track ? track.getPitExitEndS(120) : 100;
  const totalLen = track ? track.totalLength : 5000;

  for (const spec of specs) {
    const idx = Math.floor(spec.t * samples.length) % samples.length;
    const s = samples[idx];
    const sSigned = s.s > totalLen * 0.5 ? s.s - totalLen : s.s;

    // 라스베이거스: 시가지 펜스(width + 3m) 바로 뒤에 밀착 배치 / 일반 서킷: 30.5m 가드레일 뒤 배치
    const preferSide: -1 | 1 = spec.forceSide ?? (s.curvature >= 0 ? 1 : -1);
    let chosenSide: -1 | 1 | null = null;
    for (const side of [preferSide, (preferSide === 1 ? -1 : 1)] as const) {
      if (isVegas && side === pitSign && sSigned >= pitEntryOpenStartS && sSigned <= pitExitEndS + 25) {
        continue;
      }
      const edgeW = side < 0 ? s.widthLeft : s.widthRight;
      const offsetDist = isVegas ? edgeW + 13.5 : 40;
      const clearDist = isVegas ? edgeW + 9.5 : 33;
      const wx = s.position.x + s.right.x * offsetDist * side;
      const wz = s.position.z + s.right.z * offsetDist * side;
      if (
        sphereExclusion &&
        Math.hypot(wx - sphereExclusion.x, wz - sphereExclusion.z) < sphereExclusion.radius + 14
      ) {
        continue;
      }
      if (isClearOfTrack(samples, wx, wz, clearDist)) {
        chosenSide = side;
        break;
      }
    }
    if (chosenSide === null) continue;

    const standGroup = new THREE.Group();
    const edgeW = chosenSide < 0 ? s.widthLeft : s.widthRight;
    const offsetDist = isVegas ? edgeW + 13.5 : 40;
    const wx = s.position.x + s.right.x * offsetDist * chosenSide;
    const wz = s.position.z + s.right.z * offsetDist * chosenSide;
    const standY = s.position.y - 0.5;
    standGroup.position.set(wx, standY, wz);
    standGroup.rotation.y = Math.atan2(s.tangent.x, s.tangent.z);

    // 고저차 언덕 위 관중석 하단이 공중에 떠 보이지 않도록 바닥까지 기초 플랫폼 옹벽 연장
    const plinthH = Math.max(2.0, standY - (bounds.minY - 1.6));
    const plinth = new THREE.Mesh(new THREE.BoxGeometry(11.4, plinthH, 43.4), plinthMat);
    plinth.position.y = -plinthH * 0.5;
    const deck = new THREE.Mesh(new THREE.BoxGeometry(12.2, 0.55, 44.2), baseMat);
    deck.position.y = 0;

    const roofMat = new THREE.MeshLambertMaterial({
      color: spec.color,
      emissive: isVegas ? spec.color : 0x000000,
      emissiveIntensity: isVegas ? 0.25 : 0,
    });
    const base = new THREE.Mesh(new THREE.BoxGeometry(10, 4.5, 42), baseMat);
    base.position.y = 2.25;
    const tier = new THREE.Mesh(new THREE.BoxGeometry(7, 3.2, 42), tierMat);
    tier.position.set(chosenSide * 1.5, 5.5, 0);
    const roof = new THREE.Mesh(new THREE.BoxGeometry(12, 0.7, 44), roofMat);
    roof.position.set(0, 8.6, 0);

    standGroup.add(plinth, deck, base, tier, roof);
    if (isVegas) {
      // 야간 관중석 내부 계단 조명 스트립 (과하지 않은 은은한 관중석 실루엣)
      const glowStripMat = new THREE.MeshBasicMaterial({ color: 0xe2e8f0 });
      const glowStrip = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.22, 40), glowStripMat);
      glowStrip.position.set(-chosenSide * 4.9, 8.15, 0);
      standGroup.add(glowStrip);
    }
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
      : theme === 'redbullring'
        ? [
            { t: 0.04, label: 'AUSTRIAN GP', bg: '#111827', fg: '#f8fafc', accent: '#ef4444' },
            { t: 0.18, label: 'RED BULL RING', bg: '#1e1b4b', fg: '#facc15', accent: '#e11d48' },
            { t: 0.40, label: 'STYRIA ALPS', bg: '#064e3b', fg: '#ffffff', accent: '#34d399' },
            { t: 0.88, label: 'SPIELBERG F1', bg: '#7f1d1d', fg: '#fef2f2', accent: '#facc15' },
          ]
        : theme === 'lasvegas'
          ? [
              { t: 0.08, label: 'LAS VEGAS GP', bg: '#090d1e', fg: '#facc15', accent: '#ec4899' },
              { t: 0.28, label: 'SPHERE SECTOR', bg: '#0f172a', fg: '#38bdf8', accent: '#a855f7' },
              { t: 0.66, label: 'THE STRIP · NIGHT', bg: '#1e1b4b', fg: '#ffffff', accent: '#f43f5e' },
              { t: 0.89, label: 'NEVADA APEX F1', bg: '#090d1e', fg: '#34d399', accent: '#facc15' },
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

    const pillarGeo = new THREE.BoxGeometry(0.8, 11.6, 0.8);
    const pLeft = new THREE.Mesh(pillarGeo, steelMat);
    pLeft.position.set(span * 0.5, 1.8, 0);
    const pRight = new THREE.Mesh(pillarGeo, steelMat);
    pRight.position.set(-span * 0.5, 1.8, 0);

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

function addInstancedForestAndVillas(
  group: THREE.Group,
  samples: TrackSample[],
  sampleGroundY: (wx: number, wz: number) => number
): void {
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

  const plinthGeo = new THREE.BoxGeometry(9.3, 8.0, 8.0);
  const plinthMat = new THREE.MeshLambertMaterial({ color: 0x64748b });
  const wallGeo = new THREE.BoxGeometry(8.5, 4.8, 7.2);
  const wallMat = new THREE.MeshLambertMaterial({ color: 0xf1e7d2 });
  const roofGeo = new THREE.ConeGeometry(6.6, 2.8, 4);
  roofGeo.rotateY(Math.PI / 4);
  const roofMat = new THREE.MeshLambertMaterial({ color: 0xc2593f, flatShading: true });

  const villaPlinths = new THREE.InstancedMesh(plinthGeo, plinthMat, villaMax);
  const villaWalls = new THREE.InstancedMesh(wallGeo, wallMat, villaMax);
  const villaRoofs = new THREE.InstancedMesh(roofGeo, roofMat, villaMax);

  const dummy = new THREE.Object3D();

  // Place Italian Cypresses (실제 바닥 높이에 밀착)
  let cPlaced = 0;
  for (let i = 0; i < cypressMax * 2 && cPlaced < cypressMax; i++) {
    const s = samples[(i * 19) % samples.length];
    const side = i % 2 === 0 ? 1 : -1;
    const dist = 38 + ((i * 23) % 75);
    const wx = s.position.x + s.right.x * dist * side;
    const wz = s.position.z + s.right.z * dist * side;
    if (!isClearOfTrack(samples, wx, wz, 35)) continue;

    const scale = 0.85 + ((i * 11) % 9) * 0.08;
    const baseY = sampleGroundY(wx, wz) - 0.25;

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

  // Place Mediterranean Pines (실제 바닥 높이에 밀착)
  let pPlaced = 0;
  for (let i = 0; i < pineMax * 2 && pPlaced < pineMax; i++) {
    const s = samples[(i * 29 + 7) % samples.length];
    const side = i % 2 === 0 ? -1 : 1;
    const dist = 38 + ((i * 31) % 85);
    const wx = s.position.x + s.right.x * dist * side;
    const wz = s.position.z + s.right.z * dist * side;
    if (!isClearOfTrack(samples, wx, wz, 35)) continue;

    const scale = 0.8 + ((i * 17) % 10) * 0.07;
    const baseY = sampleGroundY(wx, wz) - 0.25;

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

  // Place Emilia-Romagna Terracotta Villas with stone plinth foundations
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
    const baseY = sampleGroundY(wx, wz);

    dummy.position.set(wx, baseY - 3.85 * scale, wz);
    dummy.rotation.set(0, rotY, 0);
    dummy.scale.setScalar(scale);
    dummy.updateMatrix();
    villaPlinths.setMatrixAt(vPlaced, dummy.matrix);

    dummy.position.set(wx, baseY + 2.4 * scale, wz);
    dummy.updateMatrix();
    villaWalls.setMatrixAt(vPlaced, dummy.matrix);

    dummy.position.set(wx, baseY + 6.0 * scale, wz);
    dummy.updateMatrix();
    villaRoofs.setMatrixAt(vPlaced, dummy.matrix);
    vPlaced++;
  }

  cypressTrunks.count = cPlaced;
  cypressCrowns.count = cPlaced;
  pineTrunks.count = pPlaced;
  pineCrowns.count = pPlaced;
  villaPlinths.count = vPlaced;
  villaWalls.count = vPlaced;
  villaRoofs.count = vPlaced;

  cypressTrunks.instanceMatrix.needsUpdate = true;
  cypressCrowns.instanceMatrix.needsUpdate = true;
  pineTrunks.instanceMatrix.needsUpdate = true;
  pineCrowns.instanceMatrix.needsUpdate = true;
  villaPlinths.instanceMatrix.needsUpdate = true;
  villaWalls.instanceMatrix.needsUpdate = true;
  villaRoofs.instanceMatrix.needsUpdate = true;

  group.add(
    cypressTrunks,
    cypressCrowns,
    pineTrunks,
    pineCrowns,
    villaPlinths,
    villaWalls,
    villaRoofs
  );
}

/** 스파 아르덴 숲의 울창한 가문비/소나무 숲과 외곽 샬레를 실제 바닥 높이 및 기초대에 맞춰 배치한다. */
function addArdennesForestAndChalets(
  group: THREE.Group,
  samples: TrackSample[],
  _bounds: TrackEnvBounds,
  sampleGroundY: (wx: number, wz: number) => number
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

  const plinthGeo = new THREE.BoxGeometry(10.0, 8.0, 8.4);
  const plinthMat = new THREE.MeshLambertMaterial({ color: 0x64748b });
  const wallGeo = new THREE.BoxGeometry(9.2, 4.6, 7.6);
  const wallMat = new THREE.MeshLambertMaterial({ color: 0xd9cdb8 });
  const roofGeo = new THREE.ConeGeometry(7.0, 3.2, 4);
  roofGeo.rotateY(Math.PI / 4);
  const roofMat = new THREE.MeshLambertMaterial({ color: 0x475569, flatShading: true });

  const chaletPlinths = new THREE.InstancedMesh(plinthGeo, plinthMat, chaletMax);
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
    const baseY = sampleGroundY(wx, wz) - 0.25;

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
    const baseY = sampleGroundY(wx, wz) - 0.25;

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
    const baseY = sampleGroundY(wx, wz);

    dummy.position.set(wx, baseY - 3.85 * scale, wz);
    dummy.rotation.set(0, rotY, 0);
    dummy.scale.setScalar(scale);
    dummy.updateMatrix();
    chaletPlinths.setMatrixAt(cPlaced, dummy.matrix);

    dummy.position.set(wx, baseY + 2.3 * scale, wz);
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
  chaletPlinths.count = cPlaced;
  chaletWalls.count = cPlaced;
  chaletRoofs.count = cPlaced;

  spruceTrunks.instanceMatrix.needsUpdate = true;
  spruceCrowns.instanceMatrix.needsUpdate = true;
  pineTrunks.instanceMatrix.needsUpdate = true;
  pineCrowns.instanceMatrix.needsUpdate = true;
  chaletPlinths.instanceMatrix.needsUpdate = true;
  chaletWalls.instanceMatrix.needsUpdate = true;
  chaletRoofs.instanceMatrix.needsUpdate = true;

  group.add(
    spruceTrunks,
    spruceCrowns,
    pineTrunks,
    pineCrowns,
    chaletPlinths,
    chaletWalls,
    chaletRoofs
  );
}

/** 레드불 링 알파인 침엽수림·목조 샬레·중앙 언덕 랜드마크 파빌리온을 실제 바닥 높이 및 기초대에 맞춰 배치한다. */
function addAlpineForestAndChalets(
  group: THREE.Group,
  samples: TrackSample[],
  bounds: TrackEnvBounds,
  sampleGroundY: (wx: number, wz: number) => number
): void {
  const spruceMax = 440;
  const chaletMax = 38;

  const trunkGeo = new THREE.CylinderGeometry(0.42, 0.65, 2.5, 6);
  const trunkMat = new THREE.MeshLambertMaterial({ color: 0x4b3621 });
  const spruceGeo = new THREE.ConeGeometry(2.6, 8.6, 7);
  const spruceMat = new THREE.MeshLambertMaterial({ color: 0x1b4d3e });
  const chaletPlinthGeo = new THREE.BoxGeometry(10.4, 8.0, 8.6);
  const chaletPlinthMat = new THREE.MeshLambertMaterial({ color: 0x64748b });
  const chaletWallGeo = new THREE.BoxGeometry(9.6, 4.8, 7.8);
  const chaletWallMat = new THREE.MeshLambertMaterial({ color: 0xece3d2 });
  const chaletRoofGeo = new THREE.ConeGeometry(7.2, 3.4, 4);
  chaletRoofGeo.rotateY(Math.PI / 4);
  const chaletRoofMat = new THREE.MeshLambertMaterial({ color: 0x991b1b, flatShading: true });

  const trunks = new THREE.InstancedMesh(trunkGeo, trunkMat, spruceMax);
  const crowns = new THREE.InstancedMesh(spruceGeo, spruceMat, spruceMax);
  const plinths = new THREE.InstancedMesh(chaletPlinthGeo, chaletPlinthMat, chaletMax);
  const walls = new THREE.InstancedMesh(chaletWallGeo, chaletWallMat, chaletMax);
  const roofs = new THREE.InstancedMesh(chaletRoofGeo, chaletRoofMat, chaletMax);
  const dummy = new THREE.Object3D();

  let tPlaced = 0;
  for (let i = 0; i < spruceMax * 2 && tPlaced < spruceMax; i++) {
    const s = samples[(i * 19) % samples.length];
    const side = i % 2 === 0 ? 1 : -1;
    const dist = 42 + ((i * 29) % 105);
    const wx = s.position.x + s.right.x * dist * side;
    const wz = s.position.z + s.right.z * dist * side;
    if (!isClearOfTrack(samples, wx, wz, 37)) continue;

    const scale = 0.85 + ((i * 11) % 9) * 0.08;
    const baseY = sampleGroundY(wx, wz) - 0.25;
    dummy.position.set(wx, baseY + 1.2 * scale, wz);
    dummy.rotation.set(0, 0, 0);
    dummy.scale.setScalar(scale);
    dummy.updateMatrix();
    trunks.setMatrixAt(tPlaced, dummy.matrix);

    dummy.position.set(wx, baseY + 5.6 * scale, wz);
    dummy.updateMatrix();
    crowns.setMatrixAt(tPlaced, dummy.matrix);
    tPlaced++;
  }

  let cPlaced = 0;
  for (let i = 0; i < chaletMax * 3 && cPlaced < chaletMax; i++) {
    const s = samples[(i * 43 + 13) % samples.length];
    const side = i % 2 === 0 ? 1 : -1;
    const dist = 110 + ((i * 37) % 150);
    const wx = s.position.x + s.right.x * dist * side;
    const wz = s.position.z + s.right.z * dist * side;
    if (!isClearOfTrack(samples, wx, wz, 88)) continue;

    const scale = 0.95 + (i % 4) * 0.14;
    const rotY = (i * 0.68) % (Math.PI * 2);
    const baseY = sampleGroundY(wx, wz);

    dummy.position.set(wx, baseY - 3.85 * scale, wz);
    dummy.rotation.set(0, rotY, 0);
    dummy.scale.setScalar(scale);
    dummy.updateMatrix();
    plinths.setMatrixAt(cPlaced, dummy.matrix);

    dummy.position.set(wx, baseY + 2.4 * scale, wz);
    dummy.updateMatrix();
    walls.setMatrixAt(cPlaced, dummy.matrix);

    dummy.position.set(wx, baseY + 6.4 * scale, wz);
    dummy.updateMatrix();
    roofs.setMatrixAt(cPlaced, dummy.matrix);
    cPlaced++;
  }

  trunks.count = tPlaced;
  crowns.count = tPlaced;
  plinths.count = cPlaced;
  walls.count = cPlaced;
  roofs.count = cPlaced;
  trunks.instanceMatrix.needsUpdate = true;
  crowns.instanceMatrix.needsUpdate = true;
  plinths.instanceMatrix.needsUpdate = true;
  walls.instanceMatrix.needsUpdate = true;
  roofs.instanceMatrix.needsUpdate = true;
  group.add(trunks, crowns, plinths, walls, roofs);

  // 중앙 내야 여유 공간에 레드불 링 상징 황금 아치·전망 파빌리온 랜드마크 배치
  const landmarkX = bounds.centerX + 35;
  const landmarkZ = bounds.centerZ - 15;
  if (isClearOfTrack(samples, landmarkX, landmarkZ, 75)) {
    const baseG = sampleGroundY(landmarkX, landmarkZ);
    const mound = new THREE.Mesh(
      new THREE.CylinderGeometry(18, 28, 10, 12),
      new THREE.MeshLambertMaterial({ color: 0x3b7a3d })
    );
    mound.position.set(landmarkX, baseG + 3.0, landmarkZ);
    const ringArch = new THREE.Mesh(
      new THREE.TorusGeometry(9.5, 1.15, 8, 24, Math.PI),
      new THREE.MeshLambertMaterial({ color: 0xe11d48 })
    );
    ringArch.position.set(landmarkX, baseG + 9.5, landmarkZ);
    const goldDisc = new THREE.Mesh(
      new THREE.CylinderGeometry(4.2, 4.2, 0.9, 16),
      new THREE.MeshLambertMaterial({ color: 0xfacc15 })
    );
    goldDisc.rotation.x = Math.PI / 2;
    goldDisc.position.set(landmarkX, baseG + 13.5, landmarkZ);
    group.add(mound, ringArch, goldDisc);
  }
}

/** 라스베이거스 도심 고층 빌딩용 차분한 야간 발광 창문 캔버스 텍스처를 생성한다. */
function createBuildingWindowTexture(accentHex: string, bgHex = '#050812'): THREE.CanvasTexture {
  if (typeof document === 'undefined') {
    return new THREE.CanvasTexture(new Uint8Array([15, 23, 42, 255]) as unknown as HTMLCanvasElement);
  }
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 256;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = bgHex;
    ctx.fillRect(0, 0, 128, 256);
    const cols = 8;
    const rows = 20;
    const cw = 128 / cols;
    const ch = 256 / rows;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const hash = (r * 31 + c * 17 + r * c * 7) % 13;
        if (hash < 8) {
          ctx.fillStyle = '#090e1b';
        } else if (hash < 11) {
          ctx.fillStyle = accentHex;
        } else {
          ctx.fillStyle = '#cbd5e1';
        }
        ctx.fillRect(c * cw + 3, r * ch + 4, cw - 6, ch - 8);
      }
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  return tex;
}

/** T05~T09 내부 부지에서 반경 74m 대형 MSG 스피어를 배치할 최적 안전 좌표를 산출한다. */
function selectLasVegasSphereSite(
  samples: TrackSample[],
  bounds: TrackEnvBounds
): { x: number; z: number; radius: number } {
  const n = samples.length;
  const radius = 74;
  let sphereX = bounds.centerX - bounds.halfSpanX * 0.48;
  let sphereZ = bounds.centerZ - bounds.halfSpanZ * 0.42;

  for (const tCand of [0.38, 0.30, 0.28, 0.40, 0.32]) {
    const s = samples[Math.floor(tCand * n) % n];
    for (const dist of [155, 165, 145, 175, 130]) {
      const cx = s.position.x - s.right.x * dist;
      const cz = s.position.z - s.right.z * dist;
      if (isClearOfTrack(samples, cx, cz, radius + 24)) {
        sphereX = cx;
        sphereZ = cz;
        return { x: sphereX, z: sphereZ, radius };
      }
    }
  }
  return { x: sphereX, z: sphereZ, radius };
}

/**
 * 라스베이거스 나이트 레이스 전용 항공지도 기반 도심 카지노·호텔군(Wynn/Venetian/Caesars/LINQ/Bellagio/Paris/Cosmopolitan/PH/ARIA/Topgolf/Virgin)
 * 과 지면 매립형 대형 MSG 스피어(실시간 레이스 정보·이모지 쇼)를 배치한다.
 */
function addLasVegasCityAndLandmarks(
  group: THREE.Group,
  samples: TrackSample[],
  _bounds: TrackEnvBounds,
  sampleGroundY: (wx: number, wz: number) => number,
  sphereSite: { x: number; z: number; radius: number }
): { update: (dt: number) => void; updateRaceInfo: (info: SphereRaceDisplayInfo) => void } {
  const n = samples.length;
  const sphereX = sphereSite.x;
  const sphereZ = sphereSite.z;
  const SPHERE_RADIUS = sphereSite.radius;
  const sphereBaseY = sampleGroundY(sphereX, sphereZ);

  // 1. 대형 MSG 스피어 — 실제처럼 구 하단 약 29%가 지면에 묻힌 돔 형태 + 원형 플라자 기단 림
  const pedestal = new THREE.Mesh(
    new THREE.CylinderGeometry(SPHERE_RADIUS * 0.92, SPHERE_RADIUS * 0.98, 2.8, 40),
    new THREE.MeshLambertMaterial({ color: 0x151c2e })
  );
  pedestal.position.set(sphereX, sphereBaseY + 1.1, sphereZ);
  const neonBaseRing = new THREE.Mesh(
    new THREE.TorusGeometry(SPHERE_RADIUS * 0.925, 0.85, 8, 56),
    new THREE.MeshBasicMaterial({ color: 0x0ea5e9 })
  );
  neonBaseRing.rotation.x = Math.PI / 2;
  neonBaseRing.position.set(sphereX, sphereBaseY + 2.55, sphereZ);
  group.add(pedestal, neonBaseRing);

  // MSG Sphere 실시간 LED 캔버스 텍스처 (180° 대칭 2면 렌더, 지상 노출 영역 y∈[0.16h, 0.58h] 중심 배치)
  let sphereMesh: THREE.Mesh;
  let redrawSphereCanvas: ((elapsed: number) => void) | null = null;
  let latestInfo: SphereRaceDisplayInfo = {
    sessionLabel: 'LAS VEGAS GP',
    leaderCode: 'VER',
    leaderTeamColor: '#3671c6',
    playerPos: 1,
    totalRacers: 22,
    lap: 1,
    raceLaps: 50,
    isYellowFlag: false,
    isCheckered: false,
    isRain: false,
    drsActive: false,
  };

  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = 512;
    canvas.height = 256;
    const ctx = canvas.getContext('2d')!;
    const sphereTex = new THREE.CanvasTexture(canvas);
    sphereTex.colorSpace = THREE.SRGBColorSpace;
    sphereTex.wrapS = THREE.RepeatWrapping;

    sphereMesh = new THREE.Mesh(
      new THREE.SphereGeometry(SPHERE_RADIUS, 44, 28),
      new THREE.MeshBasicMaterial({ map: sphereTex })
    );

    const drawHalf = (ox: number, w: number, h: number, elapsed: number) => {
      ctx.save();
      ctx.beginPath();
      ctx.rect(ox, 0, w, h);
      ctx.clip();

      const info = latestInfo;
      // 땅에 묻힌 하단(y > 0.64h)을 피해 구의 지상 노출부(0.16h ~ 0.58h)에 핵심 그래픽 배치
      const midY = h * 0.39;

      if (info.isYellowFlag) {
        const flash = Math.floor(elapsed * 4) % 2 === 0;
        ctx.fillStyle = flash ? '#eab308' : '#713f12';
        ctx.fillRect(ox, 0, w, h);
        ctx.fillStyle = '#0f172a';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.font = '900 32px Inter, system-ui, sans-serif';
        ctx.fillText('⚠️ YELLOW', ox + w * 0.5, midY - 14);
        ctx.font = '900 20px Inter, system-ui, sans-serif';
        ctx.fillText('CAUTION ON TRACK', ox + w * 0.5, midY + 22);
        ctx.restore();
        return;
      }

      if (info.isCheckered) {
        for (let r = 0; r < 8; r++) {
          for (let c = 0; c < 8; c++) {
            ctx.fillStyle = (r + c) % 2 === 0 ? '#e2e8f0' : '#0f172a';
            ctx.fillRect(ox + (c * w) / 8, (r * h) / 8, w / 8, h / 8);
          }
        }
        ctx.fillStyle = 'rgba(9, 13, 30, 0.88)';
        ctx.fillRect(ox + 14, midY - 38, w - 28, 76);
        ctx.fillStyle = '#facc15';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.font = '900 22px Inter, system-ui, sans-serif';
        ctx.fillText('🏁 CHECKERED FLAG', ox + w * 0.5, midY - 14);
        ctx.fillStyle = '#ffffff';
        ctx.font = '900 26px Inter, system-ui, sans-serif';
        ctx.fillText(`P1 ${info.leaderCode} 🏆`, ox + w * 0.5, midY + 18);
        ctx.restore();
        return;
      }

      const isFinalLap = info.raceLaps >= 2 && info.lap >= info.raceLaps;
      if (isFinalLap && Math.floor(elapsed / 3) % 2 === 0) {
        const grad = ctx.createLinearGradient(ox, 0, ox + w, h);
        grad.addColorStop(0, '#450a0a');
        grad.addColorStop(0.5, '#991b1b');
        grad.addColorStop(1, '#450a0a');
        ctx.fillStyle = grad;
        ctx.fillRect(ox, 0, w, h);
        ctx.fillStyle = '#fef08a';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.font = '900 28px Inter, system-ui, sans-serif';
        ctx.fillText('🔥 FINAL LAP!', ox + w * 0.5, midY - 14);
        ctx.fillStyle = '#ffffff';
        ctx.font = '800 20px Inter, system-ui, sans-serif';
        ctx.fillText(`P1 ${info.leaderCode} · YOU P${info.playerPos}`, ox + w * 0.5, midY + 20);
        ctx.restore();
        return;
      }

      const mode = Math.floor(elapsed / 5.5) % 4;
      if (mode === 0) {
        // 모드 0: 시그니처 거대 노란 이모지 페이스 (지상 노출 Dome 중심에 맞춤)
        ctx.fillStyle = '#eab308';
        ctx.fillRect(ox, 0, w, h);
        const lookX = Math.sin(elapsed * 1.9) * 9;
        const lookY = Math.cos(elapsed * 1.1) * 4;
        const blink = Math.sin(elapsed * 2.7) > 0.94;
        const wink = Math.floor(elapsed / 2.2) % 3 === 1;
        const cx = ox + w * 0.5;
        const cy = midY + 4;

        if (info.drsActive) {
          ctx.fillStyle = '#0f172a';
          ctx.fillRect(cx - 66, cy - 30, 56, 30);
          ctx.fillRect(cx + 10, cy - 30, 56, 30);
          ctx.fillRect(cx - 10, cy - 22, 20, 8);
          ctx.fillStyle = '#38bdf8';
          ctx.fillRect(cx - 58, cy - 24, 16, 5);
          ctx.fillRect(cx + 18, cy - 24, 16, 5);
        } else {
          for (const side of [-1, 1]) {
            const ex = cx + side * 38;
            const ey = cy - 16;
            if (blink || (wink && side === 1)) {
              ctx.strokeStyle = '#0f172a';
              ctx.lineWidth = 7;
              ctx.lineCap = 'round';
              ctx.beginPath();
              ctx.arc(ex, ey + 5, 19, Math.PI * 1.15, Math.PI * 1.85);
              ctx.stroke();
            } else {
              ctx.fillStyle = '#ffffff';
              ctx.beginPath();
              ctx.arc(ex, ey, 22, 0, Math.PI * 2);
              ctx.fill();
              ctx.fillStyle = '#0f172a';
              ctx.beginPath();
              ctx.arc(ex + lookX, ey + lookY, 11, 0, Math.PI * 2);
              ctx.fill();
              ctx.fillStyle = '#ffffff';
              ctx.beginPath();
              ctx.arc(ex + lookX - 3, ey + lookY - 3, 3.5, 0, Math.PI * 2);
              ctx.fill();
            }
          }
        }
        ctx.fillStyle = 'rgba(239, 68, 68, 0.32)';
        ctx.beginPath();
        ctx.arc(cx - 66, cy + 12, 12, 0, Math.PI * 2);
        ctx.arc(cx + 66, cy + 12, 12, 0, Math.PI * 2);
        ctx.fill();

        ctx.strokeStyle = '#0f172a';
        ctx.lineWidth = 8;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.arc(cx, cy + 8, 36, 0.16 * Math.PI, 0.84 * Math.PI);
        ctx.stroke();
      } else if (mode === 1) {
        // 모드 1: 실시간 레이스 리더보드 & 랩 정보
        const bg = ctx.createLinearGradient(ox, 0, ox, h);
        bg.addColorStop(0, '#090d24');
        bg.addColorStop(1, '#1e1b4b');
        ctx.fillStyle = bg;
        ctx.fillRect(ox, 0, w, h);

        ctx.strokeStyle = '#ec4899';
        ctx.lineWidth = 4;
        ctx.strokeRect(ox + 12, h * 0.15, w - 24, h * 0.48);

        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = '#38bdf8';
        ctx.font = '900 16px Inter, system-ui, sans-serif';
        ctx.fillText(info.sessionLabel, ox + w * 0.5, h * 0.21);

        ctx.fillStyle = '#facc15';
        ctx.font = '900 24px Inter, system-ui, sans-serif';
        const lapText = info.raceLaps >= 2 ? `LAP ${info.lap} / ${info.raceLaps}` : `LAP ${info.lap}`;
        ctx.fillText(lapText, ox + w * 0.5, h * 0.32);

        ctx.fillStyle = info.leaderTeamColor || '#e10600';
        ctx.fillRect(ox + 26, h * 0.38, w - 52, 26);
        ctx.fillStyle = '#ffffff';
        ctx.font = '900 18px Inter, system-ui, sans-serif';
        ctx.fillText(`🏆 P1 ${info.leaderCode}`, ox + w * 0.5, h * 0.38 + 13);

        ctx.fillStyle = '#e2e8f0';
        ctx.font = '800 17px Inter, system-ui, sans-serif';
        ctx.fillText(`YOU: P${info.playerPos} / ${info.totalRacers}`, ox + w * 0.5, h * 0.56);
      } else if (mode === 2) {
        // 모드 2: F1 액션 & 트랙 상태 이모지 + 네온 이퀄라이저
        ctx.fillStyle = '#070b1a';
        ctx.fillRect(ox, 0, w, h);

        for (let b = 0; b < 12; b++) {
          const barH = 14 + Math.abs(Math.sin(elapsed * 4.5 + b * 0.7)) * 34;
          ctx.fillStyle = b % 2 === 0 ? '#db2777' : '#0891b2';
          ctx.fillRect(ox + 18 + b * 19, h * 0.60 - barH, 12, barH);
        }

        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = '#ffffff';
        ctx.font = '900 24px Inter, system-ui, sans-serif';
        const msg = info.isRain
          ? '🌧️ WET TRACK!'
          : info.drsActive
            ? '⚡ DRS BOOST!'
            : '🏎️💨 PUSH! PUSH!';
        ctx.fillText(msg, ox + w * 0.5, h * 0.25);

        ctx.fillStyle = '#facc15';
        ctx.font = '800 16px Inter, system-ui, sans-serif';
        ctx.fillText('🌃 LAS VEGAS NIGHT GP', ox + w * 0.5, h * 0.37);
      } else {
        // 모드 3: 사이버 네온 동심원 & APEX GP 로고
        ctx.fillStyle = '#080518';
        ctx.fillRect(ox, 0, w, h);
        const cx = ox + w * 0.5;
        const cy = midY;
        const ringColors = ['#ec4899', '#38bdf8', '#facc15', '#a855f7'];
        for (let r = 0; r < 4; r++) {
          ctx.strokeStyle = ringColors[r];
          ctx.lineWidth = 5;
          const rad = 20 + ((r * 22 + elapsed * 34) % 86);
          ctx.beginPath();
          ctx.arc(cx, cy, rad, 0, Math.PI * 2);
          ctx.stroke();
        }
        ctx.fillStyle = 'rgba(8, 5, 24, 0.8)';
        ctx.fillRect(ox + 18, cy - 20, w - 36, 40);
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = '#ffffff';
        ctx.font = '900 21px Inter, system-ui, sans-serif';
        ctx.fillText('★ APEX GP VEGAS ★', cx, cy);
      }

      ctx.restore();
    };

    redrawSphereCanvas = (elapsed: number) => {
      drawHalf(0, 256, 256, elapsed);
      drawHalf(256, 256, 256, elapsed);
      sphereTex.needsUpdate = true;
    };
    redrawSphereCanvas(0);
  } else {
    sphereMesh = new THREE.Mesh(
      new THREE.SphereGeometry(SPHERE_RADIUS, 16, 12),
      new THREE.MeshBasicMaterial({ color: 0x0ea5e9 })
    );
  }
  // 실제 MSG 스피어처럼 구 하단 ~29%가 땅에 묻힌 반구·돔 실루엣으로 배치
  sphereMesh.position.set(sphereX, sphereBaseY + SPHERE_RADIUS * 0.42, sphereZ);
  group.add(sphereMesh);

  // 랜드마크 전용 제외 목록(일반 박스 빌딩이 랜드마크와 겹치지 않도록 보호)
  const landmarkZones: Array<{ x: number; z: number; r: number }> = [
    { x: sphereX, z: sphereZ, r: SPHERE_RADIUS + 34 },
  ];

  const sampleAtT = (t: number) => samples[Math.floor((((t % 1) + 1) % 1) * n) % n];

  // 2. 항공지도 기반 실제 랜드마크 배치
  // 2-1. Wynn & Encore (Sands Ave 북측 외곽, +right)
  {
    const ws = sampleAtT(0.49);
    const wx = ws.position.x + ws.right.x * 95;
    const wz = ws.position.z + ws.right.z * 95;
    if (isClearOfTrack(samples, wx, wz, 58)) {
      const y0 = sampleGroundY(wx, wz);
      const wynnMat = new THREE.MeshLambertMaterial({
        color: 0x291c12,
        emissive: 0x78350f,
        emissiveIntensity: 0.35,
      });
      const wGroup = new THREE.Group();
      wGroup.position.set(wx, y0, wz);
      wGroup.rotation.y = Math.atan2(ws.tangent.x, ws.tangent.z) + 0.25;
      const t1 = new THREE.Mesh(new THREE.BoxGeometry(24, 96, 54), wynnMat);
      t1.position.set(0, 48, 0);
      const t2 = new THREE.Mesh(new THREE.BoxGeometry(20, 82, 46), wynnMat);
      t2.position.set(30, 41, -34);
      const sign = new THREE.Mesh(
        new THREE.BoxGeometry(24.4, 2.2, 54.4),
        new THREE.MeshLambertMaterial({ color: 0xb45309, emissive: 0x92400e, emissiveIntensity: 0.4 })
      );
      sign.position.set(0, 96.5, 0);
      wGroup.add(t1, t2, sign);
      group.add(wGroup);
      landmarkZones.push({ x: wx, z: wz, r: 58 });
    }
  }

  // 2-2. The Venetian & Palazzo (Sands Ave 남측 내측 T11~T12 안쪽, -right)
  {
    const vs = sampleAtT(0.53);
    const vx = vs.position.x - vs.right.x * 84;
    const vz = vs.position.z - vs.right.z * 84;
    if (isClearOfTrack(samples, vx, vz, 54)) {
      const y0 = sampleGroundY(vx, vz);
      const venMat = new THREE.MeshLambertMaterial({
        color: 0x292524,
        emissive: 0x713f12,
        emissiveIntensity: 0.28,
      });
      const vGroup = new THREE.Group();
      vGroup.position.set(vx, y0, vz);
      vGroup.rotation.y = Math.atan2(vs.tangent.x, vs.tangent.z);
      const mainWing = new THREE.Mesh(new THREE.BoxGeometry(26, 74, 52), venMat);
      mainWing.position.set(0, 37, 0);
      const campanile = new THREE.Mesh(new THREE.BoxGeometry(7.5, 62, 7.5), venMat);
      campanile.position.set(-18, 31, 14);
      const spire = new THREE.Mesh(
        new THREE.ConeGeometry(5.6, 16, 4),
        new THREE.MeshLambertMaterial({ color: 0x92400e, emissive: 0x78350f, emissiveIntensity: 0.35 })
      );
      spire.rotation.y = Math.PI / 4;
      spire.position.set(-18, 70, 14);
      vGroup.add(mainWing, campanile, spire);
      group.add(vGroup);
      landmarkZones.push({ x: vx, z: vz, r: 52 });
    }
  }

  // 2-3. Caesars Palace (Strip 서측 외곽 북부, +right)
  {
    const cs = sampleAtT(0.61);
    const cx = cs.position.x + cs.right.x * 82;
    const cz = cs.position.z + cs.right.z * 82;
    if (isClearOfTrack(samples, cx, cz, 52)) {
      const y0 = sampleGroundY(cx, cz);
      const cMat = new THREE.MeshLambertMaterial({
        color: 0x262936,
        emissive: 0x475569,
        emissiveIntensity: 0.22,
      });
      const cGroup = new THREE.Group();
      cGroup.position.set(cx, y0, cz);
      cGroup.rotation.y = Math.atan2(cs.tangent.x, cs.tangent.z);
      const palace = new THREE.Mesh(new THREE.BoxGeometry(28, 68, 56), cMat);
      palace.position.y = 34;
      const dome = new THREE.Mesh(
        new THREE.SphereGeometry(16, 16, 10, 0, Math.PI * 2, 0, Math.PI * 0.5),
        new THREE.MeshLambertMaterial({ color: 0x1e293b, emissive: 0x854d0e, emissiveIntensity: 0.25 })
      );
      dome.position.set(-18, 12, 0);
      cGroup.add(palace, dome);
      group.add(cGroup);
      landmarkZones.push({ x: cx, z: cz, r: 50 });
    }
  }

  // 2-4. Bellagio 호텔 & 벨라지오 분수 라이트쇼 (Strip 서측 외곽, +right)
  const fountainJets: THREE.Mesh[] = [];
  const fSample = sampleAtT(0.69);
  const fX = fSample.position.x + fSample.right.x * 48;
  const fZ = fSample.position.z + fSample.right.z * 48;
  if (isClearOfTrack(samples, fX, fZ, 30)) {
    const fBaseY = sampleGroundY(fX, fZ);
    const pool = new THREE.Mesh(
      new THREE.BoxGeometry(26, 1.2, 86),
      new THREE.MeshPhongMaterial({ color: 0x07172c, specular: 0x38bdf8, shininess: 65 })
    );
    pool.position.set(fX, fBaseY + 0.3, fZ);
    pool.rotation.y = Math.atan2(fSample.tangent.x, fSample.tangent.z);
    group.add(pool);

    const jetGeo = new THREE.CylinderGeometry(0.42, 0.88, 1, 6);
    const jetMat = new THREE.MeshBasicMaterial({ color: 0x7dd3fc });
    for (let j = -6; j <= 6; j++) {
      const jet = new THREE.Mesh(jetGeo, jetMat);
      const along = j * 5.6;
      const jx = fX + fSample.tangent.x * along;
      const jz = fZ + fSample.tangent.z * along;
      jet.position.set(jx, fBaseY + 4.5, jz);
      jet.userData.baseY = fBaseY + 0.8;
      jet.userData.phase = j * 0.48;
      fountainJets.push(jet);
      group.add(jet);
    }

    // 호수 뒤쪽 벨라지오 호텔 타워 (+right 98m)
    const bX = fSample.position.x + fSample.right.x * 98;
    const bZ = fSample.position.z + fSample.right.z * 98;
    if (isClearOfTrack(samples, bX, bZ, 55)) {
      const bY = sampleGroundY(bX, bZ);
      const bellagioTower = new THREE.Mesh(
        new THREE.BoxGeometry(24, 86, 62),
        new THREE.MeshLambertMaterial({ color: 0x1e1b2e, emissive: 0x78350f, emissiveIntensity: 0.25 })
      );
      bellagioTower.position.set(bX, bY + 43, bZ);
      bellagioTower.rotation.y = Math.atan2(fSample.tangent.x, fSample.tangent.z);
      group.add(bellagioTower);
      landmarkZones.push({ x: bX, z: bZ, r: 54 });
    }
    landmarkZones.push({ x: fX, z: fZ, r: 46 });
  }

  // 2-5. 파리 라스베이거스 에펠탑 레플리카 (Strip 동측 내야 -right, 벨라지오 분수 정면 맞은편)
  const eSample = sampleAtT(0.70);
  const eX = eSample.position.x - eSample.right.x * 58;
  const eZ = eSample.position.z - eSample.right.z * 58;
  if (isClearOfTrack(samples, eX, eZ, 40)) {
    const eBaseY = sampleGroundY(eX, eZ);
    const eiffelGroup = new THREE.Group();
    eiffelGroup.position.set(eX, eBaseY, eZ);
    const goldIronMat = new THREE.MeshLambertMaterial({
      color: 0xd97706,
      emissive: 0x92400e,
      emissiveIntensity: 0.3,
    });
    const lowerTower = new THREE.Mesh(new THREE.CylinderGeometry(7.5, 19, 34, 4), goldIronMat);
    lowerTower.rotation.y = Math.PI / 4;
    lowerTower.position.y = 17;
    const midDeck = new THREE.Mesh(new THREE.BoxGeometry(15, 2.2, 15), goldIronMat);
    midDeck.position.y = 34;
    const upperTower = new THREE.Mesh(new THREE.CylinderGeometry(2.2, 7.2, 46, 4), goldIronMat);
    upperTower.rotation.y = Math.PI / 4;
    upperTower.position.y = 58;
    const spireBeacon = new THREE.Mesh(
      new THREE.CylinderGeometry(0.4, 1.4, 12, 6),
      new THREE.MeshBasicMaterial({ color: 0xfde047 })
    );
    spireBeacon.position.y = 87;
    eiffelGroup.add(lowerTower, midDeck, upperTower, spireBeacon);
    group.add(eiffelGroup);
    landmarkZones.push({ x: eX, z: eZ, r: 44 });
  }

  // 2-6. 하이롤러 회전 대관람차 & LINQ/Flamingo (Strip~Koval 사이 중앙 내야, -right 128m)
  let wheelGroup: THREE.Group | null = null;
  const wSample = sampleAtT(0.64);
  const wX = wSample.position.x - wSample.right.x * 128;
  const wZ = wSample.position.z - wSample.right.z * 128;
  if (isClearOfTrack(samples, wX, wZ, 52)) {
    const wBaseY = sampleGroundY(wX, wZ);
    const standMat = new THREE.MeshLambertMaterial({ color: 0x1e293b });
    const legL = new THREE.Mesh(new THREE.BoxGeometry(2.4, 48, 2.4), standMat);
    legL.position.set(wX - 8, wBaseY + 22, wZ);
    legL.rotation.z = -0.18;
    const legR = new THREE.Mesh(new THREE.BoxGeometry(2.4, 48, 2.4), standMat);
    legR.position.set(wX + 8, wBaseY + 22, wZ);
    legR.rotation.z = 0.18;
    group.add(legL, legR);

    wheelGroup = new THREE.Group();
    wheelGroup.position.set(wX, wBaseY + 42, wZ);
    wheelGroup.rotation.y = Math.atan2(wSample.tangent.x, wSample.tangent.z);
    const outerRim = new THREE.Mesh(
      new THREE.TorusGeometry(34, 1.3, 8, 32),
      new THREE.MeshBasicMaterial({ color: 0xdb2777 })
    );
    const innerRim = new THREE.Mesh(
      new THREE.TorusGeometry(28, 0.8, 6, 32),
      new THREE.MeshBasicMaterial({ color: 0x0ea5e9 })
    );
    wheelGroup.add(outerRim, innerRim);
    const spokeGeo = new THREE.BoxGeometry(0.55, 68, 0.55);
    const spokeMat = new THREE.MeshBasicMaterial({ color: 0xd97706 });
    for (let k = 0; k < 6; k++) {
      const sp = new THREE.Mesh(spokeGeo, spokeMat);
      sp.rotation.z = (k / 6) * Math.PI;
      wheelGroup.add(sp);
    }
    group.add(wheelGroup);
    landmarkZones.push({ x: wX, z: wZ, r: 52 });
  }

  // 2-7. Cosmopolitan(서측), Planet Hollywood(동측), ARIA(서측), Topgolf/Virgin(Harmon 외곽) 포인트 타워
  const customLandmarks = [
    { t: 0.75, side: 1, dist: 78, w: 22, h: 98, d: 34, color: 0x172554, emissive: 0x1e40af }, // Cosmopolitan
    { t: 0.77, side: -1, dist: 68, w: 24, h: 74, d: 44, color: 0x2e1065, emissive: 0x701a75 }, // Planet Hollywood
    { t: 0.80, side: 1, dist: 98, w: 28, h: 92, d: 42, color: 0x0f172a, emissive: 0x155e75 }, // ARIA
    { t: 0.90, side: 1, dist: 76, w: 32, h: 24, d: 46, color: 0x0f172a, emissive: 0x0369a1 }, // Topgolf
    { t: 0.95, side: 1, dist: 82, w: 26, h: 52, d: 38, color: 0x27131d, emissive: 0x881337 }, // Virgin Hotels
  ];
  for (const lm of customLandmarks) {
    const ls = sampleAtT(lm.t);
    const lx = ls.position.x + ls.right.x * lm.dist * lm.side;
    const lz = ls.position.z + ls.right.z * lm.dist * lm.side;
    if (!isClearOfTrack(samples, lx, lz, 44)) continue;
    if (landmarkZones.some((z) => Math.hypot(lx - z.x, lz - z.z) < z.r)) continue;
    const y0 = sampleGroundY(lx, lz);
    const mesh = new THREE.Mesh(
      new THREE.BoxGeometry(lm.w, lm.h, lm.d),
      new THREE.MeshLambertMaterial({
        color: lm.color,
        emissive: lm.emissive,
        emissiveIntensity: 0.34,
      })
    );
    mesh.position.set(lx, y0 + lm.h * 0.5, lz);
    mesh.rotation.y = Math.atan2(ls.tangent.x, ls.tangent.z);
    group.add(mesh);
    landmarkZones.push({ x: lx, z: lz, r: Math.max(lm.w, lm.d) + 12 });
  }

  // 3. 라스베이거스 도심 카지노·고층 호텔군 (조명 반영 Lambert + 차분한 창문 emissiveMap으로 밝기 완화)
  const buildingMax = 140;
  const bldgGeo = new THREE.BoxGeometry(1, 1, 1);
  const rimGeo = new THREE.BoxGeometry(1.03, 1.1, 1.03);
  const winTex0 = createBuildingWindowTexture('#d97706', '#050812');
  const winTex1 = createBuildingWindowTexture('#0891b2', '#050812');
  const winTex2 = createBuildingWindowTexture('#db2777', '#080514');
  const bldgMats = [
    new THREE.MeshLambertMaterial({
      color: 0x131929,
      emissive: 0xffffff,
      emissiveMap: winTex0,
      emissiveIntensity: 0.42,
    }),
    new THREE.MeshLambertMaterial({
      color: 0x111827,
      emissive: 0xffffff,
      emissiveMap: winTex1,
      emissiveIntensity: 0.42,
    }),
    new THREE.MeshLambertMaterial({
      color: 0x1a1326,
      emissive: 0xffffff,
      emissiveMap: winTex2,
      emissiveIntensity: 0.42,
    }),
  ];
  const rimMats = [
    new THREE.MeshLambertMaterial({ color: 0xb45309, emissive: 0x92400e, emissiveIntensity: 0.48 }),
    new THREE.MeshLambertMaterial({ color: 0x0e7490, emissive: 0x0891b2, emissiveIntensity: 0.48 }),
    new THREE.MeshLambertMaterial({ color: 0x9d174d, emissive: 0xbe185d, emissiveIntensity: 0.48 }),
  ];

  const bldgMeshes = bldgMats.map((m) => new THREE.InstancedMesh(bldgGeo, m, buildingMax));
  const rimMeshes = rimMats.map((m) => new THREE.InstancedMesh(rimGeo, m, buildingMax));
  const bCounts = [0, 0, 0];
  const dummy = new THREE.Object3D();

  const tryPlaceTower = (wx: number, wz: number, minTrackDist: number, seed: number) => {
    const bucket = seed % 3;
    if (bCounts[bucket] >= buildingMax) return;
    if (landmarkZones.some((z) => Math.hypot(wx - z.x, wz - z.z) < z.r)) return;
    if (!isClearOfTrack(samples, wx, wz, minTrackDist)) return;

    const wFoot = 18 + ((seed * 13) % 24);
    const dFoot = 18 + ((seed * 19) % 22);
    const hTower = 26 + ((seed * 29) % 80);
    const baseY = sampleGroundY(wx, wz) - 1.5;

    dummy.position.set(wx, baseY + hTower * 0.5, wz);
    dummy.rotation.set(0, ((seed * 0.37) % Math.PI) * 0.5, 0);
    dummy.scale.set(wFoot, hTower, dFoot);
    dummy.updateMatrix();
    bldgMeshes[bucket].setMatrixAt(bCounts[bucket], dummy.matrix);

    dummy.position.set(wx, baseY + hTower + 0.5, wz);
    dummy.scale.set(wFoot, 1.0, dFoot);
    dummy.updateMatrix();
    rimMeshes[bucket].setMatrixAt(bCounts[bucket], dummy.matrix);

    bCounts[bucket]++;
  };

  for (let i = 0; i < 72; i++) {
    const t = 0.58 + (i / 72) * 0.26;
    const s = samples[Math.floor(t * n) % n];
    const side = i % 2 === 0 ? 1 : -1;
    const dist = 54 + ((i * 23) % 120);
    const wx = s.position.x + s.right.x * dist * side;
    const wz = s.position.z + s.right.z * dist * side;
    tryPlaceTower(wx, wz, 46, i + 11);
  }
  for (let i = 0; i < 165; i++) {
    const s = samples[(i * 11 + 3) % n];
    const side = i % 2 === 0 ? 1 : -1;
    const dist = 60 + ((i * 37) % 190);
    const wx = s.position.x + s.right.x * dist * side;
    const wz = s.position.z + s.right.z * dist * side;
    tryPlaceTower(wx, wz, 48, i + 97);
  }

  for (let b = 0; b < 3; b++) {
    bldgMeshes[b].count = bCounts[b];
    rimMeshes[b].count = bCounts[b];
    bldgMeshes[b].instanceMatrix.needsUpdate = true;
    rimMeshes[b].instanceMatrix.needsUpdate = true;
    group.add(bldgMeshes[b], rimMeshes[b]);
  }

  let animElapsed = 0;
  let canvasRedrawTimer = 0;

  return {
    update: (dt: number) => {
      animElapsed += dt;
      canvasRedrawTimer += dt;
      sphereMesh.rotation.y += dt * 0.14;
      if (wheelGroup) {
        wheelGroup.rotation.z += dt * 0.16;
      }
      for (const jet of fountainJets) {
        const baseY = jet.userData.baseY as number;
        const phase = jet.userData.phase as number;
        const jetH = 5 + Math.max(0, Math.sin(animElapsed * 3.1 + phase)) * 18;
        jet.scale.set(1, jetH, 1);
        jet.position.y = baseY + jetH * 0.5;
      }
      if (redrawSphereCanvas && canvasRedrawTimer >= 0.16) {
        canvasRedrawTimer = 0;
        redrawSphereCanvas(animElapsed);
      }
    },
    updateRaceInfo: (info: SphereRaceDisplayInfo) => {
      const changedCritical =
        info.isYellowFlag !== latestInfo.isYellowFlag ||
        info.isCheckered !== latestInfo.isCheckered ||
        info.lap !== latestInfo.lap ||
        info.leaderCode !== latestInfo.leaderCode ||
        info.drsActive !== latestInfo.drsActive;
      latestInfo = info;
      if (changedCritical && redrawSphereCanvas) {
        redrawSphereCanvas(animElapsed);
      }
    },
  };
}

/** 라스베이거스 시가지 트랙 전용: 펜스 바로 뒤 ~185기 투광 가로등 + 노면 방사형 빛 풀을 배치한다. */
function addLasVegasStreetLights(
  group: THREE.Group,
  track: TrackSpline,
  sampleGroundY: (wx: number, wz: number) => number
): void {
  const samples = track.samples;
  const n = samples.length;
  const totalLen = track.totalLength;
  const pitSign = track.getPitSideSign();
  const pitEntryOpenStartS = track.getPitEntryStartS(-255) - 20;
  const pitExitEndS = track.getPitExitEndS(120);
  const maxCount = 190;

  const poleGeo = new THREE.CylinderGeometry(0.14, 0.22, 9.8, 6);
  const armGeo = new THREE.BoxGeometry(3.8, 0.18, 0.22);
  const headGeo = new THREE.BoxGeometry(1.75, 0.28, 0.72);
  const poleMat = new THREE.MeshLambertMaterial({ color: 0x475569, emissive: 0x0f172a });
  const headMat = new THREE.MeshBasicMaterial({ color: 0xfefce8 });

  const poles = new THREE.InstancedMesh(poleGeo, poleMat, maxCount);
  const arms = new THREE.InstancedMesh(armGeo, poleMat, maxCount);
  const heads = new THREE.InstancedMesh(headGeo, headMat, maxCount);

  let poolMat: THREE.MeshBasicMaterial | null = null;
  if (typeof document !== 'undefined') {
    const pc = document.createElement('canvas');
    pc.width = 64;
    pc.height = 64;
    const pctx = pc.getContext('2d');
    if (pctx) {
      const grad = pctx.createRadialGradient(32, 32, 2, 32, 32, 31);
      grad.addColorStop(0, 'rgba(255, 250, 235, 0.92)');
      grad.addColorStop(0.45, 'rgba(224, 242, 254, 0.36)');
      grad.addColorStop(1, 'rgba(15, 23, 42, 0)');
      pctx.fillStyle = grad;
      pctx.fillRect(0, 0, 64, 64);
    }
    const poolTex = new THREE.CanvasTexture(pc);
    poolMat = new THREE.MeshBasicMaterial({
      map: poolTex,
      transparent: true,
      opacity: 0.26,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
    });
  }
  const poolGeo = new THREE.PlaneGeometry(24, 24);
  const pools = poolMat ? new THREE.InstancedMesh(poolGeo, poolMat, maxCount) : null;

  const dummy = new THREE.Object3D();
  const poolDummy = new THREE.Object3D();
  let placed = 0;

  for (let i = 0; i < maxCount; i++) {
    const s = samples[Math.floor((i * n) / maxCount) % n];
    const side: -1 | 1 = i % 2 === 0 ? 1 : -1;
    const edgeW = side < 0 ? s.widthLeft : s.widthRight;
    const sSigned = s.s > totalLen * 0.5 ? s.s - totalLen : s.s;

    const inPitOpenZone = side === pitSign && sSigned >= pitEntryOpenStartS && sSigned <= pitExitEndS + 25;
    if (inPitOpenZone && (sSigned < -185 || sSigned > 25)) {
      continue;
    }

    const poleDist = inPitOpenZone ? edgeW + 24.5 : edgeW + 3.6;
    const wx = s.position.x + s.right.x * poleDist * side;
    const wz = s.position.z + s.right.z * poleDist * side;
    if (!isClearOfTrack(samples, wx, wz, edgeW + 2.4)) continue;

    const yaw = Math.atan2(s.tangent.x, s.tangent.z);
    const gY = Math.min(s.position.y, sampleGroundY(wx, wz)) - 0.4;
    const topY = s.position.y + 9.8;
    const poleH = Math.max(9.8, topY - gY);

    dummy.position.set(wx, gY + poleH * 0.5, wz);
    dummy.rotation.set(0, yaw, 0);
    dummy.scale.set(1, poleH / 9.8, 1);
    dummy.updateMatrix();
    poles.setMatrixAt(placed, dummy.matrix);

    const armCenterDist = poleDist - 1.8;
    dummy.position.set(
      s.position.x + s.right.x * armCenterDist * side,
      s.position.y + 9.55,
      s.position.z + s.right.z * armCenterDist * side
    );
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    arms.setMatrixAt(placed, dummy.matrix);

    const headDist = poleDist - 3.3;
    dummy.position.set(
      s.position.x + s.right.x * headDist * side,
      s.position.y + 9.4,
      s.position.z + s.right.z * headDist * side
    );
    dummy.scale.set(1, 1, 1);
    dummy.updateMatrix();
    heads.setMatrixAt(placed, dummy.matrix);

    if (pools) {
      const roadPoolDist = inPitOpenZone ? (edgeW + 8.5) * side : edgeW * 0.45 * side;
      poolDummy.position.set(
        s.position.x + s.right.x * roadPoolDist,
        s.position.y + 0.056,
        s.position.z + s.right.z * roadPoolDist
      );
      poolDummy.rotation.set(-Math.PI / 2, 0, 0);
      poolDummy.scale.set(1, 1, 1);
      poolDummy.updateMatrix();
      pools.setMatrixAt(placed, poolDummy.matrix);
    }

    placed++;
  }

  poles.count = placed;
  arms.count = placed;
  heads.count = placed;
  poles.instanceMatrix.needsUpdate = true;
  arms.instanceMatrix.needsUpdate = true;
  heads.instanceMatrix.needsUpdate = true;
  group.add(poles, arms, heads);
  if (pools) {
    pools.count = placed;
    pools.instanceMatrix.needsUpdate = true;
    group.add(pools);
  }
}

function addTracksideLightPoles(
  group: THREE.Group,
  samples: TrackSample[],
  count = 48,
  sampleGroundY?: (wx: number, wz: number) => number,
  isNight = false
): void {
  const poleGeo = new THREE.CylinderGeometry(0.12, 0.16, 6.5, 6);
  const poleMat = new THREE.MeshLambertMaterial({ color: isNight ? 0x64748b : 0x94a3b8 });
  const headGeo = new THREE.BoxGeometry(isNight ? 1.5 : 1.1, 0.25, 0.5);
  const headMat = new THREE.MeshBasicMaterial({ color: isNight ? 0xf8fafc : 0xfef08a });

  const poles = new THREE.InstancedMesh(poleGeo, poleMat, count);
  const heads = new THREE.InstancedMesh(headGeo, headMat, count);
  const dummy = new THREE.Object3D();

  let placed = 0;
  const step = Math.max(1, Math.floor(samples.length / count));
  for (let i = 0; i < count; i++) {
    const s = samples[(i * step) % samples.length];
    const side = i % 2 === 0 ? 1 : -1;
    const dist = 31.5 * side;
    const wx = s.position.x + s.right.x * dist;
    const wz = s.position.z + s.right.z * dist;
    if (!isClearOfTrack(samples, wx, wz, 28.5)) continue;
    const yaw = Math.atan2(s.tangent.x, s.tangent.z);
    const gY = sampleGroundY ? Math.min(s.position.y, sampleGroundY(wx, wz)) - 0.5 : s.position.y;
    const topY = s.position.y + 6.5;
    const poleH = Math.max(6.5, topY - gY);

    dummy.position.set(wx, gY + poleH * 0.5, wz);
    dummy.rotation.set(0, yaw, 0);
    dummy.scale.set(1, poleH / 6.5, 1);
    dummy.updateMatrix();
    poles.setMatrixAt(placed, dummy.matrix);

    dummy.position.set(
      wx - s.right.x * 0.45 * side,
      s.position.y + 6.55,
      wz - s.right.z * 0.45 * side
    );
    dummy.scale.set(1, 1, 1);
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
