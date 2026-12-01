import './style.css';
import * as THREE from 'three';
import { AudioEngine } from './audio/AudioEngine';
import { GameLoop } from './core/GameLoop';
import { InputManager } from './input/InputManager';
import { loadKeyBindings } from './input/KeyBindings';
import { CarPhysics } from './physics/CarPhysics';
import { CameraController } from './render/CameraController';
import { buildCarVisuals } from './render/CarMeshBuilder';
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
  const carPhysics = new CarPhysics(trackSpline);
  const initialBindings = loadKeyBindings();
  const inputManager = new InputManager(initialBindings);
  inputManager.setInputPaused(true); // Paused while in Main Lobby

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

  const defaultTeam = teamsData.teams[0];
  const carVisuals = buildCarVisuals(
    defaultTeam.colors.primary,
    defaultTeam.colors.secondary
  );
  scene.add(carVisuals.root);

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

  const applySelectedEntry = (team: TeamDef, driver: TeamDriverDef): void => {
    carVisuals.setLivery(team.colors.primary, team.colors.secondary);
    carPhysics.setCarStats(team.carStats);
    hud.setTeamDisplay(team.shortName, driver.code, team.colors.primary);
  };

  const enterTimeTrialRace = (): void => {
    const team = lobbyController.getSelectedTeam();
    const driver = lobbyController.getSelectedDriver();
    applySelectedEntry(team, driver);

    carPhysics.resetToGrid();
    hud.setVisible(true);
    unlockAudioOnce();
    audioEngine.setActive(true);
    inputManager.setInputPaused(false);
  };

  const returnToLobby = (): void => {
    inputManager.setInputPaused(true);
    audioEngine.setActive(false);
    carPhysics.resetToGrid();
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
      carPhysics.state.autoGear = !carPhysics.state.autoGear;
    },
    onToggleMute: () => {
      unlockAudioOnce();
      const muted = audioEngine.toggleMute();
      hud.setMuteButtonState(muted);
    },
    onReset: () => {
      unlockAudioOnce();
      carPhysics.resetToNearestTrackPoint();
    },
    onReturnToLobby: returnToLobby,
    onBindingsChanged: (nextBindings) => {
      inputManager.setBindings(nextBindings);
    },
    onSettingsOpenChanged: (open) => {
      if (lobbyController.getScreenMode() === 'race') {
        inputManager.setInputPaused(open);
      }
    },
    isSettingsShortcutAllowed: () => lobbyController.getScreenMode() === 'race',
  });
  hud.setVisible(false);

  lobbyController = new LobbyController(teamsData.teams, {
    onSelectionChanged: (team, driver) => {
      applySelectedEntry(team, driver);
    },
    onStartTimeTrial: enterTimeTrialRace,
    onOpenSettings: () => hud.openSettings(),
    isSettingsOpen: () => hud.isSettingsOpen(),
  });

  // Apply persisted team/driver selection on startup
  applySelectedEntry(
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

      const input = inputManager.poll(dt, carPhysics.state.speedMps);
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

      carPhysics.step(dt, input);
    },
    () => {
      const s = carPhysics.state;
      carVisuals.updatePose(
        s.x,
        s.y,
        s.z,
        s.yaw,
        s.pitch,
        s.steerAngle,
        s.wheelSpinAngle
      );

      const mode = lobbyController.getScreenMode();
      if (mode === 'race') {
        cameraController.update(camera, s, 1 / 60);

        if (brakingLineVisible && frameRenderCounter % 4 === 0) {
          trackVisuals.updateBrakingLineColors(s.speedMps);
        }
        frameRenderCounter++;

        audioEngine.update(s);
        hud.update(s, cameraController.mode, lastDevice);
      } else {
        // Orbit showroom camera smoothly around parked car on Imola Start/Finish grid
        const radius = mode === 'garage' ? 6.6 : 7.4;
        const height = mode === 'garage' ? 2.1 : 2.55;
        const camX = s.x + Math.cos(menuOrbitAngle) * radius;
        const camZ = s.z + Math.sin(menuOrbitAngle) * radius;
        camera.position.set(camX, s.y + height, camZ);

        // In Lobby/Solo, nudge look target slightly toward left panel so car frames cleanly on the right
        if (mode === 'lobby' || mode === 'solo') {
          const rightDirX = Math.sin(menuOrbitAngle);
          const rightDirZ = -Math.cos(menuOrbitAngle);
          camera.lookAt(s.x - rightDirX * 1.45, s.y + 0.65, s.z - rightDirZ * 1.45);
        } else {
          camera.lookAt(s.x, s.y + 0.6, s.z);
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
