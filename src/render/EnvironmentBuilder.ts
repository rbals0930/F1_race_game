import * as THREE from 'three';
import { TrackSpline } from '../track/TrackSpline';
import type { TrackSample } from '../track/types';

export interface EnvironmentVisuals {
  group: THREE.Group;
  update: (dt: number) => void;
}

interface CloudEntry {
  mesh: THREE.Group;
  speed: number;
  baseZ: number;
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
    ctx.font = `900 ${Math.round(height * 0.56)}px Inter, system-ui, sans-serif`;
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

export function buildImolaEnvironment(track: TrackSpline): EnvironmentVisuals {
  const group = new THREE.Group();
  const samples = track.samples;

  // 1. Gradient Sky Dome + Sun + Drifting Low-Poly Clouds
  addSkyDomeAndSun(group);
  const clouds = addDriftingClouds(group);

  // 2. Santerno River along North boundary + Rolling Emilia-Romagna Hills & Apennine Peaks
  addSanternoRiver(group);
  addSurroundingHills(group, samples);

  // 3. Pit Building & Race Control Tower (opposite Start/Finish Grandstand)
  addPitBuildingAndTower(group, samples);

  // 4. Sector Grandstands (Tosa, Acque Minerali, Rivazza)
  addSectorGrandstands(group, samples);

  // 5. Overhead Racing Sponsor Bridges
  addSponsorBridges(group, samples);

  // 6. Automatic 150 / 100 / 50 Braking Distance Boards
  addBrakingBoards(group, track);

  // 7. Instanced Cypresses, Mediterranean Pines, Villas & Trackside Light Poles
  addInstancedForestAndVillas(group, samples);
  addTracksideLightPoles(group, samples);

  return {
    group,
    update: (dt: number) => {
      for (const c of clouds) {
        c.mesh.position.x += c.speed * dt;
        if (c.mesh.position.x > 1950) {
          c.mesh.position.x = -1950;
          c.mesh.position.z = c.baseZ;
        }
      }
    },
  };
}

function addSkyDomeAndSun(group: THREE.Group): void {
  const skyGeo = new THREE.SphereGeometry(2350, 24, 16);
  const posAttr = skyGeo.getAttribute('position') as THREE.BufferAttribute;
  const colors = new Float32Array(posAttr.count * 3);

  const zenithColor = new THREE.Color(0x2563a8);
  const midColor = new THREE.Color(0x76b4e6);
  const horizonColor = new THREE.Color(0xd5ebfa);
  const groundColor = new THREE.Color(0x9bc4df);
  const tmp = new THREE.Color();

  for (let i = 0; i < posAttr.count; i++) {
    const yNorm = posAttr.getY(i) / 2350;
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
  group.add(new THREE.Mesh(skyGeo, skyMat));

  // Afternoon sun sphere matching directional light direction (320, 460, -240)
  const sunDir = new THREE.Vector3(320, 460, -240).normalize();
  const sunMesh = new THREE.Mesh(
    new THREE.IcosahedronGeometry(68, 1),
    new THREE.MeshBasicMaterial({ color: 0xfff3b0, fog: false })
  );
  sunMesh.position.copy(sunDir.multiplyScalar(1950));
  group.add(sunMesh);
}

function addDriftingClouds(group: THREE.Group): CloudEntry[] {
  const clouds: CloudEntry[] = [];
  const cloudMat = new THREE.MeshLambertMaterial({
    color: 0xf8fafc,
    emissive: 0xdbeafe,
    emissiveIntensity: 0.35,
    flatShading: true,
    fog: false,
  });

  const puffGeo = new THREE.DodecahedronGeometry(1, 0);

  for (let i = 0; i < 26; i++) {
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

    const x = -1800 + ((i * 317) % 3600);
    const y = 230 + ((i * 43) % 110);
    const z = -1400 + ((i * 541) % 2800);
    cGroup.position.set(x, y, z);
    group.add(cGroup);
    clouds.push({ mesh: cGroup, speed: 4.5 + (i % 5) * 1.3, baseZ: z });
  }

  return clouds;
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

function addSurroundingHills(group: THREE.Group, samples: TrackSample[]): void {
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
      x *= 1.12;
      z *= 1.12;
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
    const radiusX = 1320 + ((i * 73) % 260);
    const radiusZ = 920 + ((i * 59) % 260);
    const x = Math.cos(angle) * radiusX;
    const z = Math.sin(angle) * radiusZ;
    const h = 55 + ((i * 31) % 65);
    const r = 175 + ((i * 47) % 110);
    placeClearHill(
      x,
      z,
      r,
      h,
      i * 0.7,
      i % 2 === 0 ? innerMat : midMat,
      -2,
      0.85 + (i % 3) * 0.15
    );
  }

  // Distant Apennine mountain ridge (strongest to the South/West)
  for (let i = 0; i < 28; i++) {
    const angle = (i / 28) * Math.PI * 2;
    const radiusX = 1750 + ((i * 89) % 400);
    const radiusZ = 1320 + ((i * 67) % 360);
    const southBias = Math.sin(angle) > 0 ? 1.35 : 0.8;
    const x = Math.cos(angle) * radiusX;
    const z = Math.sin(angle) * radiusZ;
    const h = (120 + ((i * 53) % 130)) * southBias;
    const r = 280 + ((i * 61) % 140);
    placeClearHill(x, z, r, h, i * 1.1, peakMat, -4, 0.9);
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

function addSectorGrandstands(group: THREE.Group, samples: TrackSample[]): void {
  const specs = [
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
    standGroup.position.set(wx, Math.max(0, s.position.y - 0.5), wz);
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

function addSponsorBridges(group: THREE.Group, samples: TrackSample[]): void {
  const bridges = [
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

function addBrakingBoards(group: THREE.Group, track: TrackSpline): void {
  const samples = track.samples;
  const n = samples.length;
  const ds = track.totalLength / n;
  const minZoneSpacingSamples = Math.round(240 / ds);

  const postMat = new THREE.MeshLambertMaterial({ color: 0xe2e8f0 });
  const backMat = new THREE.MeshLambertMaterial({ color: 0x1e293b });
  const boardMaterials: Record<number, THREE.Material[]> = {};

  for (const dist of [150, 100, 50]) {
    const tex = createSignTexture(String(dist), '#f8fafc', '#0f172a', '#e10600', 256, 160);
    const faceMat = new THREE.MeshBasicMaterial({ map: tex });
    boardMaterials[dist] = [backMat, backMat, backMat, backMat, faceMat, faceMat];
  }

  let lastZoneIdx = -minZoneSpacingSamples;
  for (let i = 0; i < n; i++) {
    const prev = samples[(i - 1 + n) % n];
    const curr = samples[i];
    if (curr.brakeIntensity >= 0.8 && prev.brakeIntensity < 0.8) {
      if (i - lastZoneIdx < minZoneSpacingSamples) continue;
      lastZoneIdx = i;

      // Determine corner direction shortly ahead so boards sit on outside edge
      const apex = samples[(i + Math.round(65 / ds)) % n];
      const sideSign = apex.curvature >= 0 ? 1 : -1;

      for (const dist of [150, 100, 50]) {
        const bIdx = (i - Math.round((dist - 25) / ds) + n) % n;
        const bs = samples[bIdx];
        // Skip placing boards inside curved slalom/chicane sections
        if (Math.abs(bs.curvature) > 0.0045) continue;

        const lat = (sideSign > 0 ? bs.widthRight : bs.widthLeft) + 4.2;
        const wx = bs.position.x + bs.right.x * lat * sideSign;
        const wz = bs.position.z + bs.right.z * lat * sideSign;

        const boardGroup = new THREE.Group();
        boardGroup.position.set(wx, bs.position.y, wz);
        boardGroup.rotation.y = Math.atan2(bs.tangent.x, bs.tangent.z);

        const post = new THREE.Mesh(new THREE.BoxGeometry(0.12, 1.5, 0.12), postMat);
        post.position.y = 0.75;
        const panel = new THREE.Mesh(
          new THREE.BoxGeometry(1.5, 0.95, 0.12),
          boardMaterials[dist]
        );
        panel.position.y = 1.65;

        boardGroup.add(post, panel);
        group.add(boardGroup);
      }
    }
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

function addTracksideLightPoles(group: THREE.Group, samples: TrackSample[]): void {
  const count = 48;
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
