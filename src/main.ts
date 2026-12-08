import './style.css';
import * as THREE from 'three';
import type { AiDifficulty } from './ai/AiDriver';
import { AudioEngine } from './audio/AudioEngine';
import { GameLoop } from './core/GameLoop';
import { loadDrivingAssist, type DrivingAssistLevel } from './input/DrivingAssistConfig';
import { loadGamepadSettings } from './input/GamepadConfig';
import { GamepadHaptics } from './input/GamepadHaptics';
import { GamepadMenuNavigator } from './input/GamepadMenuNavigator';
import { InputManager } from './input/InputManager';
import { loadKeyBindings } from './input/KeyBindings';
import { GuestInterpolator } from './net/GuestInterpolator';
import { HostAuthority } from './net/HostAuthority';
import {
  generateClientId,
  generateRoomCode,
  type NetRole,
  type PlayerProfile,
  type RaceMetaSnapshot,
  type RaceStartPacket,
  type RoomLobbyState,
  type RoomRaceSettings,
} from './net/Protocol';
import { RoomClient } from './net/RoomClient';
import { computeWetTireFactors, type TireCompound } from './physics/CarPhysics';
import { RaceSessionManager, type WeatherPreset } from './race/RaceSessionManager';
import { CameraController, type CameraTargetPose } from './render/CameraController';
import { buildCarVisuals, type CarVisuals } from './render/CarMeshBuilder';
import { buildTrackEnvironment } from './render/EnvironmentBuilder';
import { buildPodiumCeremony } from './render/PodiumCeremony';
import { buildTrackVisuals } from './render/TrackMeshBuilder';
import {
  buildWeatherEffects,
  type GarageRoofExclusionZone,
  type WeatherSprayCarPose,
} from './render/WeatherEffects';
import { computeRacingLineProfile } from './track/RacingLineOptimizer';
import { TrackSpline } from './track/TrackSpline';
import {
  TRACK_CATALOG,
  type TeamDef,
  type TeamDriverDef,
  type TeamsData,
  type TrackDefinition,
} from './track/types';
import { HudController } from './ui/HudController';
import { LobbyController, TRACK_STORAGE_KEY } from './ui/LobbyController';

function lerpAngle(a: number, b: number, t: number): number {
  let diff = b - a;
  while (diff > Math.PI) diff -= Math.PI * 2;
  while (diff < -Math.PI) diff += Math.PI * 2;
  return a + diff * t;
}

/** 차량 클리어코트·메탈릭 반사용 경량 절차적 PMREM 환경맵을 생성한다. */
function createProceduralEnvMap(renderer: THREE.WebGLRenderer, isNight: boolean): THREE.Texture {
  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();
  const envScene = new THREE.Scene();

  const domeGeo = new THREE.SphereGeometry(40, 16, 12);
  const domeMat = new THREE.MeshBasicMaterial({
    color: isNight ? 0x0b1224 : 0xdceeff,
    side: THREE.BackSide,
  });
  envScene.add(new THREE.Mesh(domeGeo, domeMat));

  const groundGeo = new THREE.CircleGeometry(38, 16);
  groundGeo.rotateX(-Math.PI / 2);
  const groundMat = new THREE.MeshBasicMaterial({
    color: isNight ? 0x111827 : 0x334155,
  });
  const groundMesh = new THREE.Mesh(groundGeo, groundMat);
  groundMesh.position.y = -6;
  envScene.add(groundMesh);

  // 스튜디오/스트리트 오버헤드 반사 스트립 배치
  const strips: Array<{ pos: [number, number, number]; scale: [number, number, number]; color: number }> = isNight
    ? [
        { pos: [0, 22, 0], scale: [28, 0.5, 4], color: 0xe2e8f0 },
        { pos: [16, 10, 14], scale: [14, 2, 2], color: 0x38bdf8 },
        { pos: [-16, 10, -14], scale: [14, 2, 2], color: 0xf472b6 },
        { pos: [0, 8, -20], scale: [18, 2, 2], color: 0xfacc15 },
      ]
    : [
        { pos: [12, 24, -10], scale: [22, 1, 10], color: 0xfffbeb },
        { pos: [-14, 18, 12], scale: [20, 1, 8], color: 0xe0f2fe },
        { pos: [0, 26, 0], scale: [30, 0.6, 5], color: 0xffffff },
      ];

  for (const st of strips) {
    const mesh = new THREE.Mesh(
      new THREE.BoxGeometry(st.scale[0], st.scale[1], st.scale[2]),
      new THREE.MeshBasicMaterial({ color: st.color })
    );
    mesh.position.set(st.pos[0], st.pos[1], st.pos[2]);
    envScene.add(mesh);
  }

  const target = pmrem.fromScene(envScene, 0.04);
  domeGeo.dispose();
  domeMat.dispose();
  groundGeo.dispose();
  groundMat.dispose();
  pmrem.dispose();
  return target.texture;
}

/** 트랙 길이에 비례한 스플라인 샘플 개수를 반환한다(Imola 1600, Spa ~2240). */
function sampleCountForTrack(def: TrackDefinition): number {
  return Math.round(Math.max(1600, def.lengthMeters * 0.32));
}

function loadSavedTrackId(): string {
  try {
    const saved = localStorage.getItem(TRACK_STORAGE_KEY);
    if (saved && TRACK_CATALOG.some((t) => t.id === saved)) {
      return saved;
    }
  } catch {
    // 스토리지 접근 불가 시 기본 서킷 사용
  }
  return TRACK_CATALOG[0].id;
}

