import * as THREE from 'three';
import { computeTireLifeGrip } from '../physics/CarPhysics';
import type { RacingLineProfile } from '../track/RacingLineOptimizer';
import { TrackSpline } from '../track/TrackSpline';
import type { TeamDef, TrackSample } from '../track/types';

export interface TeamPitCrewState {
  approach01: number;
  greenLight: boolean;
  scrambling01?: number;
}

export interface TrackVisuals {
  group: THREE.Group;
  brakingLineMesh: THREE.Mesh;
  setRacingLineProfile: (profile: RacingLineProfile) => void;
  updateBrakingLineColors: (
    carSpeedMps: number,
    tireLife?: number,
    wingDamage?: number,
    wetGripMult?: number
  ) => void;
  setBrakingLineVisible: (visible: boolean) => void;
  setGantryLights: (litCount: number) => void;
  /** 11개 팀별 피트박스 크루 접근 비율(0=대기, 1=밀착) 및 출발 신호등(초록/빨강)을 갱신한다. */
  setTeamPitCrewStates: (states: readonly TeamPitCrewState[]) => void;
  /** 노면 젖음도(0.0~1.0)에 맞춰 아스팔트 어두움 및 물기 반사광(Specular)을 보간한다. */
  setWeather: (wetness: number) => void;
  dispose: () => void;
}

