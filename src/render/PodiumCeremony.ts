import * as THREE from 'three';
import { TrackSpline } from '../track/TrackSpline';
import { buildCarVisuals, type CarVisuals } from './CarMeshBuilder';

export interface PodiumEntry {
  position: 1 | 2 | 3;
  driverName: string;
  driverCode: string;
  driverNumber: number;
  teamName: string;
  teamShortName: string;
  primaryColor: string;
  secondaryColor: string;
  isPlayer: boolean;
}

export interface PodiumCeremonyVisuals {
  group: THREE.Group;
  /** 서킷 S/F 라인 전방 홈 스트레이트 기준점에 포디움 무대를 정렬한다. */
  setTrackAnchor: (track: TrackSpline) => void;
  /** 최종 1·2·3위 데이터를 적용하고 애니메이션 타임라인을 0초부터 시작한다. */
  start: (entries: readonly PodiumEntry[], circuitName: string) => void;
  /** 포디움 무대 표시 여부 및 파티클 리셋을 제어한다. */
  setVisible: (visible: boolean) => void;
  /** 포디움 애니메이션(드라이버 트로피 거상·샴페인·콘페티·시네마틱 카메라)을 갱신한다. */
  update: (dt: number, camera: THREE.PerspectiveCamera) => void;
  dispose: () => void;
}

interface DriverFigureRig {
  root: THREE.Group;
  baseY: number;
  suitMat: THREE.MeshLambertMaterial;
  trimMat: THREE.MeshLambertMaterial;
  leftArmPivot: THREE.Group;
  rightArmPivot: THREE.Group;
}

const CHAMPAGNE_COUNT = 180;
const CONFETTI_COUNT = 260;

function createPodiumStepTexture(rankText: string, accentHex: string): THREE.CanvasTexture | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(0, 0, 128, 128);
    ctx.fillStyle = accentHex;
    ctx.fillRect(0, 0, 128, 14);
    ctx.fillStyle = '#f8fafc';
    ctx.font = '900 72px Inter, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(rankText, 64, 72);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function drawBackdropBanner(canvas: HTMLCanvasElement, circuitName: string, winnerTeam: string, accentHex: string): void {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const w = canvas.width;
  const h = canvas.height;
  ctx.fillStyle = '#090d16';
  ctx.fillRect(0, 0, w, h);

  ctx.fillStyle = accentHex;
  ctx.fillRect(0, 0, w, 14);
  ctx.fillRect(0, h - 14, w, 14);

  ctx.fillStyle = '#facc15';
  ctx.font = '900 32px Inter, system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('APEX GP · PODIUM CEREMONY', w / 2, h * 0.3);

  ctx.fillStyle = '#f8fafc';
  ctx.font = '900 44px Inter, system-ui, sans-serif';
  ctx.fillText(circuitName.toUpperCase(), w / 2, h * 0.56);

  ctx.fillStyle = '#cbd5e1';
  ctx.font = '700 22px Inter, system-ui, sans-serif';
  ctx.fillText(`CONSTRUCTOR WINNER · ${winnerTeam.toUpperCase()}`, w / 2, h * 0.8);
}