async function bootstrap(): Promise<void> {
  const trackDefCache = new Map<string, TrackDefinition>();

  const loadTrackDefinition = async (trackId: string): Promise<TrackDefinition> => {
    const cached = trackDefCache.get(trackId);
    if (cached) return cached;

    const entry = TRACK_CATALOG.find((t) => t.id === trackId) ?? TRACK_CATALOG[0];
    const res = await fetch(`${import.meta.env.BASE_URL}${entry.file}`);
    if (!res.ok) {
      throw new Error(`서킷 데이터를 불러오지 못했습니다: ${entry.shortName}`);
    }
    const def = (await res.json()) as TrackDefinition;
    trackDefCache.set(entry.id, def);
    return def;
  };

  const savedTrackId = loadSavedTrackId();
  const initialShowcaseTrackEntry =
    TRACK_CATALOG[Math.floor(Math.random() * TRACK_CATALOG.length)] ?? TRACK_CATALOG[0];
  const [trackDef, teamsRes] = await Promise.all([
    loadTrackDefinition(initialShowcaseTrackEntry.id),
    fetch(`${import.meta.env.BASE_URL}teams/teams.json`),
  ]);

  if (!teamsRes.ok) {
    throw new Error('팀 데이터를 불러오지 못했습니다.');
  }

  const teamsData = (await teamsRes.json()) as TeamsData;
  let loadedTrackId = trackDef.id;
  let isStartingSession = false;

  // 1. 순수 시뮬레이션 코어 및 입력/햅틱 설정 초기화
  let trackSpline = new TrackSpline(trackDef, sampleCountForTrack(trackDef));
  const raceManager = new RaceSessionManager(trackSpline, teamsData.teams);
  const initialBindings = loadKeyBindings();
  const initialGamepadSettings = loadGamepadSettings();
  const initialDrivingAssist = loadDrivingAssist();
  const inputManager = new InputManager(initialBindings, initialGamepadSettings);
  inputManager.setDrivingAssist(initialDrivingAssist);
  raceManager.setDrivingAssist(initialDrivingAssist);
  inputManager.setInputPaused(true);
  const haptics = new GamepadHaptics(initialGamepadSettings);

  // 2. Three.js 렌더러 및 로우폴리 씬 구성
  const canvas = document.getElementById('game-canvas') as HTMLCanvasElement;
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.04;

  const scene = new THREE.Scene();
  const dayEnvTex = createProceduralEnvMap(renderer, false);
  const nightEnvTex = createProceduralEnvMap(renderer, true);
  scene.environment = dayEnvTex;

  const hemiLight = new THREE.HemisphereLight(0xf0f9ff, 0x334155, 1.2);
  scene.add(hemiLight);

  const sunLight = new THREE.DirectionalLight(0xfffbeb, 1.5);
  sunLight.position.set(320, 460, -240);
  scene.add(sunLight);

  // 라스베이거스 야간 트랙 주행 시 노면·연석 시인성을 보강하는 오버헤드 추종 투광 라이트
  const nightTrackLight = new THREE.PointLight(0xfff5e4, 0, 155, 0.5);
  const nightAheadLight = new THREE.PointLight(0xe8f2ff, 0, 175, 0.5);
  scene.add(nightTrackLight, nightAheadLight);

  let envVisuals = buildTrackEnvironment(trackSpline);
  scene.add(envVisuals.group);

  let trackVisuals = buildTrackVisuals(trackSpline, teamsData.teams);
  scene.add(trackVisuals.group);
  trackVisuals.setGantryLights(0);

  /** 현재 서킷의 11개 팀 개러지 지붕 구역을 계산해 개러지 내부에 비가 내리지 않도록 차단한다. */
  const computeGarageRoofExclusion = (spline: TrackSpline): GarageRoofExclusionZone => {
    const total = spline.totalLength;
    const sampleAt = (sSigned: number) => {
      const sNorm = ((total + sSigned) % total + total) % total;
      const idx = Math.floor((sNorm / total) * spline.samples.length) % spline.samples.length;
      return spline.samples[idx];
    };
    const origin = sampleAt(-90);
    const start = sampleAt(-175);
    const end = sampleAt(-5);
    const pitSign = spline.getPitSideSign();
    const edgeW = pitSign > 0 ? origin.widthRight : origin.widthLeft;
    return {
      originX: origin.position.x,
      originY: origin.position.y,
      originZ: origin.position.z,
      tx: origin.tangent.x,
      tz: origin.tangent.z,
      rx: origin.right.x * pitSign,
      rz: origin.right.z * pitSign,
      sMin: -86,
      sMax: 86,
      latMin: edgeW + 15.2,
      latMax: edgeW + 25.0,
      roofHeight: 5.15,
      slopeYPerS: (end.position.y - start.position.y) / 170,
    };
  };

  const weatherEffects = buildWeatherEffects();
  weatherEffects.setGarageRoofExclusion(computeGarageRoofExclusion(trackSpline));
  scene.add(weatherEffects.group);

  const podiumCeremony = buildPodiumCeremony();
  podiumCeremony.setTrackAnchor(trackSpline);
  scene.add(podiumCeremony.group);
  let podiumStartedForSession = false;

  // 22대 로우폴리 F1 차량 메시 풀 (타임 트라이얼 및 22대 퀵 레이스 공용)
  const defaultTeam = teamsData.teams[0];
  trackVisuals.setRacingLineProfile(computeRacingLineProfile(trackSpline, defaultTeam.carStats));
  trackVisuals.updateBrakingLineColors(0);
  const carPool: CarVisuals[] = [];
  for (let i = 0; i < 22; i++) {
    const cv = buildCarVisuals(defaultTeam.colors.primary, defaultTeam.colors.secondary);
    cv.root.visible = i === 0;
    scene.add(cv.root);
    carPool.push(cv);
  }
  const carVisualMap = new Map<string, CarVisuals>();

  const camera = new THREE.PerspectiveCamera(
    62,
    window.innerWidth / window.innerHeight,
    0.2,
    3200
  );
  const cameraController = new CameraController();

  let baseFogColor = new THREE.Color(0xcbe4f7);
  let baseFogNear = 420;
  let baseFogFar = 2000;
  const weatherCloudFogColor = new THREE.Color(0x94a3b8);
  const weatherStormFogColor = new THREE.Color(0x3b495c);
  const workingFogColor = new THREE.Color();
  const workingBgColor = new THREE.Color();
  let isNightTheme = false;
  const nightCloudFogColor = new THREE.Color(0x0c1328);
  const nightStormFogColor = new THREE.Color(0x050814);

  /** 서킷 크기 및 테마에 맞춰 카메라 원거리 클리핑과 씬 안개 범위를 동적으로 조정한다. */
  const applySceneBoundsForTrack = (spline: TrackSpline): void => {
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const s of spline.samples) {
      if (s.position.x < minX) minX = s.position.x;
      if (s.position.x > maxX) maxX = s.position.x;
      if (s.position.z < minZ) minZ = s.position.z;
      if (s.position.z > maxZ) maxZ = s.position.z;
    }
    const boundRadius = Math.hypot((maxX - minX) * 0.5, (maxZ - minZ) * 0.5);
    camera.far = Math.max(3200, boundRadius * 4.2);
    camera.updateProjectionMatrix();

    isNightTheme = spline.definition.environmentTheme === 'lasvegas';
    const fogHex = isNightTheme
      ? 0x070c1c
      : spline.definition.environmentTheme === 'redbullring'
        ? 0xd4eaf9
        : spline.definition.environmentTheme === 'spa'
          ? 0xcce0f0
          : 0xcbe4f7;
    if (isNightTheme) {
      hemiLight.color.setHex(0x6378b8);
      hemiLight.groundColor.setHex(0x161b2c);
      sunLight.color.setHex(0x9bb5ff);
      sunLight.position.set(-280, 420, 240);
    } else {
      hemiLight.color.setHex(0xf0f9ff);
      hemiLight.groundColor.setHex(0x334155);
      sunLight.color.setHex(0xfffbeb);
      sunLight.position.set(320, 460, -240);
    }
    baseFogColor = new THREE.Color(fogHex);
    baseFogNear = Math.max(420, boundRadius * 0.55);
    baseFogFar = Math.max(2000, boundRadius * 2.55);
    scene.background = baseFogColor.clone();
    scene.fog = new THREE.Fog(fogHex, baseFogNear, baseFogFar);
    scene.environment = isNightTheme ? nightEnvTex : dayEnvTex;
  };
  applySceneBoundsForTrack(trackSpline);

  /** 운량·강우량·노면 젖음도에 맞춰 3D 조명·안개·하늘·아스팔트 반사광을 실시간 보간한다. */
  const applySceneWeather = (cloudCover: number, rainIntensity: number, wetness: number): void => {
    const c = Math.max(0, Math.min(1, cloudCover));
    const r = Math.max(0, Math.min(1, rainIntensity));
    const w = Math.max(0, Math.min(1, wetness));

    if (isNightTheme) {
      // 야간 서킷은 트랙 투광등과 네온 발광을 유지하면서도 노면·연석 시인성을 확보한다
      hemiLight.intensity = 0.92 - c * 0.16 - r * 0.12;
      sunLight.intensity = 0.72 * Math.max(0.45, 1 - c * 0.35 - r * 0.2);

      if (r > 0.05) {
        workingFogColor.copy(nightCloudFogColor).lerp(nightStormFogColor, r);
      } else {
        workingFogColor.copy(baseFogColor).lerp(nightCloudFogColor, c * 0.7);
      }
    } else {
      hemiLight.intensity = 1.2 - c * 0.35 - r * 0.2;
      sunLight.intensity = 1.5 * Math.max(0.24, 1 - c * 0.52 - r * 0.28);

      if (r > 0.05) {
        workingFogColor.copy(weatherCloudFogColor).lerp(weatherStormFogColor, r);
      } else {
        workingFogColor.copy(baseFogColor).lerp(weatherCloudFogColor, c * 0.85);
      }
    }

    if (scene.background instanceof THREE.Color) {
      scene.background.copy(workingFogColor);
    } else {
      workingBgColor.copy(workingFogColor);
      scene.background = workingBgColor;
    }
    if (scene.fog instanceof THREE.Fog) {
      scene.fog.color.copy(workingFogColor);
      scene.fog.near = baseFogNear + (65 - baseFogNear) * r * 0.82;
      scene.fog.far = baseFogFar + (480 - baseFogFar) * r * 0.78;
    }

    envVisuals.setWeather(c, r);
    trackVisuals.setWeather(w);
  };

  // 3. 오디오, HUD, 로비 및 게임패드 메뉴 네비게이터 초기화
  const audioEngine = new AudioEngine();
  audioEngine.setActive(false);

  let brakingLineVisible = true;
  let audioUnlocked = false;
  let lastDevice: 'keyboard' | 'gamepad' = 'keyboard';
  let trackSwitchSeq = 0;
  let lobbyController!: LobbyController;
  let menuNavigator!: GamepadMenuNavigator;
  let lastTimeTrialWeather: WeatherPreset = 'dry';
  let lastTimeTrialCompound: TireCompound = 'medium';
  let lastQuickConfig: {
    difficulty: AiDifficulty;
    laps: number;
    weather: WeatherPreset;
    ghostMode: boolean;
    startCompound: TireCompound;
  } = {
    difficulty: 'normal',
    laps: trackDef.quickLaps,
    weather: 'dry',
    ghostMode: false,
    startCompound: 'medium',
  };
  let lastFullConfig: {
    difficulty: AiDifficulty;
    laps: number;
    startCompound: TireCompound;
    weather: WeatherPreset;
    ghostMode: boolean;
  } = {
    difficulty: 'normal',
    laps: trackDef.fullLaps,
    startCompound: 'medium',
    weather: 'dry',
    ghostMode: false,
  };

  const unlockAudioOnce = (): void => {
    if (!audioUnlocked) {
      audioEngine.unlock();
      audioUnlocked = true;
      hud.fadeHintBanner();
    }
  };

  window.addEventListener('pointerdown', unlockAudioOnce, { once: true });

  const toggleBrakingLine = (): void => {
    brakingLineVisible = !brakingLineVisible;
    trackVisuals.setBrakingLineVisible(brakingLineVisible);
    hud.setLineButtonActive(brakingLineVisible);
  };

  const syncCarPoolToRacers = (): void => {
    carVisualMap.clear();
    const racers = raceManager.racers;
    const hideAi =
      raceManager.mode === 'TIME_TRIAL' || raceManager.phase === 'QUALIFYING';

    for (let i = 0; i < carPool.length; i++) {
      const cv = carPool[i];
      if (i < racers.length) {
        const r = racers[i];
        cv.setLivery(r.team.colors.primary, r.team.colors.secondary, {
          driverNumber: r.driver.number,
          teamShortName: r.team.shortName,
          tCamYellow: r.team.drivers[1]?.number === r.driver.number,
        });
        cv.setDrsOpen(false);
        cv.setDamage(0);
        cv.setTelemetryVisuals(0, 0, 0, 0);
        cv.root.visible = r.isPlayer || !hideAi;
        carVisualMap.set(r.id, cv);
      } else {
        cv.root.visible = false;
      }
    }
  };

  /** 선택된 팀 차량 특성에 맞춘 레코드라인 궤적 및 브레이킹 포인트를 트랙 시각화에 적용한다. */
  const applyRacingLineForTeam = (team: TeamDef): void => {
    trackVisuals.setRacingLineProfile(computeRacingLineProfile(trackSpline, team.carStats));
    trackVisuals.updateBrakingLineColors(0);
  };

  /** 로비/개러지/솔로 배경에 보여줄 프리뷰 차량 1대를 현재 트랙 위에 배치한다. */
  const applyPreviewCar = (team: TeamDef, driver: TeamDriverDef): void => {
    raceManager.setupTimeTrial(team, driver);
    applyRacingLineForTeam(team);
    syncCarPoolToRacers();
    hud.setTeamDisplay(team.shortName, driver.code, team.colors.primary);
  };

  /** 지정한 서킷이 아직 로드되지 않았으면 비동기로 전환하고 선택적으로 프리뷰 차량을 배치한다. */
  const ensureTrackLoaded = async (
    trackId: string,
    previewTeam?: TeamDef,
    previewDriver?: TeamDriverDef
  ): Promise<boolean> => {
    const seq = ++trackSwitchSeq;
    try {
      if (loadedTrackId !== trackId) {
        const nextDef = await loadTrackDefinition(trackId);
        if (seq !== trackSwitchSeq) return false;

        const nextSpline = new TrackSpline(nextDef, sampleCountForTrack(nextDef));

        scene.remove(envVisuals.group);
        scene.remove(trackVisuals.group);
        envVisuals.dispose();
        trackVisuals.dispose();

        trackSpline = nextSpline;
        loadedTrackId = nextDef.id;
        envVisuals = buildTrackEnvironment(trackSpline);
        trackVisuals = buildTrackVisuals(trackSpline, teamsData.teams);
        trackVisuals.setBrakingLineVisible(brakingLineVisible);
        trackVisuals.setGantryLights(0);
        scene.add(envVisuals.group);
        scene.add(trackVisuals.group);

        applySceneBoundsForTrack(trackSpline);
        weatherEffects.setGarageRoofExclusion(computeGarageRoofExclusion(trackSpline));
        podiumCeremony.setTrackAnchor(trackSpline);
        raceManager.setTrack(trackSpline);
        hud.setTrack(trackSpline);
        lastQuickConfig = {
          difficulty: lastQuickConfig.difficulty,
          laps: nextDef.quickLaps,
          weather: lastQuickConfig.weather,
          ghostMode: lastQuickConfig.ghostMode,
          startCompound: lastQuickConfig.startCompound,
        };
      }

      if (previewTeam && previewDriver) {
        applyPreviewCar(previewTeam, previewDriver);
      } else {
        applyRacingLineForTeam(raceManager.player.team);
      }
      menuNavigator.syncButtons();
      return true;
    } catch (err) {
      console.error('서킷 전환 실패:', err);
      return false;
    }
  };

  /** 로비 화면 진입 시 배경에 등장할 서킷과 차량 리버리를 랜덤으로 골라 배치한다. */
  const pickRandomShowcaseTarget = (): {
    trackId: string;
    team: TeamDef;
    driver: TeamDriverDef;
  } => {
    const randTrack =
      TRACK_CATALOG[Math.floor(Math.random() * TRACK_CATALOG.length)] ?? TRACK_CATALOG[0];
    const randTeam =
      teamsData.teams[Math.floor(Math.random() * teamsData.teams.length)] ?? teamsData.teams[0];
    const randDriver = randTeam.drivers[Math.floor(Math.random() * randTeam.drivers.length)];
    return { trackId: randTrack.id, team: randTeam, driver: randDriver };
  };

  const showRandomLobbyShowcase = (): void => {
    const { trackId, team, driver } = pickRandomShowcaseTarget();
    void ensureTrackLoaded(trackId, team, driver);
  };

  const enterTimeTrialRace = async (
    weather: WeatherPreset,
    startCompound: TireCompound = 'medium'
  ): Promise<void> => {
    if (isStartingSession) return;
    isStartingSession = true;
    try {
      const ok = await ensureTrackLoaded(lobbyController.getSelectedTrack().id);
      if (!ok) return;
      lobbyController.setScreenMode('race', false);
      haptics.stopTestSequence();
      lastTimeTrialWeather = weather;
      lastTimeTrialCompound = startCompound;
      const team = lobbyController.getSelectedTeam();
      const driver = lobbyController.getSelectedDriver();
      podiumCeremony.setVisible(false);
      podiumStartedForSession = false;
      audioEngine.stopPodiumAudio();
      raceManager.setupTimeTrial(team, driver, weather, startCompound);
      applyRacingLineForTeam(team);
      syncCarPoolToRacers();
      trackVisuals.setGantryLights(0);
      trackVisuals.setTeamPitCrewStates([]);
      hud.closeAllMenus();
      hud.setTeamDisplay(team.shortName, driver.code, team.colors.primary);
      hud.setVisible(true);
      unlockAudioOnce();
      audioEngine.setActive(true);
      inputManager.resetState();
      inputManager.syncGamepadButtons();
      menuNavigator.syncButtons();
      inputManager.setInputPaused(false);
    } finally {
      isStartingSession = false;
    }
  };

  const enterQuickRace = async (
    difficulty: AiDifficulty,
    raceLaps: number,
    weather: WeatherPreset,
    ghostMode = false,
    startCompound: TireCompound = 'medium'
  ): Promise<void> => {
    if (isStartingSession) return;
    isStartingSession = true;
    try {
      const ok = await ensureTrackLoaded(lobbyController.getSelectedTrack().id);
      if (!ok) return;
      lobbyController.setScreenMode('race', false);
      haptics.stopTestSequence();
      lastQuickConfig = { difficulty, laps: raceLaps, weather, ghostMode, startCompound };
      const team = lobbyController.getSelectedTeam();
      const driver = lobbyController.getSelectedDriver();
      podiumCeremony.setVisible(false);
      podiumStartedForSession = false;
      audioEngine.stopPodiumAudio();
      raceManager.setupQuickRace(
        team,
        driver,
        difficulty,
        raceLaps,
        weather,
        ghostMode,
        startCompound
      );
      applyRacingLineForTeam(team);
      syncCarPoolToRacers();
      trackVisuals.setGantryLights(0);
      trackVisuals.setTeamPitCrewStates([]);
      hud.closeAllMenus();
      hud.setTeamDisplay(team.shortName, driver.code, team.colors.primary);
      hud.setVisible(true);
      unlockAudioOnce();
      audioEngine.setActive(true);
      inputManager.resetState();
      inputManager.syncGamepadButtons();
      menuNavigator.syncButtons();
      inputManager.setInputPaused(false);
    } finally {
      isStartingSession = false;
    }
  };

  /** Q1/Q2/Q3 녹아웃 퀄리파잉, S/M/H/I/W 타이어 전략, 4단계 피트스톱이 적용된 풀 레이스를 시작한다. */
  const enterFullRace = async (
    difficulty: AiDifficulty,
    raceLaps: number,
    startCompound: TireCompound,
    weather: WeatherPreset,
    ghostMode = false
  ): Promise<void> => {
    if (isStartingSession) return;
    isStartingSession = true;
    try {
      const ok = await ensureTrackLoaded(lobbyController.getSelectedTrack().id);
      if (!ok) return;
      lobbyController.setScreenMode('race', false);
      haptics.stopTestSequence();
      lastFullConfig = { difficulty, laps: raceLaps, startCompound, weather, ghostMode };
      const team = lobbyController.getSelectedTeam();
      const driver = lobbyController.getSelectedDriver();
      podiumCeremony.setVisible(false);
      podiumStartedForSession = false;
      audioEngine.stopPodiumAudio();
      raceManager.setupFullRace(team, driver, difficulty, raceLaps, startCompound, weather, ghostMode);
      applyRacingLineForTeam(team);
      syncCarPoolToRacers();
      trackVisuals.setGantryLights(0);
      trackVisuals.setTeamPitCrewStates([]);
      hud.closeAllMenus();
      hud.setTeamDisplay(team.shortName, driver.code, team.colors.primary);
      hud.setVisible(true);
      unlockAudioOnce();
      audioEngine.setActive(true);
      inputManager.resetState();
      inputManager.syncGamepadButtons();
      menuNavigator.syncButtons();
      inputManager.setInputPaused(false);
    } finally {
      isStartingSession = false;
    }
  };

  const returnToLobby = (): void => {
    if (netRole !== 'solo') {
      void leaveMultiplayerRoom(true);
    }
    haptics.stopTestSequence();
    hud.closeAllMenus();
    inputManager.resetState();
    inputManager.setInputPaused(true);
    audioEngine.setActive(false);
    audioEngine.stopPodiumAudio();
    podiumCeremony.setVisible(false);
    podiumStartedForSession = false;
    trackVisuals.setGantryLights(0);
    hud.setMuteButtonState(audioEngine.muted);
    hud.setVisible(false);
    lobbyController.setScreenMode('lobby');
    menuNavigator.syncButtons();
  };

  // ===== 멀티플레이 커스텀 룸 상태 및 제어 =====
  const localClientId = generateClientId();
  let currentDrivingAssist: DrivingAssistLevel = initialDrivingAssist;
  let netRole: NetRole = 'solo';
  let roomClient: RoomClient | null = null;
  let hostAuthority: HostAuthority | null = null;
  const guestInterpolator = new GuestInterpolator(65);
  let guestHostPeerId = '';
  let guestReady = false;
  let guestInputSeq = 0;
  let guestInputAccumSec = 0;
  let guestLastSentSteer = 0;
  let guestLastSentThrottle = 0;
  let guestLastSentBrake = 0;
  let guestPendingPitToggle = false;
  let guestPendingPitRequested: boolean | null = null;
  let guestPitSyncHoldSec = 0;
  let guestPendingNextCompound: TireCompound | null = null;
  let guestPendingReset = false;
  let guestPendingQualiLaunch = false;
  let guestPendingQualiTireSetId: string | null = null;
  let guestPendingQualiSkipVoteToggle = false;
  let guestPendingRestartVote: 'propose' | 'yes' | 'no' | null = null;
  let guestAutoGear = true;
  let latestLobbyState: RoomLobbyState | null = null;
  let hostPendingBroadcastDt = 0;
  let hostForceMetaBroadcast = false;
  let lastProcessedStartId = -1;
  let guestHelloRetryTimer: number | null = null;
  let isRaceReadyForGuest = false;
  let pendingGuestMeta: RaceMetaSnapshot | null = null;

  const stopGuestHelloRetry = (): void => {
    if (guestHelloRetryTimer !== null) {
      window.clearInterval(guestHelloRetryTimer);
      guestHelloRetryTimer = null;
    }
  };

  const leaveMultiplayerRoom = async (notifyHostClose = true): Promise<void> => {
    stopGuestHelloRetry();
    if (hostAuthority) {
      hostAuthority.dispose(notifyHostClose);
      hostAuthority = null;
    }
    if (roomClient) {
      const clientToClose = roomClient;
      roomClient = null;
      await clientToClose.leave();
    }
    netRole = 'solo';
    hud?.setMultiplayerRole('solo');
    guestHostPeerId = '';
    guestReady = false;
    guestInputAccumSec = 0;
    guestLastSentSteer = 0;
    guestLastSentThrottle = 0;
    guestLastSentBrake = 0;
    isRaceReadyForGuest = false;
    pendingGuestMeta = null;
    guestInterpolator.reset();
    latestLobbyState = null;
    guestPendingPitToggle = false;
    guestPendingPitRequested = null;
    guestPitSyncHoldSec = 0;
    guestPendingNextCompound = null;
    guestPendingReset = false;
    guestPendingQualiLaunch = false;
    guestPendingQualiTireSetId = null;
    guestPendingQualiSkipVoteToggle = false;
    guestPendingRestartVote = null;
    lastProcessedStartId = -1;
    hud?.updateRestartVoteBanner(null, localClientId);
    lobbyController?.renderMultiRoomState('solo', '', null, '', '');
  };

  const enterMultiplayerRace = async (
    packet: RaceStartPacket,
    isGuest: boolean
  ): Promise<void> => {
    if (isStartingSession) return;
    isStartingSession = true;
    isRaceReadyForGuest = false;
    try {
      stopGuestHelloRetry();
      const ok = await ensureTrackLoaded(packet.settings.trackId);
      if (!ok) return;
      lobbyController.setScreenMode('race', false);
      haptics.stopTestSequence();
      podiumCeremony.setVisible(false);
      podiumStartedForSession = false;
      audioEngine.stopPodiumAudio();
      guestInterpolator.reset();
      guestInputSeq = 0;
      guestInputAccumSec = 0;
      guestLastSentSteer = 0;
      guestLastSentThrottle = 0;
      guestLastSentBrake = 0;
      guestPendingPitToggle = false;
      guestPendingPitRequested = null;
      guestPitSyncHoldSec = 0;
      guestPendingNextCompound = null;
      guestPendingReset = false;
      guestPendingQualiLaunch = false;
      guestPendingQualiTireSetId = null;
      guestPendingQualiSkipVoteToggle = false;
      guestPendingRestartVote = null;
      lastProcessedStartId = packet.startId;
      guestAutoGear = true;
      hostPendingBroadcastDt = 0;
      hostForceMetaBroadcast = true;
      hud.setMultiplayerRole(isGuest ? 'guest' : 'host');
      hud.updateRestartVoteBanner(null, localClientId);

      const selfPeerId = roomClient?.getSelfPeerId() ?? '';
      const selfAssign = isGuest
        ? packet.assignments.find((a) => a.clientId === localClientId) ??
          packet.assignments.find((a) => a.peerId === selfPeerId) ??
          packet.assignments[0]
        : packet.assignments.find((a) => a.isHost) ?? packet.assignments[0];
      const localRacerId = selfAssign?.racerId ?? 'player';

      raceManager.startMultiplayerRace(packet, localRacerId, isGuest);
      if (isGuest) {
        isRaceReadyForGuest = true;
        if (pendingGuestMeta) {
          raceManager.applyGuestRaceMeta(pendingGuestMeta);
          hud.updateRestartVoteBanner(pendingGuestMeta.restartVote ?? null, localClientId);
          pendingGuestMeta = null;
        }
      }
      applyRacingLineForTeam(raceManager.player.team);
      syncCarPoolToRacers();
      trackVisuals.setGantryLights(0);
      trackVisuals.setTeamPitCrewStates([]);
      hud.closeAllMenus();
      hud.setTeamDisplay(
        raceManager.player.team.shortName,
        raceManager.player.driver.code,
        raceManager.player.team.colors.primary
      );
      hud.setVisible(true);
      unlockAudioOnce();
      audioEngine.setActive(true);
      inputManager.resetState();
      inputManager.syncGamepadButtons();
      menuNavigator.syncButtons();
      inputManager.setInputPaused(false);
    } finally {
      isStartingSession = false;
    }
  };

  const createMultiplayerRoom = async (
    profile: PlayerProfile,
    settings: RoomRaceSettings
  ): Promise<void> => {
    await leaveMultiplayerRoom(false);
    const code = generateRoomCode();
    netRole = 'host';
    hud.setMultiplayerRole('host');
    lobbyController.renderMultiRoomState('host', code, null, localClientId, '방 생성 중...');

    const client = new RoomClient(code, {
      onPeerJoin: (peerId) => {
        hostAuthority?.handlePeerJoin(peerId);
      },
      onPeerLeave: (peerId) => {
        hostAuthority?.handlePeerLeave(peerId);
      },
      onGuestHello: (packet, peerId) => {
        hostAuthority?.handleGuestHello(peerId, packet);
      },
      onGuestInput: (packet, peerId) => {
        hostAuthority?.handleGuestInput(peerId, packet);
      },
      onError: (msg) => {
        lobbyController.showToast(`네트워크 알림: ${msg}`);
      },
    });
    roomClient = client;

    try {
      const selfPeerId = await client.waitReady();
      if (roomClient !== client) return;
      hostAuthority = new HostAuthority(
        client,
        selfPeerId,
        localClientId,
        teamsData.teams,
        profile,
        settings,
        (state) => {
          latestLobbyState = state;
          const guestCount = Math.max(0, state.participants.length - 1);
          lobbyController.renderMultiRoomState(
            'host',
            code,
            state,
            localClientId,
            guestCount > 0 ? `게스트 ${guestCount}명 연결됨` : '친구 초대 대기 중'
          );
        },
        (_clientId, racerId) => {
          if (racerId) {
            raceManager.convertRemotePlayerToAi(racerId);
          }
        },
        (_clientId, racerId) => {
          raceManager.restoreRemotePlayerFromAi(racerId);
        },
        () => {
          const label = raceManager.phase === 'QUALIFYING' ? '퀄리파잉 재시작' : '레이스 재시작';
          podiumCeremony.setVisible(false);
          podiumStartedForSession = false;
          audioEngine.stopPodiumAudio();
          hud.updateRestartVoteBanner(null, localClientId);
          if (raceManager.phase === 'QUALIFYING') {
            raceManager.restartCurrentQualifying();
            raceManager.pushExternalAlert({ text: `${label} 실행됨!`, tone: 'drs', ttl: 3.0 });
          } else if (raceManager.phase === 'QUALI_RESULTS') {
            const startPacket = hostAuthority?.buildAndBroadcastRaceStart();
            if (startPacket) {
              void enterMultiplayerRace(startPacket, false);
            }
            return;
          } else {
            raceManager.startMainRace();
            raceManager.pushExternalAlert({ text: `${label} 실행됨!`, tone: 'drs', ttl: 3.0 });
          }
          syncCarPoolToRacers();
          trackVisuals.setGantryLights(0);
          trackVisuals.setTeamPitCrewStates([]);
          hud.closeAllMenus();
          audioEngine.setActive(true);
          inputManager.resetState();
          inputManager.syncGamepadButtons();
          menuNavigator.syncButtons();
          inputManager.setInputPaused(false);
          hostForceMetaBroadcast = true;
        },
        (text, tone) => {
          raceManager.pushExternalAlert({ text, tone, ttl: 3.6 });
          hostForceMetaBroadcast = true;
        }
      );
      latestLobbyState = hostAuthority.getLobbyState();
      lobbyController.renderMultiRoomState(
        'host',
        code,
        latestLobbyState,
        localClientId,
        '친구 초대 대기 중'
      );
      lobbyController.showToast(`방 생성 완료! 코드: ${code}`);
    } catch {
      await leaveMultiplayerRoom(false);
      lobbyController.showToast('방을 생성하지 못했습니다. 네트워크 상태를 확인해 주세요.');
    }
  };

  const joinMultiplayerRoom = async (
    roomCode: string,
    _profile: PlayerProfile
  ): Promise<void> => {
    await leaveMultiplayerRoom(false);
    netRole = 'guest';
    hud.setMultiplayerRole('guest');
    guestInputAccumSec = 0;
    guestLastSentSteer = 0;
    guestLastSentThrottle = 0;
    guestLastSentBrake = 0;
    guestHostPeerId = '';
    isRaceReadyForGuest = false;
    pendingGuestMeta = null;
    lobbyController.renderMultiRoomState('guest', roomCode, null, localClientId, '방장 찾는 중...');

    const sendHello = (): void => {
      if (!roomClient || netRole !== 'guest') return;
      const latestProfile = lobbyController.getMultiProfile();
      roomClient.sendGuestHello(
        {
          clientId: localClientId,
          fullName: latestProfile.fullName,
          shortCode: latestProfile.shortCode,
          teamId: latestProfile.teamId,
          driverIndex: latestProfile.driverIndex,
          startCompound: latestProfile.startCompound,
          ready: guestReady,
        },
        guestHostPeerId || undefined
      );
    };

    const client = new RoomClient(roomCode, {
      onPeerJoin: () => {
        sendHello();
      },
      onPeerLeave: (peerId) => {
        if (guestHostPeerId && peerId === guestHostPeerId) {
          lobbyController.showToast('방장과의 연결이 끊어졌습니다.');
          if (lobbyController.getScreenMode() === 'race') {
            returnToLobby();
          } else {
            void leaveMultiplayerRoom(false);
          }
        }
      },
      onLobbyState: (state, fromPeerId) => {
        guestHostPeerId = state.hostPeerId || fromPeerId;
        latestLobbyState = state;
        stopGuestHelloRetry();
        if (lobbyController.getScreenMode() !== 'race') {
          lobbyController.renderMultiRoomState(
            'guest',
            state.roomCode,
            state,
            localClientId,
            state.status === 'RACING' ? '레이스 진행 중' : '방장 연결됨'
          );
        }
      },
      onRaceStart: (packet, fromPeerId) => {
        if (!guestHostPeerId) guestHostPeerId = fromPeerId;
        if (
          lobbyController.getScreenMode() === 'race' &&
          isRaceReadyForGuest &&
          packet.startId === lastProcessedStartId
        ) {
          return;
        }
        lastProcessedStartId = packet.startId;
        void enterMultiplayerRace(packet, true);
      },
      onPoseSnapshot: (snap) => {
        guestInterpolator.pushSnapshot(snap);
      },
      onRaceMeta: (meta) => {
        if (!isRaceReadyForGuest) {
          pendingGuestMeta = meta;
          return;
        }
        raceManager.applyGuestRaceMeta(meta, guestPitSyncHoldSec > 0);
        hud.updateRestartVoteBanner(meta.restartVote ?? null, localClientId);
      },
      onRaceEvent: (ev) => {
        if (ev.type === 'sfx') {
          raceManager.pushExternalSfxEvent(ev.event);
        } else if (ev.type === 'alert') {
          raceManager.pushExternalAlert(ev.alert);
        } else if (ev.type === 'restart_executed') {
          podiumCeremony.setVisible(false);
          podiumStartedForSession = false;
          audioEngine.stopPodiumAudio();
          guestInterpolator.reset();
          trackVisuals.setGantryLights(0);
          trackVisuals.setTeamPitCrewStates([]);
          hud.closeAllMenus();
          hud.updateRestartVoteBanner(null, localClientId);
          audioEngine.setActive(true);
          inputManager.resetState();
          inputManager.syncGamepadButtons();
          menuNavigator.syncButtons();
          inputManager.setInputPaused(false);
        } else if (ev.type === 'return_to_lobby') {
          lobbyController.showToast(ev.reason);
          if (lobbyController.getScreenMode() === 'race') {
            haptics.stopTestSequence();
            hud.closeAllMenus();
            inputManager.resetState();
            inputManager.setInputPaused(true);
            audioEngine.setActive(false);
            audioEngine.stopPodiumAudio();
            podiumCeremony.setVisible(false);
            podiumStartedForSession = false;
            hud.setVisible(false);
            lobbyController.setScreenMode('multi');
          }
        } else if (ev.type === 'host_closing') {
          lobbyController.showToast(ev.reason);
          if (lobbyController.getScreenMode() === 'race') {
            returnToLobby();
          } else {
            void leaveMultiplayerRoom(false);
          }
        }
      },
      onError: (msg) => {
        lobbyController.showToast(`네트워크 알림: ${msg}`);
      },
    });
    roomClient = client;

    try {
      await client.waitReady();
      if (roomClient !== client) return;
      sendHello();
      // 초기 시그널링 지연 시 방장 응답이 올 때까지 2초마다 헬로 재전송
      guestHelloRetryTimer = window.setInterval(() => {
        if (!guestHostPeerId && netRole === 'guest') {
          sendHello();
        } else {
          stopGuestHelloRetry();
        }
      }, 2000);
    } catch {
      await leaveMultiplayerRoom(false);
      lobbyController.showToast('방 입장에 실패했습니다. 코드를 다시 확인해 주세요.');
    }
  };

  const hud = new HudController(
    trackSpline,
    defaultTeam.shortName,
    initialBindings,
    initialGamepadSettings,
    initialDrivingAssist,
    audioEngine.getVolumes(),
    {
      onToggleCamera: () => {
        unlockAudioOnce();
        cameraController.cycleMode();
      },
      onToggleLine: () => {
        unlockAudioOnce();
        toggleBrakingLine();
      },
      onToggleGearMode: () => {
        unlockAudioOnce();
        if (netRole === 'guest') {
          guestAutoGear = !guestAutoGear;
          raceManager.player.physics.state.autoGear = guestAutoGear;
          return;
        }
        const st = raceManager.player.physics.state;
        st.autoGear = !st.autoGear;
      },
      onToggleMute: () => {
        unlockAudioOnce();
        const muted = audioEngine.toggleMute();
        hud.setMuteButtonState(muted);
      },
      onReset: () => {
        unlockAudioOnce();
        if (netRole === 'guest') {
          guestPendingReset = true;
          return;
        }
        raceManager.resetPlayerToTrack();
      },
      onRestartSession: () => {
        unlockAudioOnce();
        if (netRole === 'guest') {
          guestPendingRestartVote = 'propose';
          return;
        }
        if (netRole === 'host' && hostAuthority) {
          const label = raceManager.phase === 'QUALIFYING' ? '퀄리파잉 재시작' : '레이스 재시작';
          hostAuthority.handleRestartVote(localClientId, 'propose', label);
          hud.updateRestartVoteBanner(hostAuthority.getRestartVoteSnapshot(), localClientId);
          hostForceMetaBroadcast = true;
          return;
        }
        if (raceManager.mode === 'TIME_TRIAL') {
          void enterTimeTrialRace(lastTimeTrialWeather, lastTimeTrialCompound);
        } else if (raceManager.phase === 'QUALIFYING') {
          if (raceManager.mode === 'FULL_RACE') {
            void enterFullRace(
              lastFullConfig.difficulty,
              lastFullConfig.laps,
              lastFullConfig.startCompound,
              lastFullConfig.weather,
              lastFullConfig.ghostMode
            );
          } else {
            void enterQuickRace(
              lastQuickConfig.difficulty,
              lastQuickConfig.laps,
              lastQuickConfig.weather,
              lastQuickConfig.ghostMode,
              lastQuickConfig.startCompound
            );
          }
        } else {
          // 퀵/풀 레이스 본 레이스 진행 중일 때는 그리드 출발부터 즉시 재시작
          podiumCeremony.setVisible(false);
          podiumStartedForSession = false;
          audioEngine.stopPodiumAudio();
          raceManager.startMainRace();
          syncCarPoolToRacers();
          trackVisuals.setGantryLights(0);
          trackVisuals.setTeamPitCrewStates([]);
          hud.closeAllMenus();
          audioEngine.setActive(true);
          inputManager.resetState();
          inputManager.syncGamepadButtons();
          menuNavigator.syncButtons();
          inputManager.setInputPaused(false);
        }
      },
      onReturnToLobby: returnToLobby,
      onSkipQualifying: () => {
        unlockAudioOnce();
        if (netRole === 'guest') {
          guestPendingQualiSkipVoteToggle = true;
          return;
        }
        if (netRole === 'host') {
          const res = raceManager.toggleQualiSkipVote(raceManager.player.id);
          hostForceMetaBroadcast = true;
          if (res.triggered) {
            haptics.stopTestSequence();
            inputManager.setInputPaused(true);
            audioEngine.setActive(false);
            menuNavigator.syncButtons();
          }
          return;
        }
        haptics.stopTestSequence();
        raceManager.skipQualifying();
        inputManager.setInputPaused(true);
        audioEngine.setActive(false);
        menuNavigator.syncButtons();
      },
      onVoteRestart: (vote) => {
        unlockAudioOnce();
        if (netRole === 'guest') {
          guestPendingRestartVote = vote;
          return;
        }
        if (netRole === 'host' && hostAuthority) {
          const label = raceManager.phase === 'QUALIFYING' ? '퀄리파잉 재시작' : '레이스 재시작';
          hostAuthority.handleRestartVote(localClientId, vote, label);
          hud.updateRestartVoteBanner(hostAuthority.getRestartVoteSnapshot(), localClientId);
          hostForceMetaBroadcast = true;
        }
      },
      onStartMainRace: () => {
        unlockAudioOnce();
        if (netRole === 'guest') return;
        haptics.stopTestSequence();
        raceManager.proceedFromQualiResults();
        syncCarPoolToRacers();
        if (netRole === 'host') {
          hostForceMetaBroadcast = true;
        }
        hud.closeAllMenus();
        audioEngine.setActive(true);
        inputManager.resetState();
        inputManager.syncGamepadButtons();
        menuNavigator.syncButtons();
        inputManager.setInputPaused(false);
      },
      onReplayQuickRace: () => {
        if (netRole === 'guest') return;
        if (netRole === 'host' && hostAuthority) {
          const startPacket = hostAuthority.buildAndBroadcastRaceStart();
          void enterMultiplayerRace(startPacket, false);
          return;
        }
        if (raceManager.mode === 'FULL_RACE') {
          void enterFullRace(
            lastFullConfig.difficulty,
            lastFullConfig.laps,
            lastFullConfig.startCompound,
            lastFullConfig.weather,
            lastFullConfig.ghostMode
          );
        } else {
          void enterQuickRace(
            lastQuickConfig.difficulty,
            lastQuickConfig.laps,
            lastQuickConfig.weather,
            lastQuickConfig.ghostMode
          );
        }
      },
      onTogglePitRequest: () => {
        unlockAudioOnce();
        const requested = raceManager.togglePlayerPitRequest();
        if (netRole === 'guest') {
          guestPendingPitRequested = requested;
          guestPitSyncHoldSec = 0.45;
        }
      },
      onSelectNextPitCompound: (compound) => {
        unlockAudioOnce();
        raceManager.setPlayerNextCompound(compound);
        if (netRole === 'guest') {
          guestPendingNextCompound = raceManager.player.pit.nextCompound;
          guestPitSyncHoldSec = 0.45;
        }
      },
      onSelectPitStrategy: (choice) => {
        unlockAudioOnce();
        const applied = raceManager.selectPlayerStrategy(choice);
        if (applied && netRole === 'guest') {
          guestPendingPitRequested = raceManager.player.pit.requested;
          guestPendingNextCompound = raceManager.player.pit.nextCompound;
          guestPitSyncHoldSec = 0.45;
        }
      },
      onSpectateCycle: (dir) => {
        unlockAudioOnce();
        raceManager.cycleSpectateTarget(dir);
      },
      onFinishToPodium: () => {
        unlockAudioOnce();
        if (netRole === 'guest') return;
        haptics.stop();
        raceManager.finishRaceToPodium();
        if (netRole === 'host') {
          hostForceMetaBroadcast = true;
        }
        inputManager.setInputPaused(true);
        audioEngine.setActive(false);
        menuNavigator.syncButtons();
      },
      onOpenResultsFromPodium: () => {
        unlockAudioOnce();
        if (netRole === 'guest') return;
        raceManager.openRaceResultsFromPodium();
        if (netRole === 'host') {
          hostForceMetaBroadcast = true;
        }
        menuNavigator.syncButtons();
      },
      onReopenPodium: () => {
        unlockAudioOnce();
        raceManager.reopenPodiumFromResults();
        menuNavigator.syncButtons();
      },
      onQualiSelectTireSet: (setId) => {
        unlockAudioOnce();
        if (netRole === 'guest') {
          guestPendingQualiTireSetId = setId;
          return;
        }
        if (raceManager.selectPlayerQualiTireSet(setId) && netRole === 'host') {
          hostForceMetaBroadcast = true;
        }
      },
      onQualiSetTimeScale: (scale) => {
        unlockAudioOnce();
        if (netRole !== 'solo') return;
        raceManager.setQualiTimeScale(scale);
      },
      onQualiLaunchFromGarage: () => {
        unlockAudioOnce();
        if (netRole === 'guest') {
          guestPendingQualiLaunch = true;
          return;
        }
        if (raceManager.launchPlayerFromGarage() && netRole === 'host') {
          hostForceMetaBroadcast = true;
        }
      },
      onBindingsChanged: (nextBindings) => {
        inputManager.setBindings(nextBindings);
      },
      onGamepadSettingsChanged: (nextSettings) => {
        inputManager.setGamepadSettings(nextSettings);
        haptics.setSettings(nextSettings);
      },
      onDrivingAssistChanged: (level) => {
        currentDrivingAssist = level;
        inputManager.setDrivingAssist(level);
        raceManager.setDrivingAssist(level);
      },
      onAudioVolumesChanged: (volumes) => {
        audioEngine.setVolumes(volumes);
      },
      onTestAudio: () => {
        unlockAudioOnce();
        audioEngine.playTestTone();
      },
      onTestRadioAudio: () => {
        unlockAudioOnce();
        audioEngine.playRadioTest();
      },
      onTestRumble: () => {
        haptics.startOrToggleTestSequence((label) => hud.setRumbleTestLabel(label));
      },
      onPauseStateChanged: (paused) => {
        if (!hud.isSettingsOpen()) {
          haptics.stopTestSequence();
        }
        if (paused) {
          menuNavigator?.syncButtons();
        } else {
          inputManager.syncGamepadButtons();
        }
        if (lobbyController.getScreenMode() === 'race') {
          const blockingModal =
            raceManager.phase === 'QUALI_RESULTS' ||
            raceManager.phase === 'PODIUM' ||
            raceManager.phase === 'RACE_RESULTS';
          const shouldPause = paused || blockingModal;
          inputManager.resetState();
          inputManager.setInputPaused(shouldPause);
          audioEngine.setActive(!shouldPause);
        }
      },
      isSettingsShortcutAllowed: () =>
        lobbyController.getScreenMode() === 'race' &&
        raceManager.phase !== 'QUALI_RESULTS' &&
        raceManager.phase !== 'PODIUM' &&
        raceManager.phase !== 'RACE_RESULTS',
    }
  );
  hud.setMuteButtonState(audioEngine.muted);
  hud.setVisible(false);

  lobbyController = new LobbyController(teamsData.teams, TRACK_CATALOG, savedTrackId, {
    onSelectionChanged: (team, driver) => {
      applyPreviewCar(team, driver);
    },
    onTrackChanged: (trackId) => {
      const m = lobbyController.getScreenMode();
      if (m === 'solo' || m === 'setup') {
        void ensureTrackLoaded(
          trackId,
          lobbyController.getSelectedTeam(),
          lobbyController.getSelectedDriver()
        );
      }
    },
    onScreenModeChanged: (mode) => {
      if (mode === 'lobby') {
        showRandomLobbyShowcase();
      } else if (mode === 'garage') {
        applyPreviewCar(lobbyController.getSelectedTeam(), lobbyController.getSelectedDriver());
      } else if (mode === 'solo' || mode === 'setup') {
        void ensureTrackLoaded(
          lobbyController.getSelectedTrack().id,
          lobbyController.getSelectedTeam(),
          lobbyController.getSelectedDriver()
        );
      }
      menuNavigator?.syncButtons();
    },
    onStartTimeTrial: (weather, startCompound) => {
      void enterTimeTrialRace(weather, startCompound);
    },
    onStartQuickRace: (diff, laps, weather, ghostMode, startCompound) => {
      void enterQuickRace(diff, laps, weather, ghostMode, startCompound);
    },
    onStartFullRace: (diff, laps, startCompound, weather, ghostMode) => {
      void enterFullRace(diff, laps, startCompound, weather, ghostMode);
    },
    onOpenSettings: () => hud.openSettings(),
    isSettingsOpen: () => hud.isSettingsOpen(),
    onMultiCreateRoom: (profile, settings) => {
      void createMultiplayerRoom(profile, settings);
    },
    onMultiJoinRoom: (roomCode, profile) => {
      void joinMultiplayerRoom(roomCode, profile);
    },
    onMultiLeaveRoom: () => {
      void leaveMultiplayerRoom(true);
    },
    onMultiProfileChanged: (profile) => {
      if (netRole === 'host' && hostAuthority) {
        hostAuthority.updateHostProfile(profile);
      } else if (netRole === 'guest' && roomClient) {
        roomClient.sendGuestHello(
          {
            clientId: localClientId,
            fullName: profile.fullName,
            shortCode: profile.shortCode,
            teamId: profile.teamId,
            driverIndex: profile.driverIndex,
            startCompound: profile.startCompound,
            ready: guestReady,
          },
          guestHostPeerId || undefined
        );
      }
    },
    onMultiSettingsChanged: (patch) => {
      if (netRole === 'host' && hostAuthority) {
        hostAuthority.updateSettings(patch);
      }
    },
    onMultiToggleReady: (ready) => {
      guestReady = ready;
      if (netRole === 'guest' && roomClient) {
        const profile = lobbyController.getMultiProfile();
        roomClient.sendGuestHello(
          {
            clientId: localClientId,
            fullName: profile.fullName,
            shortCode: profile.shortCode,
            teamId: profile.teamId,
            driverIndex: profile.driverIndex,
            startCompound: profile.startCompound,
            ready: guestReady,
          },
          guestHostPeerId || undefined
        );
      }
    },
    onMultiStartRace: () => {
      if (netRole === 'host' && hostAuthority) {
        const startPacket = hostAuthority.buildAndBroadcastRaceStart();
        void enterMultiplayerRace(startPacket, false);
      }
    },
  });

  menuNavigator = new GamepadMenuNavigator({
    isMenuActive: () =>
      lobbyController.getScreenMode() !== 'race' ||
      hud.isAnyMenuOpen() ||
      raceManager.phase === 'QUALI_RESULTS' ||
      raceManager.phase === 'PODIUM' ||
      raceManager.phase === 'RACE_RESULTS',
    isCapturingGamepad: () => hud.isCapturingGamepad(),
    onBack: () => {
      if (hud.handleBackAction()) {
        return;
      }
      const mode = lobbyController.getScreenMode();
      if (mode === 'setup') {
        lobbyController.setScreenMode('solo');
        menuNavigator.syncButtons();
      } else if (mode === 'solo' || mode === 'garage') {
        lobbyController.setScreenMode('lobby');
        menuNavigator.syncButtons();
      }
    },
    onSettingsTabCycle: (dir) => {
      hud.cycleSettingsTab(dir);
    },
    onPauseToggle: () => {
      if (hud.isPauseMenuOpen()) {
        hud.togglePauseMenu();
      }
    },
    onGamepadActivity: unlockAudioOnce,
  });

  // 초기 컨트롤러 연결 상태 반영 및 실시간 연결/해제 알림 리스너 등록
  hud.updateGamepadStatus(
    inputManager.isGamepadConnected(),
    inputManager.getConnectedGamepadName(),
    inputManager.isConnectedGamepadSwitchMode()
  );
  inputManager.onGamepadConnectionChange((connected, name) => {
    hud.updateGamepadStatus(connected, name, inputManager.isConnectedGamepadSwitchMode());
    if (connected) {
      hud.showGamepadToast(`컨트롤러 연결됨 · ${name ?? 'Standard Gamepad'}`, true);
      inputManager.syncGamepadButtons();
      menuNavigator.syncButtons();
    } else {
      haptics.stopTestSequence();
      hud.showGamepadToast('컨트롤러 연결 해제됨 · 키보드 모드로 전환', false);
    }
  });

  const initCar = pickRandomShowcaseTarget();
  applyPreviewCar(initCar.team, initCar.driver);

  const minSizeOverlayEl = document.getElementById('min-size-overlay')!;
  const minSizeCurrentEl = document.getElementById('min-size-current')!;
  const MIN_VIEWPORT_WIDTH = 960;
  const MIN_VIEWPORT_HEIGHT = 560;
  const UI_REF_WIDTH = 1440;
  const UI_REF_HEIGHT = 840;
  let viewportTooSmall = false;

  /** 현재 창 크기에 비례해 UI 스케일과 논리 뷰포트를 갱신하고, 최소 크기 미만 시 가드 오버레이와 일시정지를 적용한다. */
  const updateViewportAndUiScale = (): void => {
    const rawW = window.innerWidth;
    const rawH = window.innerHeight;
    const effW = Math.max(MIN_VIEWPORT_WIDTH, rawW);
    const effH = Math.max(MIN_VIEWPORT_HEIGHT, rawH);
    const scale = Math.max(
      0.667,
      Math.min(1.35, Math.min(effW / UI_REF_WIDTH, effH / UI_REF_HEIGHT))
    );

    const rootStyle = document.documentElement.style;
    rootStyle.setProperty('--ui-scale', scale.toFixed(4));
    rootStyle.setProperty('--ui-vw', `${(effW / scale).toFixed(2)}px`);
    rootStyle.setProperty('--ui-vh', `${(effH / scale).toFixed(2)}px`);

    camera.aspect = rawW / Math.max(1, rawH);
    camera.updateProjectionMatrix();
    renderer.setSize(rawW, rawH);

    const tooSmall = rawW < MIN_VIEWPORT_WIDTH || rawH < MIN_VIEWPORT_HEIGHT;
    minSizeOverlayEl.classList.toggle('hidden', !tooSmall);
    if (tooSmall) {
      minSizeCurrentEl.textContent = `현재 크기: ${rawW} × ${rawH} (최소 ${MIN_VIEWPORT_WIDTH} × ${MIN_VIEWPORT_HEIGHT})`;
    }

    if (tooSmall !== viewportTooSmall) {
      viewportTooSmall = tooSmall;
      if (lobbyController.getScreenMode() === 'race') {
        const blockingModal =
          raceManager.phase === 'QUALI_RESULTS' || raceManager.phase === 'RACE_RESULTS';
        const shouldPause = tooSmall || hud.isAnyMenuOpen() || blockingModal;
        inputManager.resetState();
        inputManager.setInputPaused(shouldPause);
        audioEngine.setActive(!shouldPause);
      }
      if (tooSmall) {
        haptics.stop();
      }
    }
  };

  updateViewportAndUiScale();
  window.addEventListener('resize', updateViewportAndUiScale);

  // 4. 고정 타임스텝 시뮬레이션 + 렌더링 루프
  let frameRenderCounter = 0;
  let menuOrbitAngle = 0.65;
  let garageCameraElapsed = 0;
  let prevSessionPhase = raceManager.phase;
  let prevLightsCount = raceManager.lightsCount;

  // 로비·메뉴·일시정지 상태에서 테스트 시퀀스가 실행 중이면 중단하지 않고 재생을 이어간다.
  const stepIdleHaptics = (dt: number): void => {
    if (haptics.isTestSequenceActive()) {
      if (!hud.isSettingsOpen()) {
        haptics.stopTestSequence();
      } else {
        haptics.updateTestSequence(dt);
      }
    } else {
      haptics.stop();
    }
  };

  const loop = new GameLoop(
    (dt) => {
      inputManager.pollConnectionStatus();
      envVisuals.update(dt);

      if (viewportTooSmall) {
        haptics.stop();
        return;
      }

      // 설정 모달에서 패드 버튼 또는 아날로그 트리거 캘리브레이션 입력 대기 중일 때 감지
      if (hud.isCapturingGamepad()) {
        const triggerRole = hud.getCapturingTriggerRole();
        if (triggerRole) {
          const baseline = hud.getCapturingTriggerBaseline();
          if (baseline) {
            const capturedTrigger = inputManager.pollRawTriggerCapture(baseline);
            if (capturedTrigger) {
              hud.handleCapturedTrigger(capturedTrigger);
              menuNavigator.syncButtons();
              inputManager.syncGamepadButtons();
            }
          }
        } else {
          const capturedBtn = inputManager.pollRawGamepadButtonPress(hud.getCapturingBaseline());
          if (capturedBtn !== null) {
            hud.handleCapturedGamepadButton(capturedBtn);
            menuNavigator.syncButtons();
            inputManager.syncGamepadButtons();
          }
        }
        return;
      }

      const mode = lobbyController.getScreenMode();
      if (mode !== 'race') {
        menuOrbitAngle = (menuOrbitAngle + dt * 0.34) % (Math.PI * 2);
        stepIdleHaptics(dt);
        menuNavigator.update(dt);
        return;
      }

      if (
        raceManager.phase === 'QUALI_RESULTS' ||
        raceManager.phase === 'PODIUM' ||
        raceManager.phase === 'RACE_RESULTS'
      ) {
        if (netRole === 'host' && hostAuthority) {
          hostAuthority.consumeRemoteCommands();
          hostPendingBroadcastDt += dt;
        }
        if (netRole === 'guest' && roomClient && guestPendingRestartVote !== null) {
          guestInputSeq++;
          roomClient.sendGuestInput(
            {
              clientId: localClientId,
              seq: guestInputSeq,
              steer: 0,
              throttle: 0,
              brake: 0,
              shiftUp: false,
              shiftDown: false,
              autoGear: guestAutoGear,
              drivingAssist: currentDrivingAssist,
              pitToggle: false,
              pitRequestedOverride: null,
              nextCompound: null,
              resetPressed: false,
              qteDirection: null,
              qteActionPressed: false,
              qualiLaunch: false,
              qualiTireSetId: null,
              qualiSkipVoteToggle: false,
              restartVote: guestPendingRestartVote,
            },
            guestHostPeerId || undefined
          );
          guestPendingRestartVote = null;
        }
        inputManager.setInputPaused(true);
        audioEngine.setActive(false);
        stepIdleHaptics(dt);
        menuNavigator.update(dt);
        return;
      }

      // ESC/Start 일시정지 메뉴 또는 조작 설정이 열려 있는 동안 솔로 모드는 물리 정지, 멀티플레이는 온라인 유지
      const menuOpen = hud.isAnyMenuOpen();
      if (menuOpen && netRole === 'solo') {
        stepIdleHaptics(dt);
        menuNavigator.update(dt);
        return;
      }

      const rawInput = menuOpen
        ? {
            steer: 0,
            throttle: 0,
            brake: 0,
            shiftUpPressed: false,
            shiftDownPressed: false,
            cameraTogglePressed: false,
            lineTogglePressed: false,
            gearModeTogglePressed: false,
            resetPressed: false,
            pausePressed: false,
            activeDevice: lastDevice,
            anyInputTriggered: false,
          }
        : inputManager.poll(dt, raceManager.player.physics.state.speedMps);
      const input = rawInput;
      lastDevice = input.activeDevice;
      if (menuOpen) {
        stepIdleHaptics(dt);
        menuNavigator.update(dt);
      }

      if (input.anyInputTriggered) {
        unlockAudioOnce();
      }
      if (input.pausePressed) {
        hud.togglePauseMenu();
        haptics.stop();
        menuNavigator.syncButtons();
        if (netRole === 'solo') return;
      }
      if (input.cameraTogglePressed) {
        cameraController.cycleMode();
      }
      if (input.lineTogglePressed) {
        toggleBrakingLine();
      }
      const allowPitShortcuts =
        raceManager.phase === 'RACING' && !raceManager.player.pit.qte.active;
      if (allowPitShortcuts && input.pitTirePressed) {
        raceManager.cyclePlayerNextCompound();
        if (netRole === 'guest') {
          guestPendingNextCompound = raceManager.player.pit.nextCompound;
          guestPitSyncHoldSec = 0.45;
        }
      }
      if (allowPitShortcuts && input.pitBoxPressed) {
        const requested = raceManager.togglePlayerPitRequest();
        if (netRole === 'guest') {
          guestPendingPitRequested = requested;
          guestPitSyncHoldSec = 0.45;
        }
      }
      if (allowPitShortcuts && input.strategy1Pressed) {
        const applied = raceManager.selectPlayerStrategy(1);
        if (applied && netRole === 'guest') {
          guestPendingPitRequested = raceManager.player.pit.requested;
          guestPendingNextCompound = raceManager.player.pit.nextCompound;
          guestPitSyncHoldSec = 0.45;
        }
      }
      if (allowPitShortcuts && input.strategy2Pressed) {
        const applied = raceManager.selectPlayerStrategy(2);
        if (applied && netRole === 'guest') {
          guestPendingPitRequested = raceManager.player.pit.requested;
          guestPendingNextCompound = raceManager.player.pit.nextCompound;
          guestPitSyncHoldSec = 0.45;
        }
      }
      if (input.resetPressed && netRole === 'guest') {
        guestPendingReset = true;
      }
      if (input.gearModeTogglePressed && netRole === 'guest') {
        guestAutoGear = !guestAutoGear;
        raceManager.player.physics.state.autoGear = guestAutoGear;
      }

      if (netRole === 'guest') {
        if (guestPitSyncHoldSec > 0) {
          guestPitSyncHoldSec = Math.max(0, guestPitSyncHoldSec - dt);
        }
        // 게스트 로컬 팀 라디오 & 피트 전략(Plan A/B) 평가
        const autoPit = raceManager.stepGuestLocalTelemetry(dt);
        if (autoPit) {
          guestPendingPitRequested = autoPit.pitRequested;
          guestPendingNextCompound = autoPit.nextCompound;
          guestPitSyncHoldSec = 0.45;
        }
        // 게스트: 조향/페달 급변 시 50Hz(20ms), 일반 주행 시 30Hz(33ms)로 조작 입력 전송
        guestInputAccumSec += dt;
        const axisDelta =
          Math.abs(input.steer - guestLastSentSteer) > 0.04 ||
          Math.abs(input.throttle - guestLastSentThrottle) > 0.04 ||
          Math.abs(input.brake - guestLastSentBrake) > 0.04;
        const hasInstantCmd =
          input.shiftUpPressed ||
          input.shiftDownPressed ||
          Boolean(input.qteDirPressed) ||
          Boolean(input.qteActionPressed) ||
          guestPendingPitToggle ||
          guestPendingPitRequested !== null ||
          guestPendingNextCompound !== null ||
          guestPendingReset ||
          guestPendingQualiLaunch ||
          guestPendingQualiTireSetId !== null ||
          guestPendingQualiSkipVoteToggle ||
          guestPendingRestartVote !== null;
        const minInterval = axisDelta ? 0.02 : 0.033;
        if (roomClient && (guestInputAccumSec >= minInterval || hasInstantCmd)) {
          guestInputAccumSec = 0;
          guestInputSeq++;
          guestLastSentSteer = input.steer;
          guestLastSentThrottle = input.throttle;
          guestLastSentBrake = input.brake;
          roomClient.sendGuestInput(
            {
              clientId: localClientId,
              seq: guestInputSeq,
              steer: input.steer,
              throttle: input.throttle,
              brake: input.brake,
              shiftUp: input.shiftUpPressed,
              shiftDown: input.shiftDownPressed,
              autoGear: guestAutoGear,
              drivingAssist: currentDrivingAssist,
              pitToggle: guestPendingPitToggle,
              pitRequestedOverride: guestPendingPitRequested,
              nextCompound: guestPendingNextCompound,
              resetPressed: guestPendingReset,
              qteDirection: input.qteDirPressed ?? null,
              qteActionPressed: Boolean(input.qteActionPressed),
              qualiLaunch: guestPendingQualiLaunch,
              qualiTireSetId: guestPendingQualiTireSetId,
              qualiSkipVoteToggle: guestPendingQualiSkipVoteToggle,
              restartVote: guestPendingRestartVote,
            },
            guestHostPeerId || undefined
          );
          guestPendingPitToggle = false;
          guestPendingPitRequested = null;
          guestPendingNextCompound = null;
          guestPendingReset = false;
          guestPendingQualiLaunch = false;
          guestPendingQualiTireSetId = null;
          guestPendingQualiSkipVoteToggle = false;
          guestPendingRestartVote = null;
        }
      } else if (netRole === 'host' && hostAuthority) {
        // 방장: 원격 게스트 입력과 피트/리셋/주행보조 명령을 반영해 22대 권위 시뮬레이션 실행
        const remote = hostAuthority.consumeRemoteCommands();
        for (const [racerId, autoG] of remote.autoGearOverrides.entries()) {
          raceManager.applyRemoteAutoGear(racerId, autoG);
        }
        for (const [racerId, assist] of remote.drivingAssists.entries()) {
          raceManager.applyRemoteDrivingAssist(racerId, assist);
        }
        for (const racerId of remote.pitToggles) {
          raceManager.applyRemotePitToggle(racerId);
        }
        for (const item of remote.pitRequestedOverrides) {
          raceManager.applyRemotePitRequested(item.racerId, item.requested);
        }
        for (const item of remote.nextCompounds) {
          raceManager.applyRemoteNextCompound(item.racerId, item.compound);
        }
        for (const racerId of remote.resets) {
          raceManager.resetRacerToTrack(racerId);
        }
        for (const item of remote.qualiTireSets) {
          if (raceManager.selectRemoteQualiTireSet(item.racerId, item.setId)) {
            hostForceMetaBroadcast = true;
          }
        }
        for (const racerId of remote.qualiLaunches) {
          if (raceManager.launchRemoteFromGarage(racerId)) {
            hostForceMetaBroadcast = true;
          }
        }
        for (const racerId of remote.qualiSkipVotes) {
          const skipRes = raceManager.toggleQualiSkipVote(racerId);
          hostForceMetaBroadcast = true;
          if (skipRes.triggered) {
            haptics.stopTestSequence();
            inputManager.setInputPaused(true);
            audioEngine.setActive(false);
            menuNavigator.syncButtons();
          }
        }
        raceManager.step(dt, input, remote.inputs);
        hostPendingBroadcastDt += dt;
      } else {
        raceManager.step(dt, input);
      }

      if (raceManager.lightsCount !== prevLightsCount) {
        if (netRole === 'host') {
          hostForceMetaBroadcast = true;
        }
        prevLightsCount = raceManager.lightsCount;
      }
      if (raceManager.phase !== prevSessionPhase) {
        if (raceManager.phase === 'POST_RACE_SPECTATE') {
          audioEngine.stopRadioVoice();
          haptics.stop();
        }
        if (netRole === 'host') {
          hostForceMetaBroadcast = true;
        }
        prevSessionPhase = raceManager.phase;
      }

      const pState = raceManager.player.physics.state;
      // 게임패드가 연결되어 있더라도 키보드로 조작 중이거나 관전·개러지 대기 중일 때는 진동을 차단한다.
      if (
        lastDevice === 'gamepad' &&
        raceManager.phase !== 'POST_RACE_SPECTATE' &&
        !(raceManager.phase === 'QUALIFYING' && raceManager.mode === 'FULL_RACE' && pState.speedMps < 0.2)
      ) {
        if (pState.wallImpactIntensity > 0) {
          haptics.triggerCollision(pState.wallImpactIntensity);
        }
        haptics.updateContinuous(dt, pState);
      } else {
        haptics.stop();
      }
    },
    (alpha, renderDt) => {
      if (netRole === 'guest' && lobbyController.getScreenMode() === 'race') {
        const interpCars = guestInterpolator.sample(performance.now());
        if (interpCars) {
          raceManager.applyGuestPoseSnapshot(interpCars);
        }
      }
      const snapshot = raceManager.consumeSnapshot();
      if (netRole === 'host' && hostAuthority && lobbyController.getScreenMode() === 'race') {
        const hostExtras = raceManager.getHostBroadcastExtras();
        const activeVote = hostAuthority.getRestartVoteSnapshot();
        hud.updateRestartVoteBanner(activeVote, localClientId);
        if (
          hostPendingBroadcastDt > 0 ||
          hostForceMetaBroadcast ||
          snapshot.sfxEvents.length > 0 ||
          hostExtras.remoteEvents.length > 0 ||
          activeVote !== null
        ) {
          hostAuthority.broadcastSimulationTick(
            hostPendingBroadcastDt,
            snapshot,
            raceManager.getRacersInNetSlotOrder(),
            snapshot.sfxEvents,
            hostForceMetaBroadcast,
            hostExtras
          );
          hostPendingBroadcastDt = 0;
          hostForceMetaBroadcast = false;
        }
      }
      const mode = lobbyController.getScreenMode();
      const pausedOrStatic =
        mode !== 'race' ||
        hud.isAnyMenuOpen() ||
        raceManager.phase === 'QUALI_RESULTS' ||
        raceManager.phase === 'PODIUM' ||
        raceManager.phase === 'RACE_RESULTS';
      const t = pausedOrStatic ? 1 : Math.max(0, Math.min(1, alpha));
      const isPodiumPhase = mode === 'race' && snapshot.phase === 'PODIUM';
      const isHidePoolForPodium =
        mode === 'race' && (snapshot.phase === 'PODIUM' || snapshot.phase === 'RACE_RESULTS');

      // 물리(60Hz)와 디스플레이 주사율(120Hz 등) 간 지터 제거를 위해 직전↔현재 포즈를 보간해 그린다.
      const visualTimeSec = performance.now() * 0.001;
      const sprayCars: WeatherSprayCarPose[] = [];
      for (const r of snapshot.racers) {
        const cv = carVisualMap.get(r.id);
        if (!cv) continue;
        if (isHidePoolForPodium) {
          cv.root.visible = false;
          continue;
        }
        const isMultiOneshotQuali =
          netRole !== 'solo' &&
          raceManager.phase === 'QUALIFYING' &&
          snapshot.qualiState.mode === 'ONESHOT';
        const isAiCar = r.id.startsWith('ai_');
        const hideAi =
          raceManager.mode === 'TIME_TRIAL' ||
          (raceManager.phase === 'QUALIFYING' && snapshot.qualiState.mode === 'ONESHOT');
        cv.root.visible = isMultiOneshotQuali
          ? !isAiCar && r.qualiEliminatedRound === 0
          : (r.isPlayer || !hideAi) &&
            !(raceManager.phase === 'QUALIFYING' && r.qualiEliminatedRound > 0);
        if (!cv.root.visible) continue;
        const st = r.physics.state;
        const ix = st.prevX + (st.x - st.prevX) * t;
        const iy = st.prevY + (st.y - st.prevY) * t;
        const iz = st.prevZ + (st.z - st.prevZ) * t;
        const iyaw = lerpAngle(st.prevYaw, st.yaw, t);
        const ipitch = st.prevPitch + (st.pitch - st.prevPitch) * t;
        const iroll = st.prevRoll + (st.roll - st.prevRoll) * t;
        const ibounceY = st.prevBounceY + (st.bounceY - st.prevBounceY) * t;
        const isteer = st.prevSteerAngle + (st.steerAngle - st.prevSteerAngle) * t;
        const iwheel = lerpAngle(st.prevWheelSpinAngle, st.wheelSpinAngle, t);
        cv.updatePose(ix, iy + ibounceY, iz, iyaw, ipitch, isteer, iwheel, iroll);
        cv.setDrsOpen(st.drsActive);
        cv.setDamage(st.frontWingDamage);
        cv.setTireCompound(st.tireCompound);
        cv.setPitAnimation(r.pit.jackLiftM, r.pit.wheelDetachM);
        cv.setGhostMode((snapshot.ghostMode || isMultiOneshotQuali) && !r.isPlayer);
        cv.setTelemetryVisuals(
          st.brake,
          st.speedMps,
          snapshot.weather.trackWetness,
          visualTimeSec
        );
        sprayCars.push({
          x: ix,
          y: iy,
          z: iz,
          yaw: iyaw,
          speedMps: st.speedMps,
          visible: cv.root.visible,
        });
      }

      // 스타트 갠트리 5개 적색등 및 11개 팀별 피트박스 크루·신호등 애니메이션 동기화
      trackVisuals.setGantryLights(snapshot.lightsCount);
      trackVisuals.setTeamPitCrewStates(snapshot.teamPitCrewStates);

      // 이산 레이스 효과음 및 충돌 진동 처리
      for (const ev of snapshot.sfxEvents) {
        if (ev.type === 'light_beep') {
          audioEngine.playLightBeep(ev.isGo);
        } else if (ev.type === 'drs_chime') {
          audioEngine.playDrsChime(ev.open);
        } else if (ev.type === 'wheel_gun') {
          audioEngine.playWheelGun();
        } else if (ev.type === 'radio_beep') {
          audioEngine.playRadioMessage(ev.text, ev.tone);
        } else if (ev.type === 'qte_feedback') {
          audioEngine.playQteFeedback(ev.result);
        } else if (ev.type === 'podium_fanfare') {
          audioEngine.playPodiumFanfare();
        } else if (ev.type === 'collision') {
          audioEngine.playCollisionThud(ev.intensity);
          if (lastDevice === 'gamepad') {
            haptics.triggerCollision(ev.intensity);
          }
        }
      }

      const playerState = snapshot.player.physics.state;

      // 설정 모달의 게임패드 탭이 열려 있으면 실시간 조향·트리거 모니터를 갱신한다.
      if (hud.isGamepadSettingsTabActive()) {
        hud.updateGamepadLiveTelemetry(inputManager.getGamepadLiveTelemetry());
      }

      if (mode === 'race') {
        if (isPodiumPhase) {
          if (!podiumStartedForSession) {
            podiumStartedForSession = true;
            podiumCeremony.start(snapshot.podiumEntries, trackSpline.definition.shortName);
            menuNavigator.syncButtons();
          }
          podiumCeremony.setVisible(true);
          podiumCeremony.update(renderDt, camera);
          applySceneWeather(0, 0, 0);
          weatherEffects.update(0, camera.position, 0, 0, []);
          audioEngine.setActive(false);
        } else {
          podiumCeremony.setVisible(false);
          const camTargetRacer =
            snapshot.phase === 'POST_RACE_SPECTATE' && snapshot.spectateRacerId
              ? (snapshot.racers.find((r) => r.id === snapshot.spectateRacerId) ?? snapshot.player)
              : snapshot.phase === 'QUALIFYING' && snapshot.player.qualiEliminatedRound > 0
                ? (snapshot.racers.find(
                    (r) => !r.id.startsWith('ai_') && r.qualiEliminatedRound === 0
                  ) ?? snapshot.player)
                : snapshot.player;
          const camSt = camTargetRacer.physics.state;
          const interpTarget: CameraTargetPose = {
            x: camSt.prevX + (camSt.x - camSt.prevX) * t,
            y: camSt.prevY + (camSt.y - camSt.prevY) * t,
            z: camSt.prevZ + (camSt.z - camSt.prevZ) * t,
            yaw: lerpAngle(camSt.prevYaw, camSt.yaw, t),
            pitch: camSt.prevPitch + (camSt.pitch - camSt.prevPitch) * t,
            roll: camSt.prevRoll + (camSt.roll - camSt.prevRoll) * t,
            bounceY: camSt.prevBounceY + (camSt.bounceY - camSt.prevBounceY) * t,
            kerbIntensity: camSt.kerbIntensity,
            speedMps: camSt.speedMps,
            steerAngle: camSt.prevSteerAngle + (camSt.steerAngle - camSt.prevSteerAngle) * t,
          };
          const inQualiGarage =
            snapshot.phase === 'QUALIFYING' &&
            snapshot.qualiState.mode === 'TIMED' &&
            snapshot.qualiState.subPhase === 'GARAGE';
          const inQualiGarageExit =
            snapshot.phase === 'QUALIFYING' &&
            snapshot.qualiState.mode === 'TIMED' &&
            snapshot.qualiState.subPhase === 'PIT_OUT' &&
            snapshot.qualiState.garageExitProgress < 1;
          const inQualiGarageReturn =
            snapshot.phase === 'QUALIFYING' &&
            snapshot.qualiState.mode === 'TIMED' &&
            snapshot.qualiState.subPhase === 'PIT_IN' &&
            snapshot.qualiState.garageReturnProgress > 0;
          if (inQualiGarage) {
            garageCameraElapsed += renderDt;
            cameraController.updateGarageView(camera, interpTarget, renderDt, garageCameraElapsed);
          } else if (inQualiGarageExit) {
            cameraController.updateGarageExitView(
              camera,
              interpTarget,
              renderDt,
              snapshot.qualiState.garageExitProgress
            );
          } else if (inQualiGarageReturn) {
            cameraController.updateGarageReturnView(
              camera,
              interpTarget,
              renderDt,
              snapshot.qualiState.garageReturnProgress
            );
          } else if (camTargetRacer.pit.stage === 'SERVICING') {
            const pitProgress = Math.min(
              1,
              camTargetRacer.pit.serviceTimer / Math.max(0.5, camTargetRacer.pit.serviceDuration)
            );
            cameraController.updatePitStopView(camera, interpTarget, renderDt, pitProgress);
          } else {
            cameraController.update(camera, interpTarget, renderDt);
          }

          if (brakingLineVisible && frameRenderCounter % 4 === 0) {
            const wetFactors = computeWetTireFactors(
              playerState.tireCompound,
              snapshot.weather.trackWetness,
              playerState.speedMps
            );
            trackVisuals.updateBrakingLineColors(
              playerState.speedMps,
              playerState.tireLife,
              playerState.frontWingDamage,
              wetFactors.gripMult
            );
          }
          frameRenderCounter++;

          applySceneWeather(
            snapshot.weather.cloudCover,
            snapshot.weather.rainIntensity,
            snapshot.weather.trackWetness
          );
          weatherEffects.update(
            pausedOrStatic ? 0 : renderDt,
            camera.position,
            snapshot.weather.rainIntensity,
            snapshot.weather.trackWetness,
            sprayCars
          );

          // 개러지 대기·세션 결과 모달·포디움·메뉴 화면에서는 엔진음·주행 오디오를 완전히 음소거한다
          const shouldMuteContinuous =
            inQualiGarage ||
            snapshot.phase === 'QUALI_RESULTS' ||
            snapshot.phase === 'RACE_RESULTS' ||
            snapshot.phase === 'PODIUM' ||
            hud.isAnyMenuOpen();
          if (shouldMuteContinuous) {
            audioEngine.setActive(false);
          } else {
            audioEngine.setActive(true);
            audioEngine.update(camSt, snapshot.weather.rainIntensity);
          }
        }
        hud.update(snapshot, cameraController.mode, lastDevice);
      } else {
        podiumCeremony.setVisible(false);
        applySceneWeather(0, 0, 0);
        weatherEffects.update(0, camera.position, 0, 0, []);
        const radius = mode === 'garage' ? 6.6 : 7.4;
        const height = mode === 'garage' ? 2.1 : 2.55;
        const camX = playerState.x + Math.cos(menuOrbitAngle) * radius;
        const camZ = playerState.z + Math.sin(menuOrbitAngle) * radius;
        camera.position.set(camX, playerState.y + height, camZ);

        if (mode === 'lobby' || mode === 'solo' || mode === 'setup') {
          const rightDirX = Math.sin(menuOrbitAngle);
          const rightDirZ = -Math.cos(menuOrbitAngle);
          camera.lookAt(
            playerState.x - rightDirX * 1.45,
            playerState.y + 0.65,
            playerState.z - rightDirZ * 1.45
          );
        } else {
          camera.lookAt(playerState.x, playerState.y + 0.6, playerState.z);
        }
        if (Math.abs(camera.fov - 52) > 0.1) {
          camera.fov = 52;
          camera.updateProjectionMatrix();
        }
      }

      if (isNightTheme) {
        const lightCar =
          mode === 'race' && snapshot.phase === 'POST_RACE_SPECTATE' && snapshot.spectateRacerId
            ? (snapshot.racers.find((r) => r.id === snapshot.spectateRacerId)?.physics.state ??
              playerState)
            : playerState;
        nightTrackLight.position.set(lightCar.x, lightCar.y + 14, lightCar.z);
        nightTrackLight.intensity = 4.6;
        nightAheadLight.position.set(
          lightCar.x + Math.sin(lightCar.yaw) * 46,
          lightCar.y + 16,
          lightCar.z + Math.cos(lightCar.yaw) * 46
        );
        nightAheadLight.intensity = 4.2;
      } else {
        nightTrackLight.intensity = 0;
        nightAheadLight.intensity = 0;
      }

      if (envVisuals.updateRaceInfo) {
        if (mode === 'race') {
          const leader = snapshot.racers.find((r) => r.position === 1) ?? snapshot.player;
          const isYellowFlag =
            snapshot.sectorYellowFlags[0] ||
            snapshot.sectorYellowFlags[1] ||
            snapshot.sectorYellowFlags[2];
          const isCheckered =
            snapshot.phase === 'PODIUM' ||
            snapshot.phase === 'RACE_RESULTS' ||
            snapshot.phase === 'POST_RACE_SPECTATE' ||
            (snapshot.phase === 'QUALIFYING' && snapshot.qualiState.subPhase === 'CHECKERED');
          const sessionLabel =
            snapshot.phase === 'QUALIFYING'
              ? snapshot.qualiState.mode === 'ONESHOT'
                ? 'QUALI'
                : `QUALI Q${Math.max(1, snapshot.qualiRound)}`
              : snapshot.mode === 'TIME_TRIAL'
                ? 'TIME TRIAL'
                : snapshot.phase === 'GRID_LIGHTS'
                  ? 'LIGHTS OUT'
                  : isCheckered
                    ? 'FINISH'
                    : trackSpline.definition.shortName.toUpperCase();
          envVisuals.updateRaceInfo({
            sessionLabel,
            leaderCode: leader.driver.code,
            leaderTeamColor: leader.team.colors.primary,
            playerPos: snapshot.player.position,
            totalRacers: snapshot.mode === 'TIME_TRIAL' ? 1 : snapshot.racers.length,
            lap: playerState.lap,
            raceLaps: snapshot.raceLaps,
            isYellowFlag,
            isCheckered,
            isRain: snapshot.weather.rainIntensity > 0.08 || snapshot.weather.trackWetness > 0.25,
            drsActive: playerState.drsActive,
          });
        } else {
          const previewTeam = lobbyController.getSelectedTeam();
          const previewDriver = lobbyController.getSelectedDriver();
          envVisuals.updateRaceInfo({
            sessionLabel: trackSpline.definition.shortName.toUpperCase(),
            leaderCode: previewDriver.code,
            leaderTeamColor: previewTeam.colors.primary,
            playerPos: 1,
            totalRacers: 1,
            lap: 1,
            raceLaps: trackSpline.definition.quickLaps,
            isYellowFlag: false,
            isCheckered: false,
            isRain: false,
            drsActive: false,
          });
        }
      }

      renderer.render(scene, camera);
    }
  );

  loop.start();
}

void bootstrap();
