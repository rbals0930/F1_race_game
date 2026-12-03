import * as THREE from 'three';
import type { RacingLineProfile } from '../track/RacingLineOptimizer';
import { TrackSpline } from '../track/TrackSpline';
import type { TrackSample } from '../track/types';

export interface TrackVisuals {
  group: THREE.Group;
  brakingLineMesh: THREE.Mesh;
  setRacingLineProfile: (profile: RacingLineProfile) => void;
  updateBrakingLineColors: (
    carSpeedMps: number,
    tireLife?: number,
    wingDamage?: number
  ) => void;
  setBrakingLineVisible: (visible: boolean) => void;
  setGantryLights: (litCount: number) => void;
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

export function buildTrackVisuals(track: TrackSpline): TrackVisuals {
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

  // 3. Main Asphalt Strip
  const asphaltGeo = buildStripGeometry(
    samples,
    (s) => -s.widthLeft,
    (s) => s.widthRight,
    0.04
  );
  const asphaltMat = new THREE.MeshLambertMaterial({
    color: 0x262930,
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

  // 7. Start/Finish Line + Gantry + Grandstands
  const gantryBulbs = addStartFinishStructures(group, samples[0]);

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
    wingDamage = 0
  ): void => {
    const colorAttr = brakingGeo.getAttribute('color') as THREE.BufferAttribute;
    const arr = colorAttr.array as Float32Array;
    // 퀵 레이스 중 타이어 마모와 프론트윙 손상에 따른 제동·선회 한계 저하를 라인 색상에 실시간 반영
    const gripScale = Math.max(
      0.72,
      (0.8 + 0.2 * Math.max(0, Math.min(1, tireLife))) *
        (1 - Math.max(0, Math.min(1, wingDamage)) * 0.24)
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
