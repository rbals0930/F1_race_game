import './style.css';
import * as THREE from 'three';
import type { AiDifficulty } from './ai/AiDriver';
import { AudioEngine } from './audio/AudioEngine';
import { GameLoop } from './core/GameLoop';
import { loadGamepadSettings } from './input/GamepadConfig';
import { GamepadHaptics } from './input/GamepadHaptics';
import { GamepadMenuNavigator } from './input/GamepadMenuNavigator';
import { InputManager } from './input/InputManager';
import { loadKeyBindings } from './input/KeyBindings';
import { RaceSessionManager } from './race/RaceSessionManager';
import { CameraController, type CameraTargetPose } from './render/CameraController';
import { buildCarVisuals, type CarVisuals } from './render/CarMeshBuilder';
import { buildImolaEnvironment } from './render/EnvironmentBuilder';
import { buildTrackVisuals } from './render/TrackMeshBuilder';
import { TrackSpline } from './track/TrackSpline';
import type { TeamDef, TeamDriverDef, TeamsData, TrackDefinition } from './track/types';
import { HudController } from './ui/HudController';
import { LobbyController } from './ui/LobbyController';

function lerpAngle(a: number, b: number, t: number): number {
  let diff = b - a;
  while (diff > Math.PI) diff -= Math.PI * 2;
  while (diff < -Math.PI) diff += Math.PI * 2;
  return a + diff * t;
}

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

  // 1. 순수 시뮬레이션 코어 및 입력/햅틱 설정 초기화
  const trackSpline = new TrackSpline(trackDef, 1600);
  const raceManager = new RaceSessionManager(trackSpline, teamsData.teams);
  const initialBindings = loadKeyBindings();
  const initialGamepadSettings = loadGamepadSettings();
  const inputManager = new InputManager(initialBindings, initialGamepadSettings);
  inputManager.setInputPaused(true);
  const haptics = new GamepadHaptics(initialGamepadSettings);

  // 2. Three.js 렌더러 및 로우폴리 씬 구성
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

  // 22대 로우폴리 F1 차량 메시 풀 (타임 트라이얼 및 22대 퀵 레이스 공용)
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

  // 3. 오디오, HUD, 로비 및 게임패드 메뉴 네비게이터 초기화
  const audioEngine = new AudioEngine();
  audioEngine.setActive(false);

  let brakingLineVisible = true;
  let audioUnlocked = false;
  let lastDevice: 'keyboard' | 'gamepad' = 'keyboard';
  let lobbyController!: LobbyController;
  let menuNavigator!: GamepadMenuNavigator;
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
    haptics.stopTestSequence();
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
    inputManager.syncGamepadButtons();
    menuNavigator.syncButtons();
    inputManager.setInputPaused(false);
  };

  const enterQuickRace = (difficulty: AiDifficulty, raceLaps: number): void => {
    haptics.stopTestSequence();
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
    inputManager.syncGamepadButtons();
    menuNavigator.syncButtons();
    inputManager.setInputPaused(false);
  };

  const returnToLobby = (): void => {
    haptics.stopTestSequence();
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
    menuNavigator.syncButtons();
  };

  const hud = new HudController(
    trackSpline,
    defaultTeam.shortName,
    initialBindings,
    initialGamepadSettings,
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
        raceManager.resetPlayerToTrack();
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
          inputManager.syncGamepadButtons();
          menuNavigator.syncButtons();
          inputManager.setInputPaused(false);
        }
      },
      onReturnToLobby: returnToLobby,
      onSkipQualifying: () => {
        unlockAudioOnce();
        haptics.stopTestSequence();
        raceManager.skipQualifying();
        inputManager.setInputPaused(true);
        audioEngine.setActive(false);
        menuNavigator.syncButtons();
      },
      onStartMainRace: () => {
        unlockAudioOnce();
        haptics.stopTestSequence();
        raceManager.startMainRace();
        syncCarPoolToRacers();
        hud.closeAllMenus();
        audioEngine.setActive(true);
        inputManager.resetState();
        inputManager.syncGamepadButtons();
        menuNavigator.syncButtons();
        inputManager.setInputPaused(false);
      },
      onReplayQuickRace: () => {
        enterQuickRace(lastQuickConfig.difficulty, lastQuickConfig.laps);
      },
      onBindingsChanged: (nextBindings) => {
        inputManager.setBindings(nextBindings);
      },
      onGamepadSettingsChanged: (nextSettings) => {
        inputManager.setGamepadSettings(nextSettings);
        haptics.setSettings(nextSettings);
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
    }
  );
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

  menuNavigator = new GamepadMenuNavigator({
    isMenuActive: () =>
      lobbyController.getScreenMode() !== 'race' ||
      hud.isAnyMenuOpen() ||
      raceManager.phase === 'QUALI_RESULTS' ||
      raceManager.phase === 'RACE_RESULTS',
    isCapturingGamepad: () => hud.isCapturingGamepad(),
    onBack: () => {
      if (hud.handleBackAction()) {
        return;
      }
      const mode = lobbyController.getScreenMode();
      if (mode === 'solo' || mode === 'garage') {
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

  applyLobbySelection(
    lobbyController.getSelectedTeam(),
    lobbyController.getSelectedDriver()
  );

  window.addEventListener('resize', () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
  });

  // 4. 고정 타임스텝 시뮬레이션 + 렌더링 루프
  let frameRenderCounter = 0;
  let menuOrbitAngle = 0.65;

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

      if (raceManager.phase === 'QUALI_RESULTS' || raceManager.phase === 'RACE_RESULTS') {
        inputManager.setInputPaused(true);
        audioEngine.setActive(false);
        stepIdleHaptics(dt);
        menuNavigator.update(dt);
        return;
      }

      // ESC/Start 일시정지 메뉴 또는 조작 설정이 열려 있는 동안 물리 정지 및 패드 메뉴 탐색
      if (hud.isAnyMenuOpen()) {
        stepIdleHaptics(dt);
        menuNavigator.update(dt);
        return;
      }

      const input = inputManager.poll(dt, raceManager.player.physics.state.speedMps);
      lastDevice = input.activeDevice;

      if (input.anyInputTriggered) {
        unlockAudioOnce();
      }
      if (input.pausePressed) {
        hud.togglePauseMenu();
        haptics.stop();
        menuNavigator.syncButtons();
        return;
      }
      if (input.cameraTogglePressed) {
        cameraController.cycleMode();
      }
      if (input.lineTogglePressed) {
        toggleBrakingLine();
      }

      raceManager.step(dt, input);

      const pState = raceManager.player.physics.state;
      if (pState.wallImpactIntensity > 0) {
        haptics.triggerCollision(pState.wallImpactIntensity);
      }
      haptics.updateContinuous(dt, pState);
    },
    (alpha, renderDt) => {
      const snapshot = raceManager.consumeSnapshot();
      const mode = lobbyController.getScreenMode();
      const pausedOrStatic =
        mode !== 'race' ||
        hud.isAnyMenuOpen() ||
        raceManager.phase === 'QUALI_RESULTS' ||
        raceManager.phase === 'RACE_RESULTS';
      const t = pausedOrStatic ? 1 : Math.max(0, Math.min(1, alpha));

      // 물리(60Hz)와 디스플레이 주사율(120Hz 등) 간 지터 제거를 위해 직전↔현재 포즈를 보간해 그린다.
      for (const r of snapshot.racers) {
        const cv = carVisualMap.get(r.id);
        if (!cv || !cv.root.visible) continue;
        const st = r.physics.state;
        const ix = st.prevX + (st.x - st.prevX) * t;
        const iy = st.prevY + (st.y - st.prevY) * t;
        const iz = st.prevZ + (st.z - st.prevZ) * t;
        const iyaw = lerpAngle(st.prevYaw, st.yaw, t);
        const ipitch = st.prevPitch + (st.pitch - st.prevPitch) * t;
        const isteer = st.prevSteerAngle + (st.steerAngle - st.prevSteerAngle) * t;
        const iwheel = lerpAngle(st.prevWheelSpinAngle, st.wheelSpinAngle, t);
        cv.updatePose(ix, iy, iz, iyaw, ipitch, isteer, iwheel);
        cv.setDrsOpen(st.drsActive);
        cv.setDamage(st.frontWingDamage);
      }

      // 스타트 갠트리 5개 적색등 동기화
      trackVisuals.setGantryLights(snapshot.lightsCount);

      // 이산 레이스 효과음 및 충돌 진동 처리
      for (const ev of snapshot.sfxEvents) {
        if (ev.type === 'light_beep') {
          audioEngine.playLightBeep(ev.isGo);
        } else if (ev.type === 'drs_chime') {
          audioEngine.playDrsChime(ev.open);
        } else if (ev.type === 'collision') {
          audioEngine.playCollisionThud(ev.intensity);
          haptics.triggerCollision(ev.intensity);
        }
      }

      const playerState = snapshot.player.physics.state;

      // 설정 모달의 게임패드 탭이 열려 있으면 실시간 조향·트리거 모니터를 갱신한다.
      if (hud.isGamepadSettingsTabActive()) {
        hud.updateGamepadLiveTelemetry(inputManager.getGamepadLiveTelemetry());
      }

      if (mode === 'race') {
        const interpPlayer: CameraTargetPose = {
          x: playerState.prevX + (playerState.x - playerState.prevX) * t,
          y: playerState.prevY + (playerState.y - playerState.prevY) * t,
          z: playerState.prevZ + (playerState.z - playerState.prevZ) * t,
          yaw: lerpAngle(playerState.prevYaw, playerState.yaw, t),
          pitch: playerState.prevPitch + (playerState.pitch - playerState.prevPitch) * t,
          speedMps: playerState.speedMps,
          steerAngle: playerState.prevSteerAngle + (playerState.steerAngle - playerState.prevSteerAngle) * t,
        };
        cameraController.update(camera, interpPlayer, renderDt);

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