function createDriverFigure(hasTrophy: boolean): DriverFigureRig {
  const root = new THREE.Group();
  const suitMat = new THREE.MeshLambertMaterial({ color: 0xe10600 });
  const trimMat = new THREE.MeshLambertMaterial({ color: 0xf8fafc });
  const helmetMat = new THREE.MeshLambertMaterial({ color: 0xfacc15 });
  const visorMat = new THREE.MeshBasicMaterial({ color: 0x0f172a });
  const goldMat = new THREE.MeshPhongMaterial({
    color: 0xfacc15,
    specular: 0xfef9c3,
    shininess: 85,
  });
  const bottleMat = new THREE.MeshLambertMaterial({ color: 0x166534 });

  // 다리
  const legGeo = new THREE.BoxGeometry(0.18, 0.72, 0.2);
  const legL = new THREE.Mesh(legGeo, suitMat);
  legL.position.set(0.13, 0.36, 0);
  const legR = new THREE.Mesh(legGeo, suitMat);
  legR.position.set(-0.13, 0.36, 0);
  root.add(legL, legR);

  // 몸통 & 팀 숄더 포인트
  const torso = new THREE.Mesh(new THREE.BoxGeometry(0.48, 0.62, 0.26), suitMat);
  torso.position.set(0, 1.03, 0);
  const chestStripe = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.14, 0.28), trimMat);
  chestStripe.position.set(0, 1.18, 0);
  root.add(torso, chestStripe);

  // 헬멧 + 바이저
  const helmet = new THREE.Mesh(new THREE.SphereGeometry(0.19, 10, 10), helmetMat);
  helmet.position.set(0, 1.54, 0);
  const visor = new THREE.Mesh(new THREE.BoxGeometry(0.24, 0.08, 0.14), visorMat);
  visor.position.set(0, 1.54, -0.14);
  root.add(helmet, visor);

  // 팔 피벗 (어깨 기준 회전으로 트로피/샴페인 거상 애니메이션)
  const armGeo = new THREE.BoxGeometry(0.14, 0.56, 0.14);
  const leftArmPivot = new THREE.Group();
  leftArmPivot.position.set(0.32, 1.28, 0);
  const leftArmMesh = new THREE.Mesh(armGeo, suitMat);
  leftArmMesh.position.set(0, -0.24, 0);
  leftArmPivot.add(leftArmMesh);

  const rightArmPivot = new THREE.Group();
  rightArmPivot.position.set(-0.32, 1.28, 0);
  const rightArmMesh = new THREE.Mesh(armGeo, suitMat);
  rightArmMesh.position.set(0, -0.24, 0);
  rightArmPivot.add(rightArmMesh);

  if (hasTrophy) {
    const trophyCup = new THREE.Mesh(new THREE.CylinderGeometry(0.13, 0.06, 0.28, 10), goldMat);
    trophyCup.position.set(0, -0.58, -0.06);
    const trophyBase = new THREE.Mesh(new THREE.BoxGeometry(0.12, 0.08, 0.12), goldMat);
    trophyBase.position.set(0, -0.46, -0.06);
    rightArmPivot.add(trophyCup, trophyBase);
  } else {
    const bottle = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.065, 0.3, 8), bottleMat);
    bottle.position.set(0, -0.54, -0.08);
    bottle.rotation.x = -0.35;
    rightArmPivot.add(bottle);
  }

  root.add(leftArmPivot, rightArmPivot);
  return { root, baseY: 0, suitMat, trimMat, leftArmPivot, rightArmPivot };
}

/**
 * 레이스 완주 후 1·2·3위 차량 파크페르메, 3단 포디움, 드라이버 트로피 거상,
 * 샴페인 스프레이, 콘페티 폭죽 및 3단계 시네마틱 카메라 연출을 담당하는 3D 무대.
 */