/** Three.js 그룹 하위 메시들의 Geometry, Material, CanvasTexture 리소스를 안전하게 해제한다. */
function disposeGroupResources(root: THREE.Group): void {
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

function buildStripGeometry(
  samples: TrackSample[],
  leftOffsetFn: (s: TrackSample) => number,
  rightOffsetFn: (s: TrackSample) => number,
  yOffset = 0,
  colorFn?: (s: TrackSample, index: number) => THREE.Color
): THREE.BufferGeometry {
  const n = samples.length;
  const positions = new Float32Array((n + 1) * 2 * 3);
  const normals = new Float32Array((n + 1) * 2 * 3);
  const colors = colorFn ? new Float32Array((n + 1) * 2 * 3) : null;
  const indices: number[] = [];

  for (let i = 0; i <= n; i++) {
    const s = samples[i % n];
    const lOff = leftOffsetFn(s);
    const rOff = rightOffsetFn(s);

    const lx = s.position.x + s.right.x * lOff;
    const ly = s.position.y + yOffset;
    const lz = s.position.z + s.right.z * lOff;

    const rx = s.position.x + s.right.x * rOff;
    const ry = s.position.y + yOffset;
    const rz = s.position.z + s.right.z * rOff;

    const vIdx = i * 2;
    positions[vIdx * 3] = lx;
    positions[vIdx * 3 + 1] = ly;
    positions[vIdx * 3 + 2] = lz;

    positions[(vIdx + 1) * 3] = rx;
    positions[(vIdx + 1) * 3 + 1] = ry;
    positions[(vIdx + 1) * 3 + 2] = rz;

    normals[vIdx * 3] = s.up.x;
    normals[vIdx * 3 + 1] = s.up.y;
    normals[vIdx * 3 + 2] = s.up.z;

    normals[(vIdx + 1) * 3] = s.up.x;
    normals[(vIdx + 1) * 3 + 1] = s.up.y;
    normals[(vIdx + 1) * 3 + 2] = s.up.z;

    if (colors && colorFn) {
      const c = colorFn(s, i % n);
      colors[vIdx * 3] = c.r;
      colors[vIdx * 3 + 1] = c.g;
      colors[vIdx * 3 + 2] = c.b;
      colors[(vIdx + 1) * 3] = c.r;
      colors[(vIdx + 1) * 3 + 1] = c.g;
      colors[(vIdx + 1) * 3 + 2] = c.b;
    }

    if (i < n) {
      const a = vIdx;
      const b = vIdx + 1;
      const c = vIdx + 2;
      const d = vIdx + 3;
      // Counter-clockwise upward-facing winding
      indices.push(a, c, b);
      indices.push(b, c, d);
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  if (colors) {
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  }
  geo.setIndex(indices);
  geo.computeVertexNormals();
  return geo;
}

function buildSegmentedSideMesh(
  samples: TrackSample[],
  side: 'left' | 'right',
  innerDist: (s: TrackSample) => number,
  outerDist: (s: TrackSample) => number,
  activeFn: (s: TrackSample) => boolean,
  yOffset: number,
  colorFn: (s: TrackSample, idx: number) => THREE.Color
): THREE.Mesh {
  const n = samples.length;
  const positions: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];
  const sign = side === 'left' ? -1 : 1;

  for (let i = 0; i < n; i++) {
    const s0 = samples[i];
    const s1 = samples[(i + 1) % n];
    if (!activeFn(s0) && !activeFn(s1)) continue;

    const i0 = s0.position;
    const i1 = s1.position;
    const in0 = innerDist(s0) * sign;
    const out0 = outerDist(s0) * sign;
    const in1 = innerDist(s1) * sign;
    const out1 = outerDist(s1) * sign;

    const base = positions.length / 3;

    const p0x = i0.x + s0.right.x * Math.min(in0, out0);
    const p0z = i0.z + s0.right.z * Math.min(in0, out0);
    const p1x = i0.x + s0.right.x * Math.max(in0, out0);
    const p1z = i0.z + s0.right.z * Math.max(in0, out0);

    const p2x = i1.x + s1.right.x * Math.min(in1, out1);
    const p2z = i1.z + s1.right.z * Math.min(in1, out1);
    const p3x = i1.x + s1.right.x * Math.max(in1, out1);
    const p3z = i1.z + s1.right.z * Math.max(in1, out1);

    positions.push(
      p0x, i0.y + yOffset, p0z,
      p1x, i0.y + yOffset, p1z,
      p2x, i1.y + yOffset, p2z,
      p3x, i1.y + yOffset, p3z
    );

    const c = colorFn(s0, i);
    for (let k = 0; k < 4; k++) {
      colors.push(c.r, c.g, c.b);
    }

    indices.push(base, base + 2, base + 1);
    indices.push(base + 1, base + 2, base + 3);
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();

  const mat = new THREE.MeshLambertMaterial({
    vertexColors: true,
    side: THREE.DoubleSide,
  });
  return new THREE.Mesh(geo, mat);
}

export function buildTrackVisuals(track: TrackSpline, teams: TeamDef[] = []): TrackVisuals {
  const group = new THREE.Group();
  const samples = track.samples;
  const isSpaTheme = track.definition.environmentTheme === 'spa';

  // 서킷 바운딩 박스를 산출해 7km 규모 서킷에서도 지면 가장자리가 노출되지 않도록 맞춘다.
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  let minY = Infinity;
  for (const s of samples) {
    if (s.position.x < minX) minX = s.position.x;
    if (s.position.x > maxX) maxX = s.position.x;
    if (s.position.z < minZ) minZ = s.position.z;
    if (s.position.z > maxZ) maxZ = s.position.z;
    if (s.position.y < minY) minY = s.position.y;
  }
  const centerX = (minX + maxX) * 0.5;
  const centerZ = (minZ + maxZ) * 0.5;
  const spanX = maxX - minX;
  const spanZ = maxZ - minZ;

  // 1. Wide surrounding terrain base plane
  const groundW = Math.max(4600, spanX + 3400);
  const groundD = Math.max(3000, spanZ + 3400);
  const groundGeo = new THREE.PlaneGeometry(groundW, groundD);
  const groundMat = new THREE.MeshLambertMaterial({ color: isSpaTheme ? 0x1f3f24 : 0x2a4f29 });
  const ground = new THREE.Mesh(groundGeo, groundMat);
  ground.rotation.x = -Math.PI / 2;
  ground.position.set(centerX, minY - 0.65, centerZ);
  group.add(ground);

  // Helper to cap inward shoulder/embankment width on tight curves so meshes never fold over
  const safeOuterDist = (s: TrackSample, sideSign: number, desired: number): number => {
    const isInside =
      (sideSign < 0 && s.curvature > 0) || (sideSign > 0 && s.curvature < 0);
    if (!isInside) return desired;
    const minRadiusCap = 0.72 / Math.max(Math.abs(s.curvature), 1e-4);
    return Math.min(desired, Math.max(12, minRadiusCap));
  };

  // 2. Runoff grass / gravel shoulders flanking the track (widened to +/- 31m)
  const runoffColor = (s: TrackSample, side: 'left' | 'right'): THREE.Color => {
    const type = side === 'left' ? s.runoffLeft : s.runoffRight;
    return type === 'gravel' ? new THREE.Color(0xc2a878) : new THREE.Color(0x356933);
  };

  const leftShoulder = buildSegmentedSideMesh(
    samples,
    'left',
    (s) => s.widthLeft + 0.1,
    (s) => safeOuterDist(s, -1, 31),
    () => true,
    0.01,
    (s) => runoffColor(s, 'left')
  );
  const rightShoulder = buildSegmentedSideMesh(
    samples,
    'right',
    (s) => s.widthRight + 0.1,
    (s) => safeOuterDist(s, 1, 31),
    () => true,
    0.01,
    (s) => runoffColor(s, 'right')
  );
  group.add(leftShoulder, rightShoulder);

  // 2.5 고저차 구간(예: 오 루주/라이디용, 케멜)이 공중에 떠 보이지 않도록 고도 비례 경사 노반을 지면까지 연결
  const embankmentColor = isSpaTheme ? 0x224727 : 0x2d5a2b;
  const buildEmbankment = (sideSign: number) => {
    const n = samples.length;
    const pos: number[] = [];
    const idx: number[] = [];
    for (let i = 0; i <= n; i++) {
      const s = samples[i % n];
      const elevAboveBase = Math.max(0, s.position.y - minY);
      const innerDist = safeOuterDist(s, sideSign, 30.8) * sideSign;
      const outerDist = safeOuterDist(s, sideSign, 52.0 + elevAboveBase * 1.45) * sideSign;
      const ix = s.position.x + s.right.x * innerDist;
      const iz = s.position.z + s.right.z * innerDist;
      const ox = s.position.x + s.right.x * outerDist;
      const oz = s.position.z + s.right.z * outerDist;
      pos.push(ix, s.position.y + 0.005, iz, ox, minY - 1.2, oz);
      if (i < n) {
        const b = i * 2;
        if (sideSign > 0) {
          idx.push(b, b + 2, b + 1, b + 1, b + 2, b + 3);
        } else {
          idx.push(b, b + 1, b + 2, b + 1, b + 3, b + 2);
        }
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    return new THREE.Mesh(
      geo,
      new THREE.MeshLambertMaterial({ color: embankmentColor, flatShading: true, side: THREE.DoubleSide })
    );
  };
  group.add(buildEmbankment(-1), buildEmbankment(1));

  // 3. Main Asphalt Strip (젖은 노면 반사광 표현을 위해 MeshPhongMaterial 사용)
  const asphaltGeo = buildStripGeometry(
    samples,
    (s) => -s.widthLeft,
    (s) => s.widthRight,
    0.04
  );
  const dryAsphaltColor = new THREE.Color(0x262930);
  const wetAsphaltColor = new THREE.Color(0x11161f);
  const dryAsphaltSpec = new THREE.Color(0x101318);
  const wetAsphaltSpec = new THREE.Color(0x7b93ad);
  const asphaltMat = new THREE.MeshPhongMaterial({
    color: dryAsphaltColor.clone(),
    specular: dryAsphaltSpec.clone(),
    shininess: 6,
    side: THREE.DoubleSide,
  });
  const asphaltMesh = new THREE.Mesh(asphaltGeo, asphaltMat);
  group.add(asphaltMesh);

  // 4. Crisp White Track-Limit Lines
  const whiteMat = new THREE.MeshBasicMaterial({
    color: 0xf1f5f9,
    side: THREE.DoubleSide,
  });
  const leftLineGeo = buildStripGeometry(
    samples,
    (s) => -s.widthLeft + 0.05,
    (s) => -s.widthLeft + 0.3,
    0.06
  );
  const rightLineGeo = buildStripGeometry(
    samples,
    (s) => s.widthRight - 0.3,
    (s) => s.widthRight - 0.05,
    0.06
  );
  group.add(new THREE.Mesh(leftLineGeo, whiteMat), new THREE.Mesh(rightLineGeo, whiteMat));

  // 5. Alternating Red/White Kerbs
  const kerbRed = new THREE.Color(0xdc2626);
  const kerbWhite = new THREE.Color(0xf8fafc);
  const leftKerb = buildSegmentedSideMesh(
    samples,
    'left',
    (s) => s.widthLeft,
    (s) => s.widthLeft + 1.45,
    (s) => s.kerbLeft,
    0.075,
    (_s, idx) => (Math.floor(idx / 2) % 2 === 0 ? kerbRed : kerbWhite)
  );
  const rightKerb = buildSegmentedSideMesh(
    samples,
    'right',
    (s) => s.widthRight,
    (s) => s.widthRight + 1.45,
    (s) => s.kerbRight,
    0.075,
    (_s, idx) => (Math.floor(idx / 2) % 2 === 0 ? kerbRed : kerbWhite)
  );
  group.add(leftKerb, rightKerb);

  // 6. Wide Outer Low-Poly Guardrails (+/- 30.5m), automatically omitted on tight slalom/chicane insides
  const barrierMat = new THREE.MeshLambertMaterial({
    vertexColors: true,
    side: THREE.DoubleSide,
  });
  const barrierSteel = new THREE.Color(0x94a3b8);
  const barrierRed = new THREE.Color(0xdc2626);
  const barrierWhite = new THREE.Color(0xf1f5f9);
  const canPlaceWallVertex = (s: TrackSample, offsetSign: number): boolean => {
    const isInside =
      (offsetSign < 0 && s.curvature > 0) || (offsetSign > 0 && s.curvature < 0);
    if (isInside && Math.abs(s.curvature) > 0.015) return false;

    const wx = s.position.x + s.right.x * 30.5 * offsetSign;
    const wz = s.position.z + s.right.z * 30.5 * offsetSign;
    for (let j = 0; j < samples.length; j += 2) {
      const other = samples[j].position;
      const dx = wx - other.x;
      const dz = wz - other.z;
      if (dx * dx + dz * dz < 24 * 24) return false;
    }
    return true;
  };

  const buildWall = (offsetSign: number) => {
    const n = samples.length;
    const pos: number[] = [];
    const col: number[] = [];
    const idx: number[] = [];
    const dist = 30.5 * offsetSign;
    const height = 1.15;
    const valid = samples.map((s) => canPlaceWallVertex(s, offsetSign));

    for (let i = 0; i < n; i++) {
      if (!valid[i] || !valid[(i + 1) % n]) continue;
      const s0 = samples[i];
      const s1 = samples[(i + 1) % n];

      const wx0 = s0.position.x + s0.right.x * dist;
      const wz0 = s0.position.z + s0.right.z * dist;
      const wx1 = s1.position.x + s1.right.x * dist;
      const wz1 = s1.position.z + s1.right.z * dist;

      const base = pos.length / 3;
      pos.push(
        wx0, s0.position.y, wz0,
        wx0, s0.position.y + height, wz0,
        wx1, s1.position.y, wz1,
        wx1, s1.position.y + height, wz1
      );

      const isCornerBarrier = Math.abs(s0.curvature) > 0.0042;
      const c = isCornerBarrier
        ? Math.floor(i / 2) % 2 === 0
          ? barrierRed
          : barrierWhite
        : barrierSteel;
      col.push(c.r, c.g, c.b, c.r, c.g, c.b, c.r, c.g, c.b, c.r, c.g, c.b);
      idx.push(base, base + 2, base + 1, base + 1, base + 2, base + 3);
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    return new THREE.Mesh(geo, barrierMat);
  };
  group.add(buildWall(-1), buildWall(1));

  // 7. Start/Finish Line + Gantry + Grandstands + 22-Car Starting Grid + 3D Pit Lane & 11 Team Garages
  const gantryBulbs = addStartFinishStructures(group, samples[0]);
  addStartingGridMarkings(group, track);
  const pitCrewCtrl = addPitLaneAndGarages(group, track, teams);

  // 8. 차량별 레코드라인 및 동적 브레이킹 포인트 스트립
  const n = samples.length;
  const lineHalfWidth = 0.42;
  const lineColors = new Float32Array((n + 1) * 2 * 3);
  const brakingGeo = buildStripGeometry(
    samples,
    () => -lineHalfWidth,
    () => lineHalfWidth,
    0.09,
    () => new THREE.Color(0x22c55e)
  );
  brakingGeo.setAttribute('color', new THREE.BufferAttribute(lineColors, 3));

  const brakingMat = new THREE.MeshBasicMaterial({
    vertexColors: true,
    transparent: true,
    opacity: 0.82,
    side: THREE.DoubleSide,
  });
  const brakingLineMesh = new THREE.Mesh(brakingGeo, brakingMat);
  group.add(brakingLineMesh);

  let activeProfile: RacingLineProfile | null = null;

  /** 선택된 차량의 레코드라인 횡방향 오프셋에 맞춰 브레이킹 라인 스트립 정점을 제자리 갱신한다. */
  const setRacingLineProfile = (profile: RacingLineProfile): void => {
    activeProfile = profile;
    const posAttr = brakingGeo.getAttribute('position') as THREE.BufferAttribute;
    const arr = posAttr.array as Float32Array;
    const offsets = profile.lateralOffsets;

    for (let i = 0; i <= n; i++) {
      const idx = i % n;
      const s = samples[idx];
      const centerOff = idx < offsets.length ? offsets[idx] : 0;
      const lOff = centerOff - lineHalfWidth;
      const rOff = centerOff + lineHalfWidth;

      const vIdx = i * 2;
      arr[vIdx * 3] = s.position.x + s.right.x * lOff;
      arr[vIdx * 3 + 1] = s.position.y + 0.09;
      arr[vIdx * 3 + 2] = s.position.z + s.right.z * lOff;

      arr[(vIdx + 1) * 3] = s.position.x + s.right.x * rOff;
      arr[(vIdx + 1) * 3 + 1] = s.position.y + 0.09;
      arr[(vIdx + 1) * 3 + 2] = s.position.z + s.right.z * rOff;
    }
    posAttr.needsUpdate = true;
    brakingGeo.computeBoundingSphere();
  };

  const colorGreen = new THREE.Color(0x22c55e);
  const colorYellow = new THREE.Color(0xfacc15);
  const colorRed = new THREE.Color(0xef4444);
  const tmpColor = new THREE.Color();

  const updateBrakingLineColors = (
    carSpeedMps: number,
    tireLife = 1.0,
    wingDamage = 0,
    wetGripMult = 1.0
  ): void => {
    const colorAttr = brakingGeo.getAttribute('color') as THREE.BufferAttribute;
    const arr = colorAttr.array as Float32Array;
    // 퀵·풀 레이스 중 타이어 마모·프론트윙 손상·노면 젖음도에 따른 제동 한계 저하를 라인 색상에 실시간 반영
    const wetScale = Math.max(0.42, Math.min(1.0, wetGripMult));
    const gripScale = Math.max(
      0.42,
      computeTireLifeGrip(tireLife) *
        (1 - Math.max(0, Math.min(1, wingDamage)) * 0.24) *
        wetScale
    );
    const speedLimitScale = Math.sqrt(gripScale);

    for (let i = 0; i <= n; i++) {
      const idx = i % n;
      const baseTarget = activeProfile
        ? activeProfile.targetSpeeds[idx]
        : samples[idx].targetSpeedMps;
      const baseBrake = activeProfile
        ? activeProfile.brakeIntensity[idx]
        : samples[idx].brakeIntensity;

      const effTarget = baseTarget * speedLimitScale;
      const excessRatio = (carSpeedMps - effTarget - 1.5) / 10.5;
      const intensity = Math.max(0, Math.min(1, Math.max(baseBrake, excessRatio)));

      if (intensity >= 0.45) {
        const u = Math.min(1, (intensity - 0.45) / 0.45);
        tmpColor.copy(colorYellow).lerp(colorRed, u);
      } else {
        const u = intensity / 0.45;
        tmpColor.copy(colorGreen).lerp(colorYellow, u);
      }

      const vIdx = i * 2;
      arr[vIdx * 3] = tmpColor.r;
      arr[vIdx * 3 + 1] = tmpColor.g;
      arr[vIdx * 3 + 2] = tmpColor.b;
      arr[(vIdx + 1) * 3] = tmpColor.r;
      arr[(vIdx + 1) * 3 + 1] = tmpColor.g;
      arr[(vIdx + 1) * 3 + 2] = tmpColor.b;
    }
    colorAttr.needsUpdate = true;
  };

  updateBrakingLineColors(0);

  return {
    group,
    brakingLineMesh,
    setRacingLineProfile,
    updateBrakingLineColors,
    setBrakingLineVisible: (visible: boolean) => {
      brakingLineMesh.visible = visible;
    },
    setGantryLights: (litCount: number) => {
      for (let i = 0; i < gantryBulbs.length; i++) {
        const mat = gantryBulbs[i].material as THREE.MeshBasicMaterial;
        mat.color.setHex(i < litCount ? 0xef4444 : 0x1e293b);
      }
    },
    setTeamPitCrewStates: pitCrewCtrl.setStates,
    setWeather: (wetness: number) => {
      const w = Math.max(0, Math.min(1, wetness));
      asphaltMat.color.copy(dryAsphaltColor).lerp(wetAsphaltColor, w);
      asphaltMat.specular.copy(dryAsphaltSpec).lerp(wetAsphaltSpec, w);
      asphaltMat.shininess = 6 + w * 72;
    },
    dispose: () => {
      disposeGroupResources(group);
    },
  };
}

function addStartFinishStructures(group: THREE.Group, start: TrackSample): THREE.Mesh[] {
  const sfGroup = new THREE.Group();
  const yaw = Math.atan2(start.tangent.x, start.tangent.z);
  sfGroup.position.set(start.position.x, start.position.y, start.position.z);
  sfGroup.rotation.y = yaw;

  // Checkered start line strip
  const sfCanvas = document.createElement('canvas');
  sfCanvas.width = 64;
  sfCanvas.height = 16;
  const ctx = sfCanvas.getContext('2d');
  if (ctx) {
    for (let r = 0; r < 2; r++) {
      for (let c = 0; c < 16; c++) {
        ctx.fillStyle = (r + c) % 2 === 0 ? '#f8fafc' : '#0f172a';
        ctx.fillRect(c * 4, r * 8, 4, 8);
      }
    }
  }
  const tex = new THREE.CanvasTexture(sfCanvas);
  tex.magFilter = THREE.NearestFilter;
  const lineMesh = new THREE.Mesh(
    new THREE.PlaneGeometry(start.widthLeft + start.widthRight, 2.2),
    new THREE.MeshBasicMaterial({ map: tex })
  );
  lineMesh.rotation.x = -Math.PI / 2;
  lineMesh.position.y = 0.08;
  sfGroup.add(lineMesh);

  // Overhead gantry + 5 red light pods
  const gantryMat = new THREE.MeshLambertMaterial({ color: 0x1e293b });
  const pillarGeo = new THREE.BoxGeometry(0.7, 7.2, 0.7);
  const leftPillar = new THREE.Mesh(pillarGeo, gantryMat);
  leftPillar.position.set(-(start.widthLeft + 2.2), 3.6, 0);
  const rightPillar = new THREE.Mesh(pillarGeo, gantryMat);
  rightPillar.position.set(start.widthRight + 2.2, 3.6, 0);
  const crossbar = new THREE.Mesh(
    new THREE.BoxGeometry(start.widthLeft + start.widthRight + 5.2, 1.0, 1.1),
    gantryMat
  );
  crossbar.position.set(0, 6.7, 0);
  sfGroup.add(leftPillar, rightPillar, crossbar);

  const podGeo = new THREE.BoxGeometry(0.45, 0.75, 0.35);
  const podMat = new THREE.MeshLambertMaterial({ color: 0x090d14 });
  const lightGeo = new THREE.CircleGeometry(0.14, 10);
  const bulbs: THREE.Mesh[] = [];
  for (let i = -2; i <= 2; i++) {
    const pod = new THREE.Mesh(podGeo, podMat);
    pod.position.set(i * 1.05, 5.95, 0.45);
    const bulbMat = new THREE.MeshBasicMaterial({ color: 0xef4444 });
    const bulb = new THREE.Mesh(lightGeo, bulbMat);
    bulb.position.set(i * 1.05, 5.95, 0.64);
    bulbs.push(bulb);
    sfGroup.add(pod, bulb);
  }

  // Pit wall & Main Grandstand (behind 30.5m barrier)
  const standMat = new THREE.MeshLambertMaterial({ color: 0x475569 });
  const roofMat = new THREE.MeshLambertMaterial({ color: 0xe11d48 });
  for (let i = -1; i <= 1; i++) {
    const stand = new THREE.Mesh(new THREE.BoxGeometry(8, 7, 36), standMat);
    stand.position.set(-38, 3.5, i * 44);
    const roof = new THREE.Mesh(new THREE.BoxGeometry(10, 0.6, 37), roofMat);
    roof.position.set(-37, 7.4, i * 44);
    sfGroup.add(stand, roof);
  }

  group.add(sfGroup);
  return bulbs;
}

/** 스플라인 아크 거리 s 지점의 보간된 위치·접선·우측벡터·경사각을 산출한다. */
function sampleTrackPoseAtS(
  track: TrackSpline,
  sRaw: number
): {
  x: number;
  y: number;
  z: number;
  tx: number;
  tz: number;
  rx: number;
  rz: number;
  yaw: number;
  pitch: number;
  widthRight: number;
} {
  const total = track.totalLength;
  const s = ((sRaw % total) + total) % total;
  const n = track.samples.length;
  const fIdx = (s / total) * n;
  const i0 = Math.floor(fIdx) % n;
  const i1 = (i0 + 1) % n;
  const alpha = fIdx - Math.floor(fIdx);

  const a = track.samples[i0];
  const b = track.samples[i1];
  const x = a.position.x + (b.position.x - a.position.x) * alpha;
  const y = a.position.y + (b.position.y - a.position.y) * alpha;
  const z = a.position.z + (b.position.z - a.position.z) * alpha;
  const tx = a.tangent.x + (b.tangent.x - a.tangent.x) * alpha;
  const tz = a.tangent.z + (b.tangent.z - a.tangent.z) * alpha;
  const rx = a.right.x + (b.right.x - a.right.x) * alpha;
  const rz = a.right.z + (b.right.z - a.right.z) * alpha;
  const ds = total / n;
  const slope = (b.position.y - a.position.y) / ds;

  return {
    x,
    y,
    z,
    tx,
    tz,
    rx,
    rz,
    yaw: Math.atan2(tx, tz),
    pitch: Math.atan(slope),
    widthRight: a.widthRight + (b.widthRight - a.widthRight) * alpha,
  };
}

/** 22대 F1 스탠딩 스타트 규격에 맞춘 바닥 그리드 박스(U자 백선 + 황색 정지선 + 번호)를 배치한다. */
function addStartingGridMarkings(group: THREE.Group, track: TrackSpline): void {
  const gridGroup = new THREE.Group();
  const whiteMat = new THREE.MeshBasicMaterial({ color: 0xf8fafc, side: THREE.DoubleSide });
  const yellowMat = new THREE.MeshBasicMaterial({ color: 0xfacc15, side: THREE.DoubleSide });

  const frontBarGeo = new THREE.PlaneGeometry(2.7, 0.22);
  const sideBarGeo = new THREE.PlaneGeometry(0.22, 1.85);
  const yellowMarkGeo = new THREE.PlaneGeometry(0.55, 0.16);
  const numPlaneGeo = new THREE.PlaneGeometry(1.1, 1.1);

  for (let idx = 0; idx < 22; idx++) {
    // RaceSessionManager.startMainRace()와 100% 동일한 그리드 좌표
    const slotDistBehind = 14 + idx * 8.5;
    const lateral = idx % 2 === 0 ? -2.7 : 2.7;
    const pose = sampleTrackPoseAtS(track, track.totalLength - slotDistBehind);

    const slot = new THREE.Group();
    slot.rotation.order = 'YXZ';
    slot.position.set(
      pose.x + pose.rx * lateral,
      pose.y + 0.068,
      pose.z + pose.rz * lateral
    );
    slot.rotation.y = pose.yaw;
    slot.rotation.x = -pose.pitch;

    // 전방 U자 가로선 (+Z가 진행 방향)
    const frontBar = new THREE.Mesh(frontBarGeo, whiteMat);
    frontBar.rotation.x = -Math.PI / 2;
    frontBar.position.set(0, 0, 2.85);

    const leftBar = new THREE.Mesh(sideBarGeo, whiteMat);
    leftBar.rotation.x = -Math.PI / 2;
    leftBar.position.set(1.24, 0, 2.02);

    const rightBar = new THREE.Mesh(sideBarGeo, whiteMat);
    rightBar.rotation.x = -Math.PI / 2;
    rightBar.position.set(-1.24, 0, 2.02);

    // 앞바퀴 정지 위치 기준 황색 보조 마커
    const yellowMarker = new THREE.Mesh(yellowMarkGeo, yellowMat);
    yellowMarker.rotation.x = -Math.PI / 2;
    yellowMarker.position.set(idx % 2 === 0 ? 1.65 : -1.65, 0.002, 1.65);

    slot.add(frontBar, leftBar, rightBar, yellowMarker);

    // 바닥 그리드 순위 번호 (1~22)
    if (typeof document !== 'undefined') {
      const c = document.createElement('canvas');
      c.width = 64;
      c.height = 64;
      const ctx = c.getContext('2d');
      if (ctx) {
        ctx.clearRect(0, 0, 64, 64);
        ctx.fillStyle = 'rgba(248, 250, 252, 0.78)';
        ctx.font = '900 36px Inter, system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(String(idx + 1), 32, 34);
      }
      const numTex = new THREE.CanvasTexture(c);
      const numMesh = new THREE.Mesh(
        numPlaneGeo,
        new THREE.MeshBasicMaterial({ map: numTex, transparent: true, side: THREE.DoubleSide })
      );
      numMesh.rotation.x = -Math.PI / 2;
      numMesh.rotation.z = Math.PI;
      numMesh.position.set(0, 0.002, 3.65);
      slot.add(numMesh);
    }

    gridGroup.add(slot);
  }

  group.add(gridGroup);
}

function smoothstep01(x: number): number {
  const t = Math.max(0, Math.min(1, x));
  return t * t * (3 - 2 * t);
}

/** 홈 스트레이트 우측 본선과 자연스럽게 연결되는 확장형 3D 피트레인, 피트월, 11개 팀 개러지·피트박스·크루를 배치한다. */
function addPitLaneAndGarages(
  group: THREE.Group,
  track: TrackSpline,
  teams: TeamDef[]
): { setStates: (states: readonly TeamPitCrewState[]) => void } {
  const pitGroup = new THREE.Group();
  const total = track.totalLength;

  // 피트레인 레이아웃 상수 (RaceSessionManager와 동일 기준)
  const ENTRY_START_S = -255;
  const WALL_START_S = -185;
  const WALL_END_S = 25;
  const EXIT_END_S = 100;
  const WALL_EXTRA = 2.2;
  const LANE_DIVIDER_EXTRA = 8.6;
  const BOX_CENTER_EXTRA = 11.6;
  const OUTER_EXTRA = 15.8;

  // 1. 본선 아스팔트와 틈 없이 이어지는 Y자 진입/탈출 램프 + 확장형 피트레인 포장 (폭 13.6m)
  const segCount = 96;
  const pitPos: number[] = [];
  const pitIdx: number[] = [];
  const blendPos: number[] = [];
  const blendIdx: number[] = [];

  for (let i = 0; i <= segCount; i++) {
    const u = i / segCount;
    const sNow = ENTRY_START_S + (EXIT_END_S - ENTRY_START_S) * u;
    const p = sampleTrackPoseAtS(track, total + sNow);

    // 진입/탈출 구간은 본선 우측 가장자리(widthRight - 0.15)에서 시작해 부드럽게 확장·수렴
    let rampBlend = 1.0;
    if (sNow < WALL_START_S) {
      rampBlend = smoothstep01((sNow - ENTRY_START_S) / (WALL_START_S - ENTRY_START_S));
    } else if (sNow > WALL_END_S) {
      rampBlend = 1.0 - smoothstep01((sNow - WALL_END_S) / (EXIT_END_S - WALL_END_S));
    }

    // 본선–피트월 사이 에이프런까지 한 장의 연속 아스팔트로 깔아 잔디 틈을 완전히 제거
    const innerOff = p.widthRight - 0.15;
    const outerOff = p.widthRight + 0.35 + (OUTER_EXTRA - 0.35) * rampBlend;

    const ix = p.x + p.rx * innerOff;
    const iz = p.z + p.rz * innerOff;
    const ox = p.x + p.rx * outerOff;
    const oz = p.z + p.rz * outerOff;
    pitPos.push(ix, p.y + 0.043, iz, ox, p.y + 0.043, oz);
    if (i < segCount) {
      const b = i * 2;
      pitIdx.push(b, b + 2, b + 1, b + 1, b + 2, b + 3);
    }

    // 피트레인 외곽 경계 흰색 가이드라인
    const blIn = outerOff - 0.28;
    const blOut = outerOff - 0.05;
    blendPos.push(
      p.x + p.rx * blIn,
      p.y + 0.062,
      p.z + p.rz * blIn,
      p.x + p.rx * blOut,
      p.y + 0.062,
      p.z + p.rz * blOut
    );
    if (i < segCount) {
      const b = i * 2;
      blendIdx.push(b, b + 2, b + 1, b + 1, b + 2, b + 3);
    }
  }

  const pitGeo = new THREE.BufferGeometry();
  pitGeo.setAttribute('position', new THREE.Float32BufferAttribute(pitPos, 3));
  pitGeo.setIndex(pitIdx);
  pitGeo.computeVertexNormals();
  pitGroup.add(
    new THREE.Mesh(
      pitGeo,
      new THREE.MeshLambertMaterial({ color: 0x232730, side: THREE.DoubleSide })
    )
  );

  const blendGeo = new THREE.BufferGeometry();
  blendGeo.setAttribute('position', new THREE.Float32BufferAttribute(blendPos, 3));
  blendGeo.setIndex(blendIdx);
  pitGroup.add(
    new THREE.Mesh(
      blendGeo,
      new THREE.MeshBasicMaterial({ color: 0xe2e8f0, side: THREE.DoubleSide })
    )
  );

  // 2. 패스트 레인(주행) / 워킹 레인(피트박스) 구분 흰색 라인 (s = -185 ~ +25)
  const divSegs = 44;
  const divPos: number[] = [];
  const divIdx: number[] = [];
  for (let i = 0; i <= divSegs; i++) {
    const sNow = WALL_START_S + ((WALL_END_S - WALL_START_S) * i) / divSegs;
    const p = sampleTrackPoseAtS(track, total + sNow);
    const lOff = p.widthRight + LANE_DIVIDER_EXTRA - 0.1;
    const rOff = p.widthRight + LANE_DIVIDER_EXTRA + 0.1;
    divPos.push(
      p.x + p.rx * lOff,
      p.y + 0.064,
      p.z + p.rz * lOff,
      p.x + p.rx * rOff,
      p.y + 0.064,
      p.z + p.rz * rOff
    );
    if (i < divSegs) {
      const b = i * 2;
      divIdx.push(b, b + 2, b + 1, b + 1, b + 2, b + 3);
    }
  }
  const divGeo = new THREE.BufferGeometry();
  divGeo.setAttribute('position', new THREE.Float32BufferAttribute(divPos, 3));
  divGeo.setIndex(divIdx);
  pitGroup.add(
    new THREE.Mesh(divGeo, new THREE.MeshBasicMaterial({ color: 0xf8fafc, side: THREE.DoubleSide }))
  );

  // 3. 피트 속도 제한(80 km/h) 시작선(-185m) 및 해제선(+25m) 바닥 마킹 + 진입 유도 화살표
  const limitMat = new THREE.MeshBasicMaterial({ color: 0xfacc15, side: THREE.DoubleSide });
  for (const sLine of [WALL_START_S, WALL_END_S]) {
    const p = sampleTrackPoseAtS(track, total + sLine);
    const lineWidth = OUTER_EXTRA - WALL_EXTRA;
    const centerOff = p.widthRight + (WALL_EXTRA + OUTER_EXTRA) * 0.5;
    const m = new THREE.Mesh(new THREE.PlaneGeometry(lineWidth, 0.36), limitMat);
    m.rotation.order = 'YXZ';
    m.position.set(p.x + p.rx * centerOff, p.y + 0.066, p.z + p.rz * centerOff);
    m.rotation.y = p.yaw;
    m.rotation.x = -Math.PI / 2 - p.pitch;
    pitGroup.add(m);
  }

  // 피트 진입로 바닥 "PIT IN >>>" 유도 화살표 마킹 (브라우저 환경)
  if (typeof document !== 'undefined') {
    const arrowCanvas = document.createElement('canvas');
    arrowCanvas.width = 256;
    arrowCanvas.height = 128;
    const actx = arrowCanvas.getContext('2d');
    if (actx) {
      actx.clearRect(0, 0, 256, 128);
      actx.fillStyle = 'rgba(250, 204, 21, 0.92)';
      actx.font = '900 44px Inter, system-ui, sans-serif';
      actx.textAlign = 'center';
      actx.textBaseline = 'middle';
      actx.fillText('PIT IN', 128, 38);
      actx.strokeStyle = 'rgba(250, 204, 21, 0.95)';
      actx.lineWidth = 10;
      actx.lineCap = 'round';
      actx.lineJoin = 'round';
      for (const cx of [74, 128, 182]) {
        actx.beginPath();
        actx.moveTo(cx - 18, 78);
        actx.lineTo(cx + 4, 96);
        actx.lineTo(cx - 18, 114);
        actx.stroke();
      }
    }
    const arrowTex = new THREE.CanvasTexture(arrowCanvas);
    const arrowMat = new THREE.MeshBasicMaterial({
      map: arrowTex,
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      side: THREE.DoubleSide,
    });
    const arrowGeo = new THREE.PlaneGeometry(3.2, 1.8);
    for (const [idx, sMark] of [-242, -222, -202].entries()) {
      const p = sampleTrackPoseAtS(track, total + sMark);
      const latOff = p.widthRight + 1.2 + idx * 1.15;
      const m = new THREE.Mesh(arrowGeo, arrowMat);
      m.rotation.order = 'YXZ';
      m.position.set(p.x + p.rx * latOff, p.y + 0.068, p.z + p.rz * latOff);
      m.rotation.y = p.yaw;
      m.rotation.x = -Math.PI / 2 - p.pitch;
      m.rotation.z = Math.PI;
      pitGroup.add(m);
    }
  }

  // 4. 본선과 피트레인을 구분하는 콘크리트 피트월 (s = -185m ~ +25m)
  const wallSegs = 44;
  const wallPos: number[] = [];
  const wallIdx: number[] = [];
  for (let i = 0; i <= wallSegs; i++) {
    const sNow = WALL_START_S + ((WALL_END_S - WALL_START_S) * i) / wallSegs;
    const p = sampleTrackPoseAtS(track, total + sNow);
    const wx = p.x + p.rx * (p.widthRight + WALL_EXTRA);
    const wz = p.z + p.rz * (p.widthRight + WALL_EXTRA);
    wallPos.push(wx, p.y + 0.04, wz, wx, p.y + 1.15, wz);
    if (i < wallSegs) {
      const b = i * 2;
      wallIdx.push(b, b + 2, b + 1, b + 1, b + 2, b + 3);
    }
  }
  const wallGeo = new THREE.BufferGeometry();
  wallGeo.setAttribute('position', new THREE.Float32BufferAttribute(wallPos, 3));
  wallGeo.setIndex(wallIdx);
  wallGeo.computeVertexNormals();
  pitGroup.add(
    new THREE.Mesh(
      wallGeo,
      new THREE.MeshLambertMaterial({ color: 0xdbe4ef, side: THREE.DoubleSide })
    )
  );

  // 5. 11개 팀 개러지, 팀별 피트박스 마킹, 오버헤드 신호등, 팀 컬러 피트 크루 배치
  const teamCount = Math.max(1, teams.length || 11);
  const rigMat = new THREE.MeshLambertMaterial({ color: 0x334155 });
  const garageBodyMat = new THREE.MeshLambertMaterial({ color: 0x1e293b });
  const garageDoorMat = new THREE.MeshLambertMaterial({ color: 0x0b101b });
  const garageRoofMat = new THREE.MeshLambertMaterial({ color: 0x475569 });
  const suitMat = new THREE.MeshLambertMaterial({ color: 0x0f172a });
  const helmetMat = new THREE.MeshLambertMaterial({ color: 0xf8fafc });

  const boxFrontGeo = new THREE.PlaneGeometry(3.2, 0.22);
  const boxSideGeo = new THREE.PlaneGeometry(0.22, 5.8);
  // 피트 갠트리 수직 기둥은 개러지 전면 파사드 상단에서 뻗는 캔틸레버 구조로 대체해 2면 베이 출차를 가리지 않음
  const rigBracketGeo = new THREE.BoxGeometry(0.24, 0.55, 0.24);
  const rigArmGeo = new THREE.BoxGeometry(4.3, 0.2, 0.24);
  const pitLightGeo = new THREE.BoxGeometry(0.92, 0.32, 0.28);
  // 개방형 3D 개러지 내부(깊이 8.3m, 출입구 폭 10.0m, 2면 병렬 주차 베이) 공용 지오메트리·재질
  const garageFloorGeo = new THREE.PlaneGeometry(8.5, 13.6);
  const garageBayLineWGeo = new THREE.PlaneGeometry(4.4, 0.12);
  const garageBayLineLGeo = new THREE.PlaneGeometry(0.12, 2.5);
  const garageBackWallGeo = new THREE.BoxGeometry(0.32, 4.7, 13.8);
  const garageSideWallGeo = new THREE.BoxGeometry(8.4, 4.7, 0.28);
  const garageStripeBackGeo = new THREE.BoxGeometry(0.08, 0.28, 13.2);
  const garageStripeSideGeo = new THREE.BoxGeometry(8.0, 0.28, 0.08);
  const garagePillarGeo = new THREE.BoxGeometry(0.46, 3.55, 1.85);
  const garageRoofGeo = new THREE.BoxGeometry(8.9, 0.38, 14.2);
  const garageLedGeo = new THREE.BoxGeometry(0.34, 0.08, 10.6);
  const garageBackBoardGeo = new THREE.PlaneGeometry(8.2, 2.2);
  const garageTireGeo = new THREE.CylinderGeometry(0.33, 0.33, 0.34, 14);
  const garageRackPostGeo = new THREE.BoxGeometry(0.08, 1.5, 1.9);
  const garageCabinetGeo = new THREE.BoxGeometry(0.75, 1.1, 2.4);
  const garageMonitorGeo = new THREE.BoxGeometry(0.18, 0.65, 1.25);
  const garageWallInnerMat = new THREE.MeshLambertMaterial({ color: 0xdbe4ef });
  const garageFloorMat = new THREE.MeshLambertMaterial({ color: 0x181f2c, side: THREE.DoubleSide });
  const garageLedMat = new THREE.MeshBasicMaterial({ color: 0xf8fafc });
  const garageTireMat = new THREE.MeshLambertMaterial({ color: 0x111827 });
  const garageTireRimSoftMat = new THREE.MeshBasicMaterial({ color: 0xef4444 });
  const garageTireRimMedMat = new THREE.MeshBasicMaterial({ color: 0xfacc15 });
  const garageTireWallRingGeo = new THREE.TorusGeometry(0.24, 0.035, 6, 14);
  const fasciaGeo = new THREE.BoxGeometry(0.42, 0.92, 14.2);
  const signGeo = new THREE.PlaneGeometry(8.8, 0.78);
  const bodyGeo = new THREE.BoxGeometry(0.46, 0.85, 0.32);
  const headGeo = new THREE.SphereGeometry(0.18, 8, 8);
  const legGeo = new THREE.BoxGeometry(0.4, 0.65, 0.26);

  const teamControllers: Array<{
    lightMat: THREE.MeshBasicMaterial;
    crews: Array<{
      mesh: THREE.Group;
      idleX: number;
      workX: number;
      idleZ: number;
      workZ: number;
    }>;
  }> = [];

  for (let tIdx = 0; tIdx < teamCount; tIdx++) {
    const team = teams[tIdx];
    const primaryHex = team?.colors.primary ?? '#f97316';
    const labelText = team?.shortName ?? `TEAM ${tIdx + 1}`;
    const pitBoxS = -165 + tIdx * 15;
    const boxPose = sampleTrackPoseAtS(track, total + pitBoxS);
    const boxLateral = boxPose.widthRight + BOX_CENTER_EXTRA;

    const boxGroup = new THREE.Group();
    boxGroup.rotation.order = 'YXZ';
    boxGroup.position.set(
      boxPose.x + boxPose.rx * boxLateral,
      boxPose.y + 0.062,
      boxPose.z + boxPose.rz * boxLateral
    );
    boxGroup.rotation.y = boxPose.yaw;
    boxGroup.rotation.x = -boxPose.pitch;

    // 팀 컬러 피트박스 바닥 사각형
    const teamOutlineMat = new THREE.MeshBasicMaterial({ color: primaryHex, side: THREE.DoubleSide });
    const boxFront = new THREE.Mesh(boxFrontGeo, teamOutlineMat);
    boxFront.rotation.x = -Math.PI / 2;
    boxFront.position.set(0, 0.01, 2.8);
    const boxBack = new THREE.Mesh(boxFrontGeo, teamOutlineMat);
    boxBack.rotation.x = -Math.PI / 2;
    boxBack.position.set(0, 0.01, -2.8);
    const boxLeft = new THREE.Mesh(boxSideGeo, teamOutlineMat);
    boxLeft.rotation.x = -Math.PI / 2;
    boxLeft.position.set(1.5, 0.01, 0);
    const boxRight = new THREE.Mesh(boxSideGeo, teamOutlineMat);
    boxRight.rotation.x = -Math.PI / 2;
    boxRight.position.set(-1.5, 0.01, 0);
    boxGroup.add(boxFront, boxBack, boxLeft, boxRight);

    // 오버헤드 피트 갠트리(상단 파사드 캔틸레버 지지) & 팀별 출발 신호등
    const rigBracket = new THREE.Mesh(rigBracketGeo, rigMat);
    rigBracket.position.set(-4.08, 3.75, 2.6);
    const rigArm = new THREE.Mesh(rigArmGeo, rigMat);
    rigArm.position.set(-2.05, 3.52, 2.6);
    const lightMat = new THREE.MeshBasicMaterial({ color: 0xef4444 });
    const pitLight = new THREE.Mesh(pitLightGeo, lightMat);
    pitLight.position.set(0, 3.22, 2.6);
    boxGroup.add(rigBracket, rigArm, pitLight);

    // 개방형 팀 개러지 내부 베이 (x ∈ [-12.4, -4.1], 출입구 z ∈ [-5.0, +5.0] 개방, 2대 병렬 주차 베이 z = ±2.2)
    const gFloor = new THREE.Mesh(garageFloorGeo, garageFloorMat);
    gFloor.rotation.x = -Math.PI / 2;
    gFloor.position.set(-8.25, 0.015, 0);
    for (const bayZ of [2.2, -2.2]) {
      const bayTop = new THREE.Mesh(garageBayLineWGeo, teamOutlineMat);
      bayTop.rotation.x = -Math.PI / 2;
      bayTop.position.set(-7.8, 0.024, bayZ + 1.25);
      const bayBot = new THREE.Mesh(garageBayLineWGeo, teamOutlineMat);
      bayBot.rotation.x = -Math.PI / 2;
      bayBot.position.set(-7.8, 0.024, bayZ - 1.25);
      const bayRear = new THREE.Mesh(garageBayLineLGeo, teamOutlineMat);
      bayRear.rotation.x = -Math.PI / 2;
      bayRear.position.set(-10.0, 0.024, bayZ);
      boxGroup.add(bayTop, bayBot, bayRear);
    }

    const gBackWall = new THREE.Mesh(garageBackWallGeo, garageWallInnerMat);
    gBackWall.position.set(-12.35, 2.35, 0);
    const gLeftWall = new THREE.Mesh(garageSideWallGeo, garageWallInnerMat);
    gLeftWall.position.set(-8.25, 2.35, 6.85);
    const gRightWall = new THREE.Mesh(garageSideWallGeo, garageWallInnerMat);
    gRightWall.position.set(-8.25, 2.35, -6.85);

    const fasciaMat = new THREE.MeshLambertMaterial({ color: primaryHex });
    const gStripeBack = new THREE.Mesh(garageStripeBackGeo, fasciaMat);
    gStripeBack.position.set(-12.16, 1.45, 0);
    const gStripeLeft = new THREE.Mesh(garageStripeSideGeo, fasciaMat);
    gStripeLeft.position.set(-8.25, 1.45, 6.68);
    const gStripeRight = new THREE.Mesh(garageStripeSideGeo, fasciaMat);
    gStripeRight.position.set(-8.25, 1.45, -6.68);

    const gPillarLeft = new THREE.Mesh(garagePillarGeo, garageBodyMat);
    gPillarLeft.position.set(-4.2, 1.775, 5.92);
    const gPillarRight = new THREE.Mesh(garagePillarGeo, garageBodyMat);
    gPillarRight.position.set(-4.2, 1.775, -5.92);
    const gRoof = new THREE.Mesh(garageRoofGeo, garageRoofMat);
    gRoof.position.set(-8.2, 4.75, 0);
    const gFascia = new THREE.Mesh(fasciaGeo, fasciaMat);
    gFascia.position.set(-4.16, 3.98, 0);

    boxGroup.add(
      gFloor,
      gBackWall,
      gLeftWall,
      gRightWall,
      gStripeBack,
      gStripeLeft,
      gStripeRight,
      gPillarLeft,
      gPillarRight,
      gRoof,
      gFascia
    );

    // 천장 LED 라이트 바 3줄
    for (const lx of [-6.0, -8.2, -10.4]) {
      const led = new THREE.Mesh(garageLedGeo, garageLedMat);
      led.position.set(lx, 4.52, 0);
      boxGroup.add(led);
    }

    // 내부 소품: 타이어 랙 2대 (우측 벽면), 공구 캐비닛·모니터 스탠드 (좌측 벽면)
    for (const [rIdx, rx] of [-7.0, -9.3].entries()) {
      const rackFrame = new THREE.Mesh(garageRackPostGeo, garageDoorMat);
      rackFrame.position.set(rx, 0.75, -5.6);
      boxGroup.add(rackFrame);
      const ringMat = rIdx === 0 ? garageTireRimSoftMat : garageTireRimMedMat;
      for (let w = 0; w < 4; w++) {
        const tz = -6.2 + w * 0.4;
        const tire = new THREE.Mesh(garageTireGeo, garageTireMat);
        tire.rotation.x = Math.PI / 2;
        tire.position.set(rx + 0.1, 0.92, tz);
        const ring = new THREE.Mesh(garageTireWallRingGeo, ringMat);
        ring.position.set(rx + 0.1, 0.92, tz + 0.18);
        boxGroup.add(tire, ring);
      }
    }
    const cabinet = new THREE.Mesh(garageCabinetGeo, fasciaMat);
    cabinet.position.set(-7.6, 0.55, 5.75);
    const monitor = new THREE.Mesh(garageMonitorGeo, garageDoorMat);
    monitor.position.set(-5.6, 1.45, 4.95);
    boxGroup.add(cabinet, monitor);

    // 팀명 간판 (외벽 +X 면) 및 후면 내벽 대형 팀 브랜딩 보드 (브라우저 환경)
    if (typeof document !== 'undefined') {
      const c = document.createElement('canvas');
      c.width = 512;
      c.height = 64;
      const ctx = c.getContext('2d');
      if (ctx) {
        ctx.fillStyle = '#0f172a';
        ctx.fillRect(0, 0, 512, 64);
        ctx.fillStyle = primaryHex;
        ctx.fillRect(0, 0, 18, 64);
        ctx.fillRect(494, 0, 18, 64);
        ctx.fillStyle = '#f8fafc';
        ctx.font = '900 34px Inter, system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(labelText.toUpperCase(), 256, 34);
      }
      const signTex = new THREE.CanvasTexture(c);
      const signMesh = new THREE.Mesh(
        signGeo,
        new THREE.MeshBasicMaterial({ map: signTex })
      );
      signMesh.position.set(-3.93, 3.98, 0);
      signMesh.rotation.y = Math.PI / 2;
      boxGroup.add(signMesh);

      const bc = document.createElement('canvas');
      bc.width = 512;
      bc.height = 140;
      const bctx = bc.getContext('2d');
      if (bctx) {
        bctx.fillStyle = '#0b1120';
        bctx.fillRect(0, 0, 512, 140);
        bctx.fillStyle = primaryHex;
        bctx.fillRect(0, 0, 512, 16);
        bctx.fillRect(0, 124, 512, 16);
        bctx.fillStyle = '#f8fafc';
        bctx.font = '900 46px Inter, system-ui, sans-serif';
        bctx.textAlign = 'center';
        bctx.textBaseline = 'middle';
        bctx.fillText(labelText.toUpperCase(), 256, 60);
        bctx.fillStyle = '#94a3b8';
        bctx.font = '700 20px Inter, system-ui, sans-serif';
        bctx.fillText('APEX GP · GARAGE TELEMETRY BAY', 256, 102);
      }
      const backBoardTex = new THREE.CanvasTexture(bc);
      const backBoard = new THREE.Mesh(
        garageBackBoardGeo,
        new THREE.MeshBasicMaterial({ map: backBoardTex })
      );
      backBoard.position.set(-12.12, 2.75, 0);
      backBoard.rotation.y = Math.PI / 2;
      boxGroup.add(backBoard);
    }

    // 팀 컬러 유니폼 로우폴리 피트 크루 5명
    const vestMat = new THREE.MeshLambertMaterial({ color: primaryHex });
    const makeCrew = (): THREE.Group => {
      const g = new THREE.Group();
      const legs = new THREE.Mesh(legGeo, suitMat);
      legs.position.y = 0.325;
      const torso = new THREE.Mesh(bodyGeo, vestMat);
      torso.position.y = 1.05;
      const head = new THREE.Mesh(headGeo, helmetMat);
      head.position.y = 1.66;
      g.add(legs, torso, head);
      return g;
    };

    const crews = [
      { mesh: makeCrew(), idleX: 2.2, workX: 1.5, idleZ: 1.65, workZ: 1.65 },
      { mesh: makeCrew(), idleX: -2.4, workX: -1.5, idleZ: 1.65, workZ: 1.65 },
      { mesh: makeCrew(), idleX: 2.2, workX: 1.52, idleZ: -1.55, workZ: -1.55 },
      { mesh: makeCrew(), idleX: -2.4, workX: -1.52, idleZ: -1.55, workZ: -1.55 },
      { mesh: makeCrew(), idleX: -1.65, workX: 0, idleZ: 3.7, workZ: 3.4 },
    ];
    for (const cr of crews) {
      cr.mesh.position.set(cr.idleX, 0, cr.idleZ);
      boxGroup.add(cr.mesh);
    }

    teamControllers.push({ lightMat, crews });
    pitGroup.add(boxGroup);
  }

  group.add(pitGroup);

  return {
    setStates: (states: readonly TeamPitCrewState[]) => {
      for (let i = 0; i < teamControllers.length; i++) {
        const ctrl = teamControllers[i];
        const st = states[i];
        const sc =
          st?.scrambling01 !== undefined ? Math.max(0, Math.min(1, st.scrambling01)) : 1;
        const t = st ? Math.max(0, Math.min(1, st.approach01)) : 0;
        for (const cr of ctrl.crews) {
          if (sc < 1) {
            const garageX = -4.8;
            const garageZ = cr.idleZ * 0.6;
            cr.mesh.position.x = garageX + (cr.idleX - garageX) * sc;
            cr.mesh.position.z = garageZ + (cr.idleZ - garageZ) * sc;
            cr.mesh.position.y =
              sc > 0.02 && sc < 0.98 ? Math.abs(Math.sin(sc * Math.PI * 7)) * 0.18 : 0;
          } else {
            cr.mesh.position.x = cr.idleX + (cr.workX - cr.idleX) * t;
            cr.mesh.position.z = cr.idleZ + (cr.workZ - cr.idleZ) * t;
            cr.mesh.position.y = 0;
          }
        }
        ctrl.lightMat.color.setHex(st?.greenLight ? 0x22c55e : 0xef4444);
      }
    },
  };
}
