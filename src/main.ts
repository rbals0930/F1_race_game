import './style.css';
import * as THREE from 'three';
import type { AiDifficulty } from './ai/AiDriver';
import { AudioEngine } from './audio/AudioEngine';
import { GameLoop } from './core/GameLoop';
import { InputManager } from './input/InputManager';
import { loadKeyBindings } from './input/KeyBindings';
import { RaceSessionManager } from './race/RaceSessionManager';
import { CameraController } from './render/CameraController';
import { buildCarVisuals, type CarVisuals } from './render/CarMeshBuilder';
import { buildImolaEnvironment } from './render/EnvironmentBuilder';
import { buildTrackVisuals } from './render/TrackMeshBuilder';
import { TrackSpline } from './track/TrackSpline';
import type { TeamDef, TeamDriverDef, TeamsData, TrackDefinition } from './track/types';
import { HudController } from './ui/HudController';
import { LobbyController } from './ui/LobbyController';

async function bootstrap(): Promise<void> {
  const [trackRes, teamsRes] = await Promise.all([
    fetch(`${import.meta.env.BASE_URL}tracks/imola.json`),
    fetch(`${import.meta.env.BASE_URL}teams/teams.json`),
  ]);

  if (!trackRes.ok || !teamsRes.ok) {
    throw new Error('Failed to load Imola track or teams data.');
  }

  const trackDef = (await trackRes.json()) as TrackDefinition;
  const teamsData = (await teamsRes.json()) as TeamsData;

  // 1. Pure simulation core (1600 samples for high-fidelity real Imola chicanes)
  const trackSpline = new TrackSpline(trackDef, 1600);
  const raceManager = new RaceSessionManager(trackSpline, teamsData.teams);
  const initialBindings = loadKeyBindings();
  const inputManager = new InputManager(initialBindings);
  inputManager.setInputPaused(true);

  // 2. Three.js renderer & clean low-poly scene
  const canvas = document.getElementById('game-canvas') as HTMLCanvasElement;
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(window.innerWidth, window.innerHeight);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0xcbe4f7);
  scene.fog = new THREE.Fog(0xcbe4f7, 420, 2000);

  const hemiLight = new THREE.HemisphereLight(0xf0f9ff, 0x334155, 1.2);
  scene.add(hemiLight);

  const sunLight = new THREE.DirectionalLight(0xfffbeb, 1.5);
  sunLight.position.set(320, 460, -240);
  scene.add(sunLight);

  const envVisuals = buildImolaEnvironment(trackSpline);
  scene.add(envVisuals.group);

  const trackVisuals = buildTrackVisuals(trackSpline);
  scene.add(trackVisuals.group);
  trackVisuals.setGantryLights(0);

  // Pool of 22 low-poly F1 car meshes (reused across Time Trial & 22-car Quick Race)
  const defaultTeam = teamsData.teams[0];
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

  // 3. Audio, HUD & Lobby
  const audioEngine = new AudioEngine();
  audioEngine.setActive(false);

  let brakingLineVisible = true;
  let audioUnlocked = false;
  let lastDevice: 'keyboard' | 'gamepad' = 'keyboard';
  let lobbyController!: LobbyController;
  let lastQuickConfig: { difficulty: AiDifficulty; laps: number } = {
    difficulty: 'normal',
    laps: 21,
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
        cv.setLivery(r.team.colors.primary, r.team.colors.secondary);
        cv.setDrsOpen(false);
        cv.setDamage(0);
        cv.root.visible = r.isPlayer || !hideAi;
        carVisualMap.set(r.id, cv);
      } else {
        cv.root.visible = false;
      }
    }
  };

  const applyLobbySelection = (team: TeamDef, driver: TeamDriverDef): void => {
    raceManager.setupTimeTrial(team, driver);
    syncCarPoolToRacers();
    hud.setTeamDisplay(team.shortName, driver.code, team.colors.primary);
  };

  const enterTimeTrialRace = (): void => {
    const team = lobbyController.getSelectedTeam();
    const driver = lobbyController.getSelectedDriver();
    raceManager.setupTimeTrial(team, driver);
    syncCarPoolToRacers();
    trackVisuals.setGantryLights(0);
    hud.closeAllMenus();
    hud.setTeamDisplay(team.shortName, driver.code, team.colors.primary);
    hud.setVisible(true);
    unlockAudioOnce();
    audioEngine.setActive(true);
    inputManager.resetState();
    inputManager.setInputPaused(false);
  };

  const enterQuickRace = (difficulty: AiDifficulty, raceLaps: number): void => {
    lastQuickConfig = { difficulty, laps: raceLaps };
    const team = lobbyController.getSelectedTeam();
    const driver = lobbyController.getSelectedDriver();
    raceManager.setupQuickRace(team, driver, difficulty, raceLaps);
    syncCarPoolToRacers();
    trackVisuals.setGantryLights(0);
    hud.closeAllMenus();
    hud.setTeamDisplay(team.shortName, driver.code, team.colors.primary);
    hud.setVisible(true);
    unlockAudioOnce();
    audioEngine.setActive(true);
    inputManager.resetState();
    inputManager.setInputPaused(false);
  };

  const returnToLobby = (): void => {
    hud.closeAllMenus();
    inputManager.resetState();
    inputManager.setInputPaused(true);
    audioEngine.setActive(false);
    trackVisuals.setGantryLights(0);
    const team = lobbyController.getSelectedTeam();
    const driver = lobbyController.getSelectedDriver();
    raceManager.setupTimeTrial(team, driver);
    syncCarPoolToRacers();
    hud.setVisible(false);
    lobbyController.setScreenMode('lobby');
  };

  const hud = new HudController(trackSpline, defaultTeam.shortName, initialBindings, {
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
      raceManager.player.physics.resetToNearestTrackPoint();
    },
    onRestartSession: () => {
      unlockAudioOnce();
      if (raceManager.mode === 'TIME_TRIAL') {
        enterTimeTrialRace();
      } else if (raceManager.phase === 'QUALIFYING') {
        enterQuickRace(lastQuickConfig.difficulty, lastQuickConfig.laps);
      } else {
        // 퀵 레이스 본 레이스 진행 중일 때는 그리드 출발부터 즉시 재시작
        raceManager.startMainRace();
        syncCarPoolToRacers();
        trackVisuals.setGantryLights(0);
        hud.closeAllMenus();
        audioEngine.setActive(true);
        inputManager.resetState();
        inputManager.setInputPaused(false);
      }
    },
    onReturnToLobby: returnToLobby,
    onSkipQualifying: () => {
      unlockAudioOnce();
      raceManager.skipQualifying();
      inputManager.setInputPaused(true);
      audioEngine.setActive(false);
    },
    onStartMainRace: () => {
      unlockAudioOnce();
      raceManager.startMainRace();
      syncCarPoolToRacers();
      hud.closeAllMenus();
      audioEngine.setActive(true);
      inputManager.resetState();
      inputManager.setInputPaused(false);
    },
    onReplayQuickRace: () => {
      enterQuickRace(lastQuickConfig.difficulty, lastQuickConfig.laps);
    },
    onBindingsChanged: (nextBindings) => {
      inputManager.setBindings(nextBindings);
    },
    onPauseStateChanged: (paused) => {
      if (lobbyController.getScreenMode() === 'race') {
        const blockingModal =
          raceManager.phase === 'QUALI_RESULTS' || raceManager.phase === 'RACE_RESULTS';
        const shouldPause = paused || blockingModal;
        inputManager.resetState();
        inputManager.setInputPaused(shouldPause);
        audioEngine.setActive(!shouldPause);
      }
    },
    isSettingsShortcutAllowed: () =>
      lobbyController.getScreenMode() === 'race' &&
      raceManager.phase !== 'QUALI_RESULTS' &&
      raceManager.phase !== 'RACE_RESULTS',
  });
  hud.setVisible(false);

  lobbyController = new LobbyController(teamsData.teams, {
    onSelectionChanged: (team, driver) => {
      applyLobbySelection(team, driver);
    },
    onStartTimeTrial: enterTimeTrialRace,
    onStartQuickRace: enterQuickRace,
    onOpenSettings: () => hud.openSettings(),
    isSettingsOpen: () => hud.isSettingsOpen(),
  });

  applyLobbySelection(
    lobbyController.getSelectedTeam(),
    lobbyController.getSelectedDriver()
  );

  window.addEventListener('resize', () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
  });

  // 4. Fixed-timestep simulation + render loop
  let frameRenderCounter = 0;
  let menuOrbitAngle = 0.65;

  const loop = new GameLoop(
    (dt) => {
      envVisuals.update(dt);
      const mode = lobbyController.getScreenMode();

      if (mode !== 'race') {
        menuOrbitAngle = (menuOrbitAngle + dt * 0.34) % (Math.PI * 2);
        return;
      }

      if (raceManager.phase === 'QUALI_RESULTS' || raceManager.phase === 'RACE_RESULTS') {
        inputManager.setInputPaused(true);
        audioEngine.setActive(false);
        return;
      }

      // ESC 일시정지 메뉴 또는 조작 설정이 열려 있는 동안 물리 시뮬레이션을 완전히 정지
      if (hud.isAnyMenuOpen()) {
        return;
      }

      const input = inputManager.poll(dt, raceManager.player.physics.state.speedMps);
      lastDevice = input.activeDevice;

      if (input.anyInputTriggered) {
        unlockAudioOnce();
      }
      if (input.cameraTogglePressed) {
        cameraController.cycleMode();
      }
      if (input.lineTogglePressed) {
        toggleBrakingLine();
      }

      raceManager.step(dt, input);
    },
    () => {
      const snapshot = raceManager.consumeSnapshot();

      // Update 3D car poses & visual states (DRS flap + front-wing damage)
      for (const r of snapshot.racers) {
        const cv = carVisualMap.get(r.id);
        if (!cv || !cv.root.visible) continue;
        const st = r.physics.state;
        cv.updatePose(
          st.x,
          st.y,
          st.z,
          st.yaw,
          st.pitch,
          st.steerAngle,
          st.wheelSpinAngle
        );
        cv.setDrsOpen(st.drsActive);
        cv.setDamage(st.frontWingDamage);
      }

      // Sync gantry 5 red lights during Grid Countdown
      trackVisuals.setGantryLights(snapshot.lightsCount);

      // Process discrete race SFX events
      for (const ev of snapshot.sfxEvents) {
        if (ev.type === 'light_beep') {
          audioEngine.playLightBeep(ev.isGo);
        } else if (ev.type === 'drs_chime') {
          audioEngine.playDrsChime(ev.open);
        } else if (ev.type === 'collision') {
          audioEngine.playCollisionThud(ev.intensity);
        }
      }

      const mode = lobbyController.getScreenMode();
      const playerState = snapshot.player.physics.state;

      if (mode === 'race') {
        cameraController.update(camera, playerState, 1 / 60);

        if (brakingLineVisible && frameRenderCounter % 4 === 0) {
          trackVisuals.updateBrakingLineColors(playerState.speedMps);
        }
        frameRenderCounter++;

        if (!hud.isAnyMenuOpen()) {
          audioEngine.update(playerState);
        }
        hud.update(snapshot, cameraController.mode, lastDevice);
      } else {
        const radius = mode === 'garage' ? 6.6 : 7.4;
        const height = mode === 'garage' ? 2.1 : 2.55;
        const camX = playerState.x + Math.cos(menuOrbitAngle) * radius;
        const camZ = playerState.z + Math.sin(menuOrbitAngle) * radius;
        camera.position.set(camX, playerState.y + height, camZ);

        if (mode === 'lobby' || mode === 'solo') {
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

      renderer.render(scene, camera);
    }
  );

  loop.start();
}

void bootstrap();