export function buildPodiumCeremony(): PodiumCeremonyVisuals {
  const group = new THREE.Group();
  group.visible = false;

  const stageGroup = new THREE.Group();
  group.add(stageGroup);

  // 1. 시상대 베이스 바닥 플랫폼
  const carpetMat = new THREE.MeshLambertMaterial({ color: 0x0f172a });
  const trimGoldMat = new THREE.MeshLambertMaterial({ color: 0xfacc15 });
  const basePad = new THREE.Mesh(new THREE.BoxGeometry(13.5, 0.14, 14.5), carpetMat);
  basePad.position.set(0, 0.07, -0.8);
  stageGroup.add(basePad);

  // 2. 3단 포디움 단상 (1위 중앙 1.35m, 2위 좌측 0.95m, 3위 우측 0.68m)
  const stepSpecs = [
    { pos: 1 as const, x: 0, h: 1.35, accent: '#facc15', texHex: '#facc15' },
    { pos: 2 as const, x: 2.15, h: 0.95, accent: '#cbd5e1', texHex: '#cbd5e1' },
    { pos: 3 as const, x: -2.15, h: 0.68, accent: '#d97706', texHex: '#d97706' },
  ];
  const stepBodyMat = new THREE.MeshLambertMaterial({ color: 0x1e293b });

  for (const sp of stepSpecs) {
    const block = new THREE.Mesh(new THREE.BoxGeometry(1.9, sp.h, 1.8), stepBodyMat);
    block.position.set(sp.x, sp.h * 0.5 + 0.12, 3.2);
    stageGroup.add(block);

    const topTrim = new THREE.Mesh(
      new THREE.BoxGeometry(1.98, 0.1, 1.88),
      new THREE.MeshLambertMaterial({ color: sp.accent })
    );
    topTrim.position.set(sp.x, sp.h + 0.12, 3.2);
    stageGroup.add(topTrim);

    const numTex = createPodiumStepTexture(String(sp.pos), sp.texHex);
    if (numTex) {
      const sign = new THREE.Mesh(
        new THREE.PlaneGeometry(0.75, 0.75),
        new THREE.MeshBasicMaterial({ map: numTex })
      );
      sign.position.set(sp.x, sp.h * 0.5 + 0.12, 2.28);
      sign.rotation.y = Math.PI;
      stageGroup.add(sign);
    }
  }

  // 3. 백월 & 우승 팀 네온 아치
  const wallCanvas =
    typeof document !== 'undefined' ? document.createElement('canvas') : null;
  let wallTex: THREE.CanvasTexture | null = null;
  if (wallCanvas) {
    wallCanvas.width = 1024;
    wallCanvas.height = 256;
    drawBackdropBanner(wallCanvas, 'APEX GP', 'CONSTRUCTOR', '#ff8000');
    wallTex = new THREE.CanvasTexture(wallCanvas);
    wallTex.colorSpace = THREE.SRGBColorSpace;
  }

  const wallMesh = new THREE.Mesh(
    new THREE.BoxGeometry(9.6, 2.8, 0.35),
    wallTex
      ? [
          stepBodyMat,
          stepBodyMat,
          stepBodyMat,
          stepBodyMat,
          stepBodyMat,
          new THREE.MeshBasicMaterial({ map: wallTex }),
        ]
      : stepBodyMat
  );
  wallMesh.position.set(0, 2.6, 5.2);
  stageGroup.add(wallMesh);

  const archMat = new THREE.MeshBasicMaterial({ color: 0xff8000 });
  const archTop = new THREE.Mesh(new THREE.BoxGeometry(10.2, 0.22, 0.45), archMat);
  archTop.position.set(0, 4.15, 5.2);
  const archPillarL = new THREE.Mesh(new THREE.BoxGeometry(0.28, 4.1, 0.45), trimGoldMat);
  archPillarL.position.set(4.95, 2.05, 5.2);
  const archPillarR = new THREE.Mesh(new THREE.BoxGeometry(0.28, 4.1, 0.45), trimGoldMat);
  archPillarR.position.set(-4.95, 2.05, 5.2);
  stageGroup.add(archTop, archPillarL, archPillarR);

  // 4. 1·2·3위 드라이버 피규어
  const driverRigs: [DriverFigureRig, DriverFigureRig, DriverFigureRig] = [
    createDriverFigure(true),
    createDriverFigure(false),
    createDriverFigure(false),
  ];
  driverRigs[0].baseY = 1.35 + 0.17;
  driverRigs[0].root.position.set(0, driverRigs[0].baseY, 3.2);
  driverRigs[1].baseY = 0.95 + 0.17;
  driverRigs[1].root.position.set(2.15, driverRigs[1].baseY, 3.2);
  driverRigs[2].baseY = 0.68 + 0.17;
  driverRigs[2].root.position.set(-2.15, driverRigs[2].baseY, 3.2);
  stageGroup.add(driverRigs[0].root, driverRigs[1].root, driverRigs[2].root);

  // 5. 1·2·3위 파크페르메 F1 차량 3대 (단상 앞쪽 정렬)
  const podiumCars: [CarVisuals, CarVisuals, CarVisuals] = [
    buildCarVisuals('#ff8000', '#1e1e24'),
    buildCarVisuals('#121f45', '#e10600'),
    buildCarVisuals('#dc0000', '#fff200'),
  ];
  podiumCars[0].updatePose(0, 0.14, -2.5, Math.PI, 0, 0, 0);
  podiumCars[1].updatePose(3.8, 0.14, -4.3, Math.PI - 0.3, 0, -0.15, 0);
  podiumCars[2].updatePose(-3.8, 0.14, -4.3, Math.PI + 0.3, 0, 0.15, 0);
  stageGroup.add(podiumCars[0].root, podiumCars[1].root, podiumCars[2].root);

  // 6. 샴페인 스프레이 파티클
  const champPos = new Float32Array(CHAMPAGNE_COUNT * 3);
  const champVel = new Float32Array(CHAMPAGNE_COUNT * 3);
  const champLife = new Float32Array(CHAMPAGNE_COUNT);
  for (let i = 0; i < CHAMPAGNE_COUNT; i++) {
    champPos[i * 3 + 1] = -999;
    champLife[i] = 0;
  }
  const champGeo = new THREE.BufferGeometry();
  const champAttr = new THREE.BufferAttribute(champPos, 3);
  champAttr.setUsage(THREE.DynamicDrawUsage);
  champGeo.setAttribute('position', champAttr);
  const champMat = new THREE.PointsMaterial({
    color: 0xfef9c3,
    size: 0.24,
    transparent: true,
    opacity: 0.85,
    depthWrite: false,
  });
  const champPoints = new THREE.Points(champGeo, champMat);
  champPoints.frustumCulled = false;
  stageGroup.add(champPoints);

  // 7. 콘페티 색종이 폭죽 파티클
  const confPos = new Float32Array(CONFETTI_COUNT * 3);
  const confVel = new Float32Array(CONFETTI_COUNT * 3);
  const confCol = new Float32Array(CONFETTI_COUNT * 3);
  const confLife = new Float32Array(CONFETTI_COUNT);
  const palette = [
    new THREE.Color(0xfacc15),
    new THREE.Color(0xef4444),
    new THREE.Color(0x38bdf8),
    new THREE.Color(0x4ade80),
    new THREE.Color(0xf8fafc),
  ];
  for (let i = 0; i < CONFETTI_COUNT; i++) {
    confPos[i * 3 + 1] = -999;
    confLife[i] = 0;
    const c = palette[i % palette.length];
    confCol[i * 3] = c.r;
    confCol[i * 3 + 1] = c.g;
    confCol[i * 3 + 2] = c.b;
  }
  const confGeo = new THREE.BufferGeometry();
  const confAttr = new THREE.BufferAttribute(confPos, 3);
  confAttr.setUsage(THREE.DynamicDrawUsage);
  confGeo.setAttribute('position', confAttr);
  confGeo.setAttribute('color', new THREE.BufferAttribute(confCol, 3));
  const confMat = new THREE.PointsMaterial({
    size: 0.3,
    vertexColors: true,
    transparent: true,
    opacity: 0.92,
    depthWrite: false,
  });
  const confPoints = new THREE.Points(confGeo, confMat);
  confPoints.frustumCulled = false;
  stageGroup.add(confPoints);

  let animTime = 0;
  let champagneBurstSpawned = false;
  let confettiBurstSpawned = false;
  let champCursor = 0;
  let champAccum = 0;
  const tmpCamLocal = new THREE.Vector3();
  const tmpLookLocal = new THREE.Vector3();
  const tmpCamWorld = new THREE.Vector3();
  const tmpLookWorld = new THREE.Vector3();

  const resetParticles = (): void => {
    for (let i = 0; i < CHAMPAGNE_COUNT; i++) {
      champPos[i * 3 + 1] = -999;
      champLife[i] = 0;
    }
    for (let i = 0; i < CONFETTI_COUNT; i++) {
      confPos[i * 3 + 1] = -999;
      confLife[i] = 0;
    }
    champAttr.needsUpdate = true;
    confAttr.needsUpdate = true;
    champagneBurstSpawned = false;
    confettiBurstSpawned = false;
  };

  const spawnConfettiBurst = (): void => {
    for (let i = 0; i < CONFETTI_COUNT; i++) {
      const originX = i % 2 === 0 ? 4.2 : -4.2;
      confPos[i * 3] = originX + (Math.random() - 0.5) * 0.8;
      confPos[i * 3 + 1] = 3.8 + Math.random() * 0.6;
      confPos[i * 3 + 2] = 4.6 + (Math.random() - 0.5) * 0.8;
      confVel[i * 3] = (i % 2 === 0 ? -1 : 1) * (1.2 + Math.random() * 3.8) + (Math.random() - 0.5) * 2.5;
      confVel[i * 3 + 1] = 4.5 + Math.random() * 6.2;
      confVel[i * 3 + 2] = -2.2 - Math.random() * 4.5;
      confLife[i] = 4.0 + Math.random() * 3.5;
    }
    confAttr.needsUpdate = true;
  };

  const emitChampagneDrop = (ox: number, oy: number, oz: number, dirX: number): void => {
    const idx = champCursor;
    champCursor = (champCursor + 1) % CHAMPAGNE_COUNT;
    champPos[idx * 3] = ox;
    champPos[idx * 3 + 1] = oy;
    champPos[idx * 3 + 2] = oz;
    champVel[idx * 3] = dirX + (Math.random() - 0.5) * 2.8;
    champVel[idx * 3 + 1] = 2.8 + Math.random() * 3.2;
    champVel[idx * 3 + 2] = -2.5 - Math.random() * 3.4;
    champLife[idx] = 0.75 + Math.random() * 0.45;
  };

  return {
    group,
    setTrackAnchor: (track: TrackSpline) => {
      const n = track.samples.length;
      const idx = Math.floor((26 / Math.max(100, track.totalLength)) * n) % n;
      const s = track.samples[idx];
      group.position.set(s.position.x, s.position.y, s.position.z);
      group.rotation.y = Math.atan2(s.tangent.x, s.tangent.z);
    },
    start: (entries: readonly PodiumEntry[], circuitName: string) => {
      animTime = 0;
      resetParticles();
      const top1 = entries[0];
      if (top1) {
        archMat.color.set(top1.primaryColor);
        if (wallCanvas && wallTex) {
          drawBackdropBanner(wallCanvas, circuitName, top1.teamName, top1.primaryColor);
          wallTex.needsUpdate = true;
        }
      }
      for (let i = 0; i < 3; i++) {
        const entry = entries[i] ?? entries[0];
        if (!entry) continue;
        podiumCars[i].setLivery(entry.primaryColor, entry.secondaryColor, {
          driverNumber: entry.driverNumber,
          teamShortName: entry.teamShortName,
          tCamYellow: i === 1,
        });
        podiumCars[i].setTelemetryVisuals(0, 0, 0, 0);
        driverRigs[i].suitMat.color.set(entry.primaryColor);
        driverRigs[i].trimMat.color.set(entry.secondaryColor);
        driverRigs[i].leftArmPivot.rotation.set(0, 0, 0);
        driverRigs[i].rightArmPivot.rotation.set(0, 0, 0);
      }
      group.visible = true;
    },
    setVisible: (visible: boolean) => {
      group.visible = visible;
      if (!visible) {
        resetParticles();
      }
    },
    update: (dt: number, camera: THREE.PerspectiveCamera) => {
      if (!group.visible) return;
      const safeDt = Math.min(0.05, Math.max(0, dt));
      animTime += safeDt;

      // 1. 드라이버 팔 거상 & 환호 바운스 애니메이션 (t >= 1.8s 시작)
      const raisePhase = Math.max(0, Math.min(1, (animTime - 1.8) / 0.9));
      const smoothRaise = raisePhase * raisePhase * (3 - 2 * raisePhase);
      for (let i = 0; i < 3; i++) {
        const rig = driverRigs[i];
        const cheerWave = smoothRaise > 0.4 ? Math.sin(animTime * (5.2 + i * 0.7) + i) * 0.16 : 0;
        rig.rightArmPivot.rotation.x = smoothRaise * 2.55 + cheerWave;
        rig.leftArmPivot.rotation.x = smoothRaise * (i === 0 ? 2.1 : 1.75) - cheerWave * 0.7;
        rig.root.position.y =
          rig.baseY + (smoothRaise > 0.6 ? Math.abs(Math.sin(animTime * 4.5 + i)) * 0.06 : 0);
      }

      // 2. 샴페인 스프레이 & 콘페티 폭죽 발사
      if (animTime >= 2.15 && !confettiBurstSpawned) {
        confettiBurstSpawned = true;
        spawnConfettiBurst();
      }
      if (animTime >= 2.25 && animTime <= 10.5) {
        if (!champagneBurstSpawned) champagneBurstSpawned = true;
        champAccum += safeDt * 75;
        while (champAccum >= 1) {
          champAccum -= 1;
          // P1, P2, P3 드라이버 손 위치에서 전방으로 분사
          emitChampagneDrop(0, driverRigs[0].baseY + 1.55, 2.8, 0);
          emitChampagneDrop(2.15, driverRigs[1].baseY + 1.45, 2.8, -0.6);
          emitChampagneDrop(-2.15, driverRigs[2].baseY + 1.45, 2.8, 0.6);
        }
      }

      // 파티클 물리 적분
      let champDirty = false;
      for (let i = 0; i < CHAMPAGNE_COUNT; i++) {
        if (champLife[i] <= 0) continue;
        champDirty = true;
        champLife[i] -= safeDt;
        if (champLife[i] <= 0) {
          champPos[i * 3 + 1] = -999;
          continue;
        }
        champPos[i * 3] += champVel[i * 3] * safeDt;
        champPos[i * 3 + 1] += champVel[i * 3 + 1] * safeDt;
        champPos[i * 3 + 2] += champVel[i * 3 + 2] * safeDt;
        champVel[i * 3 + 1] -= 7.8 * safeDt;
      }
      if (champDirty) champAttr.needsUpdate = true;

      let confDirty = false;
      for (let i = 0; i < CONFETTI_COUNT; i++) {
        if (confLife[i] <= 0) continue;
        confDirty = true;
        confLife[i] -= safeDt;
        if (confLife[i] <= 0 || confPos[i * 3 + 1] < 0.05) {
          confLife[i] = 0;
          confPos[i * 3 + 1] = -999;
          continue;
        }
        confPos[i * 3] += (confVel[i * 3] + Math.sin(animTime * 4 + i) * 0.45) * safeDt;
        confPos[i * 3 + 1] += confVel[i * 3 + 1] * safeDt;
        confPos[i * 3 + 2] += confVel[i * 3 + 2] * safeDt;
        confVel[i * 3] *= Math.max(0, 1 - safeDt * 1.1);
        confVel[i * 3 + 2] *= Math.max(0, 1 - safeDt * 1.1);
        confVel[i * 3 + 1] = Math.max(-1.8, confVel[i * 3 + 1] - 3.8 * safeDt);
      }
      if (confDirty) confAttr.needsUpdate = true;

      // 3. 3단계 시네마틱 카메라 연출 (로컬 -> 월드 변환)
      if (animTime < 2.4) {
        const u = animTime / 2.4;
        const s = u * u * (3 - 2 * u);
        tmpCamLocal.set(-6.8 + s * 13.0, 2.15 + s * 0.45, -8.8 + s * 0.8);
        tmpLookLocal.set(0, 1.55, 1.4);
      } else if (animTime < 5.2) {
        const u = (animTime - 2.4) / 2.8;
        const s = u * u * (3 - 2 * u);
        tmpCamLocal.set(1.25 - s * 1.25, 2.7 - s * 0.25, -3.2 + s * 1.7);
        tmpLookLocal.set(0, 2.35, 3.2);
      } else {
        const orbit = (animTime - 5.2) * 0.28;
        const radius = 10.2;
        tmpCamLocal.set(Math.sin(orbit) * radius, 3.45, 0.8 - Math.cos(orbit) * radius);
        tmpLookLocal.set(0, 1.8, 1.4);
      }

      group.updateMatrixWorld();
      tmpCamWorld.copy(tmpCamLocal).applyMatrix4(group.matrixWorld);
      tmpLookWorld.copy(tmpLookLocal).applyMatrix4(group.matrixWorld);
      camera.position.copy(tmpCamWorld);
      camera.lookAt(tmpLookWorld);
      if (Math.abs(camera.fov - 50) > 0.1) {
        camera.fov = 50;
        camera.updateProjectionMatrix();
      }
    },
    dispose: () => {
      const geometries = new Set<THREE.BufferGeometry>();
      const materials = new Set<THREE.Material>();
      const textures = new Set<THREE.Texture>();
      group.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        if (mesh.geometry) geometries.add(mesh.geometry);
        const mat = mesh.material;
        if (Array.isArray(mat)) mat.forEach((m) => materials.add(m));
        else if (mat) materials.add(mat);
      });
      materials.forEach((m) => {
        const withMap = m as THREE.Material & { map?: THREE.Texture | null };
        if (withMap.map) textures.add(withMap.map);
        m.dispose();
      });
      textures.forEach((t) => t.dispose());
      geometries.forEach((g) => g.dispose());
    },
  };
}
