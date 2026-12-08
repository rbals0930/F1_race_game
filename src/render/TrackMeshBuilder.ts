import * as THREE from 'three';
import {
  computeTireLifeGrip,
  PIT_WALL_END_S,
  PIT_WALL_EXTRA,
  PIT_WALL_HALF_THICK,
  PIT_WALL_START_S,
} from '../physics/CarPhysics';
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

/**
 * 코너 성향('low' = 완만·공략 이득 / 'high' = 급격·소시지 손해)에 따라
 * 5단 횡단면(u = 0, 0.22, 0.5, 0.78, 1)을 갖는 3D 볼록 연석 메시를 생성한다.
 * TrackSpline.sampleKerbAt()와 동일한 높이 프로파일을 사용해 물리·시각 정합성을 맞춘다.
 */
function buildRaisedKerbMesh(
  samples: TrackSample[],
  side: 'left' | 'right',
  isLasVegasTheme: boolean
): THREE.Mesh {
  const n = samples.length;
  const positions: number[] = [];
  const colors: number[] = [];
  const indices: number[] = [];
  const sign = side === 'left' ? -1 : 1;
  const kerbWidth = 1.45;
  const baseElevation = 0.052;
  const uCross = [0, 0.22, 0.5, 0.78, 1.0];

  const colLowRed = new THREE.Color(isLasVegasTheme ? 0xef4444 : 0xdc2626);
  const colLowWhite = new THREE.Color(0xf8fafc);
  const colHighAmber = new THREE.Color(0xfacc15);
  const colHighOrange = new THREE.Color(0xea580c);
  const colHighDark = new THREE.Color(0x1e293b);
  const colHighSkirtDark = new THREE.Color(0x334155);

  const hasKerb = (s: TrackSample): boolean => (side === 'left' ? s.kerbLeft : s.kerbRight);
  const getProfile = (s: TrackSample) =>
    side === 'left' ? s.kerbProfileLeft : s.kerbProfileRight;
  const getMaxHeight = (s: TrackSample): number =>
    side === 'left' ? s.kerbHeightLeft : s.kerbHeightRight;
  const getTrackHalfW = (s: TrackSample): number =>
    side === 'left' ? s.widthLeft : s.widthRight;

  const evalOffsetY = (s: TrackSample, u: number): number => {
    const prof = getProfile(s);
    if (!hasKerb(s) || prof === 'none') return baseElevation;
    const hMax = getMaxHeight(s);
    const arch = Math.sin(Math.PI * u) * hMax;
    let ridge = 0;
    if (prof === 'high' && u > 0.22 && u < 0.78) {
      ridge = Math.sin(Math.PI * ((u - 0.22) / 0.56)) * 0.08;
    }
    return baseElevation + arch + ridge;
  };

  for (let i = 0; i < n; i++) {
    const s0 = samples[i];
    const s1 = samples[(i + 1) % n];
    if (!hasKerb(s0) && !hasKerb(s1)) continue;

    const activeSample = hasKerb(s0) ? s0 : s1;
    const prof = getProfile(activeSample);
    const isHigh = prof === 'high';
    const isAlt = Math.floor(i / 2) % 2 === 0;

    const w0 = getTrackHalfW(s0);
    const w1 = getTrackHalfW(s1);
    const baseV = positions.length / 3;

    for (let k = 0; k < uCross.length; k++) {
      const u = uCross[k];
      const lat0 = (w0 + u * kerbWidth) * sign;
      const lat1 = (w1 + u * kerbWidth) * sign;
      const bandColor = isHigh
        ? k === 2
          ? isAlt
            ? colHighAmber
            : colHighDark
          : isAlt
            ? colHighOrange
            : colHighSkirtDark
        : isAlt
          ? colLowRed
          : colLowWhite;

      positions.push(
        s0.position.x + s0.right.x * lat0,
        s0.position.y + evalOffsetY(s0, u),
        s0.position.z + s0.right.z * lat0
      );
      colors.push(bandColor.r, bandColor.g, bandColor.b);

      positions.push(
        s1.position.x + s1.right.x * lat1,
        s1.position.y + evalOffsetY(s1, u),
        s1.position.z + s1.right.z * lat1
      );
      colors.push(bandColor.r, bandColor.g, bandColor.b);
    }

    for (let k = 0; k < uCross.length - 1; k++) {
      const a0 = baseV + k * 2;
      const a1 = a0 + 1;
      const b0 = a0 + 2;
      const b1 = a0 + 3;
      if (sign > 0) {
        indices.push(a0, a1, b0, b0, a1, b1);
      } else {
        indices.push(a0, b0, a1, b0, b1, a1);
      }
    }
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  geo.setIndex(indices);
  geo.computeVertexNormals();

  const mat = new THREE.MeshLambertMaterial({
    vertexColors: true,
    emissive: isLasVegasTheme ? 0x262d3d : 0x000000,
    side: THREE.DoubleSide,
  });
  return new THREE.Mesh(geo, mat);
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
  const isLasVegasTheme = track.definition.environmentTheme === 'lasvegas';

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
  const groundMat = new THREE.MeshLambertMaterial({
    color: isLasVegasTheme ? 0x111522 : isSpaTheme ? 0x1f3f24 : 0x2a4f29,
  });
  const ground = new THREE.Mesh(groundGeo, groundMat);
  ground.rotation.x = -Math.PI / 2;
  ground.position.set(centerX, minY - 0.65, centerZ);
  group.add(ground);

  // Helper to cap inward shoulder/embankment width on tight curves so meshes never fold over
  const safeOuterDist = (s: TrackSample, sideSign: number, desired: number): number =>
    computeSafeCurveOuterDist(s, sideSign, desired);

  // 2. Runoff grass / gravel shoulders flanking the track (라스베이거스는 야간 도심 콘크리트/아스팔트 런오프)
  const runoffColor = (s: TrackSample, side: 'left' | 'right'): THREE.Color => {
    const type = side === 'left' ? s.runoffLeft : s.runoffRight;
    if (isLasVegasTheme) {
      return type === 'gravel' ? new THREE.Color(0x283044) : new THREE.Color(0x1b2131);
    }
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

  // 2.5 고저차 구간이 공중에 떠 보이지 않고 인접 타 트랙을 침범하지 않도록 클램핑된 경사 노반을 지면까지 연결
  const embankmentWidths = computeSafeEmbankmentWidths(track, minY);
  const embankmentColor = isLasVegasTheme ? 0x151b2b : isSpaTheme ? 0x224727 : 0x2d5a2b;
  const buildEmbankment = (sideSign: -1 | 1) => {
    const n = samples.length;
    const widths = sideSign < 0 ? embankmentWidths.left : embankmentWidths.right;
    const pos: number[] = [];
    const idx: number[] = [];
    for (let i = 0; i <= n; i++) {
      const si = i % n;
      const s = samples[si];
      const innerDist = widths[si].inner * sideSign;
      const outerDist = widths[si].outer * sideSign;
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

  // 3. Main Asphalt Strip (젖은 노면 및 야간 도심 투광 반사광 표현을 위해 MeshPhongMaterial 사용)
  const asphaltGeo = buildStripGeometry(
    samples,
    (s) => -s.widthLeft,
    (s) => s.widthRight,
    0.04
  );
  const dryAsphaltColor = new THREE.Color(isLasVegasTheme ? 0x353d4d : 0x262930);
  const wetAsphaltColor = new THREE.Color(isLasVegasTheme ? 0x192130 : 0x11161f);
  const dryAsphaltSpec = new THREE.Color(isLasVegasTheme ? 0x627594 : 0x101318);
  const wetAsphaltSpec = new THREE.Color(0x7b93ad);
  const baseShininess = isLasVegasTheme ? 24 : 6;
  const asphaltMat = new THREE.MeshPhongMaterial({
    color: dryAsphaltColor.clone(),
    specular: dryAsphaltSpec.clone(),
    emissive: new THREE.Color(isLasVegasTheme ? 0x111827 : 0x000000),
    shininess: baseShininess,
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

  // 5. 3D 볼록 연석 (낮은 공략형 red/white vs 높은 소시지형 yellow-orange/dark)
  const leftKerb = buildRaisedKerbMesh(samples, 'left', isLasVegasTheme);
  const rightKerb = buildRaisedKerbMesh(samples, 'right', isLasVegasTheme);
  group.add(leftKerb, rightKerb);

  // 6. 외곽 가드레일 (일반 서킷 ±30.5m, 라스베이거스 시가지 트랙은 트랙 바로 옆 콘크리트 월 + 철망 캐치펜스)
  const barrierMat = new THREE.MeshLambertMaterial({
    vertexColors: true,
    emissive: isLasVegasTheme ? 0x111827 : 0x000000,
    side: THREE.DoubleSide,
  });
  const barrierSteel = new THREE.Color(0x94a3b8);
  const barrierRed = new THREE.Color(0xdc2626);
  const barrierWhite = new THREE.Color(0xf1f5f9);
  const pitSign = track.getPitSideSign();
  const pitEntryOpenStartS = track.getPitEntryStartS(-255) - 20;
  const pitExitEndS = track.getPitExitEndS(100);
  const totalLen = track.totalLength;

  if (isLasVegasTheme) {
    // 라스베이거스 시가지 전용: 트랙 바로 옆(width + 3.0m) 콘크리트 배리어 + 상단 철망 캐치펜스
    let fenceMeshMat: THREE.MeshBasicMaterial | null = null;
    if (typeof document !== 'undefined') {
      const fc = document.createElement('canvas');
      fc.width = 64;
      fc.height = 64;
      const fctx = fc.getContext('2d');
      if (fctx) {
        fctx.clearRect(0, 0, 64, 64);
        fctx.strokeStyle = 'rgba(203, 213, 225, 0.55)';
        fctx.lineWidth = 2;
        for (let d = -64; d <= 128; d += 16) {
          fctx.beginPath();
          fctx.moveTo(d, 0);
          fctx.lineTo(d + 64, 64);
          fctx.stroke();
          fctx.beginPath();
          fctx.moveTo(d + 64, 0);
          fctx.lineTo(d, 64);
          fctx.stroke();
        }
        // 상단 및 하단 긴장 케이블
        fctx.fillStyle = 'rgba(226, 232, 240, 0.85)';
        fctx.fillRect(0, 0, 64, 4);
        fctx.fillRect(0, 60, 64, 3);
      }
      const fenceTex = new THREE.CanvasTexture(fc);
      fenceTex.wrapS = THREE.RepeatWrapping;
      fenceTex.wrapT = THREE.ClampToEdgeWrapping;
      fenceMeshMat = new THREE.MeshBasicMaterial({
        map: fenceTex,
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
      });
    } else {
      fenceMeshMat = new THREE.MeshBasicMaterial({
        color: 0x94a3b8,
        transparent: true,
        opacity: 0.45,
        side: THREE.DoubleSide,
      });
    }

    const postGeo = new THREE.BoxGeometry(0.14, 2.55, 0.14);
    const postMat = new THREE.MeshLambertMaterial({ color: 0x64748b, emissive: 0x1e293b });
    const dummy = new THREE.Object3D();

    const buildStreetBarrierAndFence = (offsetSign: -1 | 1) => {
      const nSmp = samples.length;
      const wPos: number[] = [];
      const wCol: number[] = [];
      const wIdx: number[] = [];
      const fPos: number[] = [];
      const fUv: number[] = [];
      const fIdx: number[] = [];
      const postMatsList: THREE.Matrix4[] = [];

      const isWallVertexActive = (s: TrackSample): boolean => {
        const sSigned = s.s > totalLen * 0.5 ? s.s - totalLen : s.s;
        // 피트 쪽(left) 피트 진입·개러지·출구 구간은 펜스를 열어두고 피트월이 분리한다
        if (offsetSign === pitSign && sSigned >= pitEntryOpenStartS && sSigned <= pitExitEndS + 25) {
          return false;
        }
        return true;
      };

      const active = samples.map(isWallVertexActive);
      const wallH = 1.15;
      const fenceTopH = 3.45;
      let uAccum = 0;

      for (let i = 0; i < nSmp; i++) {
        if (!active[i] || !active[(i + 1) % nSmp]) continue;
        const s0 = samples[i];
        const s1 = samples[(i + 1) % nSmp];
        const d0 = ((offsetSign < 0 ? s0.widthLeft : s0.widthRight) + 3.0) * offsetSign;
        const d1 = ((offsetSign < 0 ? s1.widthLeft : s1.widthRight) + 3.0) * offsetSign;

        const wx0 = s0.position.x + s0.right.x * d0;
        const wz0 = s0.position.z + s0.right.z * d0;
        const wx1 = s1.position.x + s1.right.x * d1;
        const wz1 = s1.position.z + s1.right.z * d1;

        const b = wPos.length / 3;
        wPos.push(
          wx0, s0.position.y, wz0,
          wx0, s0.position.y + wallH, wz0,
          wx1, s1.position.y, wz1,
          wx1, s1.position.y + wallH, wz1
        );
        const isCornerBarrier = Math.abs(s0.curvature) > 0.0042;
        const c = isCornerBarrier
          ? Math.floor(i / 2) % 2 === 0
            ? barrierRed
            : barrierWhite
          : barrierSteel;
        wCol.push(c.r, c.g, c.b, c.r, c.g, c.b, c.r, c.g, c.b, c.r, c.g, c.b);
        wIdx.push(b, b + 2, b + 1, b + 1, b + 2, b + 3);

        // 캐치펜스 철망 스트립 (y + 1.15m ~ y + 3.45m)
        const segLen = Math.hypot(wx1 - wx0, wz1 - wz0);
        const u0 = uAccum;
        const u1 = uAccum + segLen * 0.45;
        uAccum = u1;
        const fb = fPos.length / 3;
        fPos.push(
          wx0, s0.position.y + wallH, wz0,
          wx0, s0.position.y + fenceTopH, wz0,
          wx1, s1.position.y + wallH, wz1,
          wx1, s1.position.y + fenceTopH, wz1
        );
        fUv.push(u0, 0, u0, 1, u1, 0, u1, 1);
        fIdx.push(fb, fb + 2, fb + 1, fb + 1, fb + 2, fb + 3);

        if (i % 3 === 0) {
          dummy.position.set(wx0, s0.position.y + (wallH + fenceTopH) * 0.5 - 0.1, wz0);
          dummy.rotation.set(0, Math.atan2(s0.tangent.x, s0.tangent.z), 0);
          dummy.scale.set(1, 1, 1);
          dummy.updateMatrix();
          postMatsList.push(dummy.matrix.clone());
        }
      }

      const wGeo = new THREE.BufferGeometry();
      wGeo.setAttribute('position', new THREE.Float32BufferAttribute(wPos, 3));
      wGeo.setAttribute('color', new THREE.Float32BufferAttribute(wCol, 3));
      wGeo.setIndex(wIdx);
      wGeo.computeVertexNormals();
      group.add(new THREE.Mesh(wGeo, barrierMat));

      if (fIdx.length > 0 && fenceMeshMat) {
        const fGeo = new THREE.BufferGeometry();
        fGeo.setAttribute('position', new THREE.Float32BufferAttribute(fPos, 3));
        fGeo.setAttribute('uv', new THREE.Float32BufferAttribute(fUv, 2));
        fGeo.setIndex(fIdx);
        group.add(new THREE.Mesh(fGeo, fenceMeshMat));
      }

      if (postMatsList.length > 0) {
        const posts = new THREE.InstancedMesh(postGeo, postMat, postMatsList.length);
        for (let k = 0; k < postMatsList.length; k++) {
          posts.setMatrixAt(k, postMatsList[k]);
        }
        posts.instanceMatrix.needsUpdate = true;
        group.add(posts);
      }
    };

    buildStreetBarrierAndFence(-1);
    buildStreetBarrierAndFence(1);
  } else {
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
  }

  // 7. Start/Finish Line + Gantry + Grandstands + 22-Car Starting Grid + 3D Pit Lane & 11 Team Garages
  const gantryBulbs = addStartFinishStructures(group, samples[0], pitSign, isLasVegasTheme);
  addStartingGridMarkings(group, track);
  const pitCrewCtrl = addPitLaneAndGarages(group, track, teams, minY);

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
      asphaltMat.shininess = baseShininess + w * (78 - baseShininess);
    },
    dispose: () => {
      disposeGroupResources(group);
    },
  };
}

function addStartFinishStructures(
  group: THREE.Group,
  start: TrackSample,
  pitSign: -1 | 1,
  isVegas = false
): THREE.Mesh[] {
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

  // Pit wall & Main Grandstand (라스베이거스는 좌측 피트 반대편인 우측 펜스 바로 뒤에 하이네켄 실버 메인 그랜드스탠드 배치)
  const standMat = new THREE.MeshLambertMaterial({
    color: isVegas ? 0x334155 : 0x475569,
    emissive: isVegas ? 0x0b101d : 0x000000,
  });
  const roofMat = new THREE.MeshLambertMaterial({
    color: isVegas ? 0x0284c7 : 0xe11d48,
    emissive: isVegas ? 0x0369a1 : 0x000000,
  });
  const standX = isVegas && pitSign < 0 ? -(start.widthRight + 14) : -38;
  const roofX = isVegas && pitSign < 0 ? standX + 1 : -37;
  for (let i = -1; i <= 1; i++) {
    const stand = new THREE.Mesh(new THREE.BoxGeometry(8, 7.5, 36), standMat);
    stand.position.set(standX, 3.75, i * 44);
    const roof = new THREE.Mesh(new THREE.BoxGeometry(10, 0.6, 37), roofMat);
    roof.position.set(roofX, 7.8, i * 44);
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
  widthLeft: number;
  widthRight: number;
  pitEdgeW: number;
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
  const widthLeft = a.widthLeft + (b.widthLeft - a.widthLeft) * alpha;
  const widthRight = a.widthRight + (b.widthRight - a.widthRight) * alpha;
  const pitSign = track.getPitSideSign();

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
    widthLeft,
    widthRight,
    pitEdgeW: pitSign > 0 ? widthRight : widthLeft,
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

/** 급커브 안쪽에서 메쉬가 뒤집히지 않도록 곡률 기반 안전 외곽 거리를 계산한다. */
function computeSafeCurveOuterDist(s: TrackSample, sideSign: number, desired: number): number {
  const isInside = (sideSign < 0 && s.curvature > 0) || (sideSign > 0 && s.curvature < 0);
  if (!isInside) return desired;
  const minRadiusCap = 0.72 / Math.max(Math.abs(s.curvature), 1e-4);
  return Math.min(desired, Math.max(12, minRadiusCap));
}

export interface EmbankmentSpan {
  inner: number;
  outer: number;
}

/**
 * 각 트랙 샘플의 좌/우 경사 노반 내·외곽 폭을 계산하되,
 * 인접하지 않은 다른 트랙 도로·런오프 영역을 절대 침범하지 않도록 자동 클램핑한다.
 */
export function computeSafeEmbankmentWidths(
  track: TrackSpline,
  minYInput?: number
): { left: EmbankmentSpan[]; right: EmbankmentSpan[] } {
  const samples = track.samples;
  const n = samples.length;
  let minY = minYInput ?? Infinity;
  if (minYInput === undefined) {
    for (const s of samples) {
      if (s.position.y < minY) minY = s.position.y;
    }
  }
  const ds = track.totalLength / Math.max(1, n);
  const skipSamples = Math.max(12, Math.round(145 / Math.max(0.5, ds)));

  const buildSide = (sideSign: -1 | 1): EmbankmentSpan[] => {
    const innerArr = new Array<number>(n);
    const rawOuter = new Array<number>(n);

    for (let i = 0; i < n; i++) {
      const s = samples[i];
      const elev = Math.max(0, s.position.y - minY);
      const inD = computeSafeCurveOuterDist(s, sideSign, 30.8);
      let outD = Math.max(
        inD + 3.0,
        computeSafeCurveOuterDist(s, sideSign, 52.0 + elev * 1.45)
      );

      for (let j = 0; j < n; j += 2) {
        const diff = Math.abs(i - j);
        const wrap = Math.min(diff, n - diff);
        if (wrap < skipSamples) continue;

        const other = samples[j];
        const dx = other.position.x - s.position.x;
        const dz = other.position.z - s.position.z;
        const latProj = (dx * s.right.x + dz * s.right.z) * sideSign;
        if (latProj <= 0) continue;

        const fwdProj = Math.abs(dx * s.tangent.x + dz * s.tangent.z);
        const protectDist = Math.max(other.widthLeft, other.widthRight) + 27.5;
        if (fwdProj < 62 && latProj < outD + protectDist) {
          const allowed = Math.max(inD + 2.5, latProj - protectDist);
          if (allowed < outD) outD = allowed;
        }

        // 노반 경사 중간 및 끝단이 타 트랙 위쪽/내부로 들어가는지도 직접 검사해 축소
        for (const u of [0.35, 0.7, 1.0]) {
          const dNow = inD + (outD - inD) * u;
          const ex = s.position.x + s.right.x * sideSign * dNow;
          const ez = s.position.z + s.right.z * sideSign * dNow;
          const dist = Math.hypot(ex - other.position.x, ez - other.position.z);
          const safeMargin = protectDist;
          if (dist < safeMargin) {
            const shrunk = Math.max(inD + 2.5, dNow - (safeMargin - dist) * 1.08);
            if (shrunk < outD) outD = shrunk;
          }
        }
      }

      innerArr[i] = inD;
      rawOuter[i] = outD;
    }

    // 이웃 샘플 간 갑작스러운 단차를 없애기 위한 상한 보존 스무딩(2패스)
    let smoothed = rawOuter.slice();
    for (let pass = 0; pass < 2; pass++) {
      const next = new Array<number>(n);
      for (let i = 0; i < n; i++) {
        const a = smoothed[(i - 1 + n) % n];
        const b = smoothed[i];
        const c = smoothed[(i + 1) % n];
        next[i] = Math.min(rawOuter[i], Math.max(innerArr[i] + 2.5, a * 0.25 + b * 0.5 + c * 0.25));
      }
      smoothed = next;
    }

    return innerArr.map((inD, i) => ({ inner: inD, outer: smoothed[i] }));
  };

  return { left: buildSide(-1), right: buildSide(1) };
}

/**
 * 실제 3D 지면·런오프 숄더·경사 노반 높이와 일치하는 (wx, wz) 바닥 높이 샘플러를 생성한다.
 * 배경 나무·건물·기초 플랫폼의 부양 방지를 위한 단일 기준으로 사용한다.
 */
export function createTrackGroundHeightSampler(
  track: TrackSpline
): (wx: number, wz: number) => number {
  const samples = track.samples;
  const n = samples.length;
  let minY = Infinity;
  for (const s of samples) {
    if (s.position.y < minY) minY = s.position.y;
  }
  const widths = computeSafeEmbankmentWidths(track, minY);
  const ds = track.totalLength / Math.max(1, n);
  const maxAlong = ds * 3.5 + 8;
  const basePlaneY = minY - 0.65;

  return (wx: number, wz: number): number => {
    let bestY = basePlaneY;
    for (let i = 0; i < n; i += 2) {
      const s = samples[i];
      const dx = wx - s.position.x;
      const dz = wz - s.position.z;
      const along = Math.abs(dx * s.tangent.x + dz * s.tangent.z);
      if (along > maxAlong) continue;

      const lat = dx * s.right.x + dz * s.right.z;
      const sideSign = lat >= 0 ? 1 : -1;
      const absLat = Math.abs(lat);
      const span = sideSign < 0 ? widths.left[i] : widths.right[i];
      if (absLat >= span.outer) continue;

      let candY: number;
      if (absLat <= span.inner) {
        candY = s.position.y;
      } else {
        const u = (absLat - span.inner) / Math.max(0.5, span.outer - span.inner);
        candY = s.position.y * (1 - u) + (minY - 1.2) * u;
      }
      if (candY > bestY) bestY = candY;
    }
    return bestY;
  };
}

/** 홈 스트레이트 본선(우측 또는 좌측)과 자연스럽게 연결되는 확장형 3D 피트레인, 피트월, 11개 팀 개러지·피트박스·크루를 배치한다. */
function addPitLaneAndGarages(
  group: THREE.Group,
  track: TrackSpline,
  teams: TeamDef[],
  minY: number
): { setStates: (states: readonly TeamPitCrewState[]) => void } {
  const pitGroup = new THREE.Group();
  const total = track.totalLength;
  const pitSign = track.getPitSideSign();

  // 피트레인 레이아웃 상수 (CarPhysics·RaceSessionManager·TrackSpline과 동일 기준)
  const ENTRY_START_S = track.getPitEntryStartS(-255);
  const WALL_START_S = PIT_WALL_START_S;
  const LIMIT_RELEASE_S = PIT_WALL_END_S; // 25m 속도제한 해제선
  const WALL_END_S = track.getPitWallEndS();
  const EXIT_END_S = track.getPitExitEndS(100);
  const WALL_EXTRA = PIT_WALL_EXTRA;
  const LANE_DIVIDER_EXTRA = 8.6;
  const BOX_CENTER_EXTRA = 11.6;
  const OUTER_EXTRA = 15.8;
  const EXIT_LANE_OUTER_EXTRA = 9.0;

  // 1. 본선 아스팔트와 틈 없이 이어지는 Y자 진입/탈출 램프 + 확장형 피트레인 포장
  const segCount = WALL_END_S > LIMIT_RELEASE_S ? 128 : 96;
  const pitPos: number[] = [];
  const pitIdx: number[] = [];
  const blendPos: number[] = [];
  const blendIdx: number[] = [];

  for (let i = 0; i <= segCount; i++) {
    const u = i / segCount;
    const sNow = ENTRY_START_S + (EXIT_END_S - ENTRY_START_S) * u;
    const p = sampleTrackPoseAtS(track, total + sNow);

    let outerMag = OUTER_EXTRA;
    if (sNow < WALL_START_S) {
      const rampBlend = smoothstep01((sNow - ENTRY_START_S) / (WALL_START_S - ENTRY_START_S));
      outerMag = 0.35 + (OUTER_EXTRA - 0.35) * rampBlend;
    } else if (sNow > WALL_END_S) {
      const exitBase = WALL_END_S > LIMIT_RELEASE_S ? EXIT_LANE_OUTER_EXTRA : OUTER_EXTRA;
      const rampBlend =
        1.0 - smoothstep01((sNow - WALL_END_S) / Math.max(1, EXIT_END_S - WALL_END_S));
      outerMag = 0.35 + (exitBase - 0.35) * rampBlend;
    } else if (WALL_END_S > LIMIT_RELEASE_S && sNow > LIMIT_RELEASE_S) {
      const taperU = smoothstep01((sNow - LIMIT_RELEASE_S) / (WALL_END_S - LIMIT_RELEASE_S));
      outerMag = OUTER_EXTRA + (EXIT_LANE_OUTER_EXTRA - OUTER_EXTRA) * taperU;
    }

    // 본선–피트월 사이 에이프런까지 한 장의 연속 아스팔트로 깔아 잔디 틈을 완전히 제거
    const innerOff = pitSign * (p.pitEdgeW - 0.15);
    const outerOff = pitSign * (p.pitEdgeW + outerMag);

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
    const blIn = pitSign * (p.pitEdgeW + Math.max(0.1, outerMag - 0.28));
    const blOut = pitSign * (p.pitEdgeW + Math.max(0.3, outerMag - 0.05));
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

  // 긴 피트 진입 램프(라스베이거스 등)에서는 본선 경계와 피트 진입로를 명확히 구분하는 흰색 분리선 표시
  if (ENTRY_START_S < -280) {
    const sepSegs = 40;
    const sepPos: number[] = [];
    const sepIdx: number[] = [];
    const sepStart = ENTRY_START_S + 25;
    for (let i = 0; i <= sepSegs; i++) {
      const u = i / sepSegs;
      const sNow = sepStart + (WALL_START_S - sepStart) * u;
      const p = sampleTrackPoseAtS(track, total + sNow);
      const lOff = pitSign * (p.pitEdgeW + 1.55);
      const rOff = pitSign * (p.pitEdgeW + 1.85);
      sepPos.push(
        p.x + p.rx * lOff,
        p.y + 0.064,
        p.z + p.rz * lOff,
        p.x + p.rx * rOff,
        p.y + 0.064,
        p.z + p.rz * rOff
      );
      if (i < sepSegs) {
        const b = i * 2;
        sepIdx.push(b, b + 2, b + 1, b + 1, b + 2, b + 3);
      }
    }
    const sepGeo = new THREE.BufferGeometry();
    sepGeo.setAttribute('position', new THREE.Float32BufferAttribute(sepPos, 3));
    sepGeo.setIndex(sepIdx);
    pitGroup.add(
      new THREE.Mesh(
        sepGeo,
        new THREE.MeshBasicMaterial({ color: 0x38bdf8, side: THREE.DoubleSide })
      )
    );
  }

  // 2. 패스트 레인(주행) / 워킹 레인(피트박스) 구분 흰색 라인 (s = -185 ~ +25)
  const divSegs = 44;
  const divPos: number[] = [];
  const divIdx: number[] = [];
  for (let i = 0; i <= divSegs; i++) {
    const sNow = WALL_START_S + ((LIMIT_RELEASE_S - WALL_START_S) * i) / divSegs;
    const p = sampleTrackPoseAtS(track, total + sNow);
    const lOff = pitSign * (p.pitEdgeW + LANE_DIVIDER_EXTRA - 0.1);
    const rOff = pitSign * (p.pitEdgeW + LANE_DIVIDER_EXTRA + 0.1);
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
  for (const sLine of [WALL_START_S, LIMIT_RELEASE_S]) {
    const p = sampleTrackPoseAtS(track, total + sLine);
    const lineWidth = OUTER_EXTRA - WALL_EXTRA;
    const centerOff = pitSign * (p.pitEdgeW + (WALL_EXTRA + OUTER_EXTRA) * 0.5);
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
    const arrowMarks = ENTRY_START_S < -280 ? [-335, -300, -265, -230, -202] : [-242, -222, -202];
    for (const sMark of arrowMarks) {
      const p = sampleTrackPoseAtS(track, total + sMark);
      const u = Math.max(0, Math.min(1, (sMark - ENTRY_START_S) / (WALL_START_S - ENTRY_START_S)));
      const rampBlend = smoothstep01(u);
      const latOff = pitSign * (p.pitEdgeW + 1.1 + 4.4 * rampBlend);
      const m = new THREE.Mesh(arrowGeo, arrowMat);
      m.rotation.order = 'YXZ';
      m.position.set(p.x + p.rx * latOff, p.y + 0.068, p.z + p.rz * latOff);
      m.rotation.y = p.yaw;
      m.rotation.x = -Math.PI / 2 - p.pitch;
      m.rotation.z = pitSign > 0 ? Math.PI : 0;
      pitGroup.add(m);
    }
  }

  // 4. 본선과 피트레인을 구분하는 입체 콘크리트 피트월 (s = -185m ~ WALL_END_S, 물리 두께 ±0.22m 일치)
  const wallSegs = Math.max(44, Math.round((WALL_END_S - WALL_START_S) / 4.5));
  const wallPos: number[] = [];
  const wallIdx: number[] = [];
  const halfT = PIT_WALL_HALF_THICK;
  const wallH = 1.15;
  for (let i = 0; i <= wallSegs; i++) {
    const sNow = WALL_START_S + ((WALL_END_S - WALL_START_S) * i) / wallSegs;
    const p = sampleTrackPoseAtS(track, total + sNow);
    const inOff = pitSign * (p.pitEdgeW + WALL_EXTRA - halfT);
    const outOff = pitSign * (p.pitEdgeW + WALL_EXTRA + halfT);
    const ix = p.x + p.rx * inOff;
    const iz = p.z + p.rz * inOff;
    const ox = p.x + p.rx * outOff;
    const oz = p.z + p.rz * outOff;
    const y0 = p.y + 0.04;
    const y1 = p.y + wallH;
    // 0: 본선 하단, 1: 본선 상단, 2: 피트 상단, 3: 피트 하단
    wallPos.push(ix, y0, iz, ix, y1, iz, ox, y1, oz, ox, y0, oz);
    if (i < wallSegs) {
      const b = i * 4;
      const nB = (i + 1) * 4;
      // 본선 측 벽면 (0-1)
      wallIdx.push(b + 0, nB + 0, b + 1, b + 1, nB + 0, nB + 1);
      // 상단 캡 (1-2)
      wallIdx.push(b + 1, nB + 1, b + 2, b + 2, nB + 1, nB + 2);
      // 피트 측 벽면 (2-3)
      wallIdx.push(b + 2, nB + 2, b + 3, b + 3, nB + 2, nB + 3);
    }
  }
  // 피트월 양 끝단 마감 캡
  const lastB = wallSegs * 4;
  wallIdx.push(0, 1, 2, 0, 2, 3);
  wallIdx.push(lastB + 0, lastB + 2, lastB + 1, lastB + 0, lastB + 3, lastB + 2);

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

  // 피트월 진입 시작점(s = -185m) 노란색 충격 흡수 배리어(어테뉴에이터)
  const nosePose = sampleTrackPoseAtS(track, total + WALL_START_S);
  const noseOff = pitSign * (nosePose.pitEdgeW + WALL_EXTRA);
  const noseAtten = new THREE.Mesh(
    new THREE.BoxGeometry(0.64, 1.05, 1.45),
    new THREE.MeshLambertMaterial({ color: 0xfacc15 })
  );
  noseAtten.rotation.order = 'YXZ';
  noseAtten.position.set(
    nosePose.x + nosePose.rx * noseOff,
    nosePose.y + 0.54,
    nosePose.z + nosePose.rz * noseOff
  );
  noseAtten.rotation.y = nosePose.yaw;
  noseAtten.rotation.x = -nosePose.pitch;
  pitGroup.add(noseAtten);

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
  const garageFoundationMat = new THREE.MeshLambertMaterial({ color: 0x475569 });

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
    const boxLateral = pitSign * (boxPose.pitEdgeW + BOX_CENTER_EXTRA);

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
    boxLeft.position.set(1.5 * pitSign, 0.01, 0);
    const boxRight = new THREE.Mesh(boxSideGeo, teamOutlineMat);
    boxRight.rotation.x = -Math.PI / 2;
    boxRight.position.set(-1.5 * pitSign, 0.01, 0);
    boxGroup.add(boxFront, boxBack, boxLeft, boxRight);

    // 오버헤드 피트 갠트리(상단 파사드 캔틸레버 지지) & 팀별 출발 신호등
    const rigBracket = new THREE.Mesh(rigBracketGeo, rigMat);
    rigBracket.position.set(-4.08 * pitSign, 3.75, 2.6);
    const rigArm = new THREE.Mesh(rigArmGeo, rigMat);
    rigArm.position.set(-2.05 * pitSign, 3.52, 2.6);
    const lightMat = new THREE.MeshBasicMaterial({ color: 0xef4444 });
    const pitLight = new THREE.Mesh(pitLightGeo, lightMat);
    pitLight.position.set(0, 3.22, 2.6);
    boxGroup.add(rigBracket, rigArm, pitLight);

    // 개방형 팀 개러지 내부 베이 (좌/우 피트 방향 pitSign에 맞춰 대칭 배치)
    const gFloor = new THREE.Mesh(garageFloorGeo, garageFloorMat);
    gFloor.rotation.x = -Math.PI / 2;
    gFloor.position.set(-8.25 * pitSign, 0.015, 0);
    for (const bayZ of [2.2, -2.2]) {
      const bayTop = new THREE.Mesh(garageBayLineWGeo, teamOutlineMat);
      bayTop.rotation.x = -Math.PI / 2;
      bayTop.position.set(-7.8 * pitSign, 0.024, bayZ + 1.25);
      const bayBot = new THREE.Mesh(garageBayLineWGeo, teamOutlineMat);
      bayBot.rotation.x = -Math.PI / 2;
      bayBot.position.set(-7.8 * pitSign, 0.024, bayZ - 1.25);
      const bayRear = new THREE.Mesh(garageBayLineLGeo, teamOutlineMat);
      bayRear.rotation.x = -Math.PI / 2;
      bayRear.position.set(-10.0 * pitSign, 0.024, bayZ);
      boxGroup.add(bayTop, bayBot, bayRear);
    }

    const gBackWall = new THREE.Mesh(garageBackWallGeo, garageWallInnerMat);
    gBackWall.position.set(-12.35 * pitSign, 2.35, 0);
    const gLeftWall = new THREE.Mesh(garageSideWallGeo, garageWallInnerMat);
    gLeftWall.position.set(-8.25 * pitSign, 2.35, 6.85);
    const gRightWall = new THREE.Mesh(garageSideWallGeo, garageWallInnerMat);
    gRightWall.position.set(-8.25 * pitSign, 2.35, -6.85);

    const fasciaMat = new THREE.MeshLambertMaterial({ color: primaryHex });
    const gStripeBack = new THREE.Mesh(garageStripeBackGeo, fasciaMat);
    gStripeBack.position.set(-12.16 * pitSign, 1.45, 0);
    const gStripeLeft = new THREE.Mesh(garageStripeSideGeo, fasciaMat);
    gStripeLeft.position.set(-8.25 * pitSign, 1.45, 6.68);
    const gStripeRight = new THREE.Mesh(garageStripeSideGeo, fasciaMat);
    gStripeRight.position.set(-8.25 * pitSign, 1.45, -6.68);

    const gPillarLeft = new THREE.Mesh(garagePillarGeo, garageBodyMat);
    gPillarLeft.position.set(-4.2 * pitSign, 1.775, 5.92);
    const gPillarRight = new THREE.Mesh(garagePillarGeo, garageBodyMat);
    gPillarRight.position.set(-4.2 * pitSign, 1.775, -5.92);
    const gRoof = new THREE.Mesh(garageRoofGeo, garageRoofMat);
    gRoof.position.set(-8.2 * pitSign, 4.75, 0);
    const gFascia = new THREE.Mesh(fasciaGeo, fasciaMat);
    gFascia.position.set(-4.16 * pitSign, 3.98, 0);

    // 고저차 지형에서 개러지가 공중에 뜨지 않도록 지면(minY - 1.6)까지 콘크리트 기초 옹벽 연장
    const garageFoundationH = Math.max(1.4, boxPose.y - (minY - 1.6));
    const gFoundation = new THREE.Mesh(
      new THREE.BoxGeometry(9.0, garageFoundationH, 14.1),
      garageFoundationMat
    );
    gFoundation.position.set(-8.25 * pitSign, -garageFoundationH * 0.5 - 0.01, 0);

    boxGroup.add(
      gFoundation,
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
      led.position.set(lx * pitSign, 4.52, 0);
      boxGroup.add(led);
    }

    // 내부 소품: 타이어 랙 2대 (우측 벽면), 공구 캐비닛·모니터 스탠드 (좌측 벽면)
    for (const [rIdx, rx] of [-7.0, -9.3].entries()) {
      const rackFrame = new THREE.Mesh(garageRackPostGeo, garageDoorMat);
      rackFrame.position.set(rx * pitSign, 0.75, -5.6);
      boxGroup.add(rackFrame);
      const ringMat = rIdx === 0 ? garageTireRimSoftMat : garageTireRimMedMat;
      for (let w = 0; w < 4; w++) {
        const tz = -6.2 + w * 0.4;
        const tire = new THREE.Mesh(garageTireGeo, garageTireMat);
        tire.rotation.x = Math.PI / 2;
        tire.position.set((rx + 0.1) * pitSign, 0.92, tz);
        const ring = new THREE.Mesh(garageTireWallRingGeo, ringMat);
        ring.position.set((rx + 0.1) * pitSign, 0.92, tz + 0.18);
        boxGroup.add(tire, ring);
      }
    }
    const cabinet = new THREE.Mesh(garageCabinetGeo, fasciaMat);
    cabinet.position.set(-7.6 * pitSign, 0.55, 5.75);
    const monitor = new THREE.Mesh(garageMonitorGeo, garageDoorMat);
    monitor.position.set(-5.6 * pitSign, 1.45, 4.95);
    boxGroup.add(cabinet, monitor);

    // 팀명 간판 (외벽 트랙 방향 면) 및 후면 내벽 대형 팀 브랜딩 보드 (브라우저 환경)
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
      signMesh.position.set(-3.93 * pitSign, 3.98, 0);
      signMesh.rotation.y = (pitSign * Math.PI) / 2;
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
      backBoard.position.set(-12.12 * pitSign, 2.75, 0);
      backBoard.rotation.y = (pitSign * Math.PI) / 2;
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
      { mesh: makeCrew(), idleX: 2.2 * pitSign, workX: 1.5 * pitSign, idleZ: 1.65, workZ: 1.65 },
      { mesh: makeCrew(), idleX: -2.4 * pitSign, workX: -1.5 * pitSign, idleZ: 1.65, workZ: 1.65 },
      { mesh: makeCrew(), idleX: 2.2 * pitSign, workX: 1.52 * pitSign, idleZ: -1.55, workZ: -1.55 },
      { mesh: makeCrew(), idleX: -2.4 * pitSign, workX: -1.52 * pitSign, idleZ: -1.55, workZ: -1.55 },
      { mesh: makeCrew(), idleX: -1.65 * pitSign, workX: 0, idleZ: 3.7, workZ: 3.4 },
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
            const garageX = -4.8 * pitSign;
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
