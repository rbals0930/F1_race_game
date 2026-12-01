import './style.css';
import * as THREE from 'three';
import { AudioEngine } from './audio/AudioEngine';
import { GameLoop } from './core/GameLoop';
import { InputManager } from './input/InputManager';
import { loadKeyBindings } from './input/KeyBindings';
import { CarPhysics } from './physics/CarPhysics';
import { CameraController } from './render/CameraController';
import { buildCarVisuals } from './render/CarMeshBuilder';
import { buildTrackVisuals } from './render/TrackMeshBuilder';
import { TrackSpline } from './track/TrackSpline';
import type { TeamsData, TrackDefinition } from './track/types';
import { HudController } from './ui/HudController';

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
  const playerTeam = teamsData.teams[0]; // Default: Papaya Apex GP

  // 1. Pure simulation core (1600 samples for high-fidelity real Imola chicanes)
  const trackSpline = new TrackSpline(trackDef, 1600);
  const carPhysics = new CarPhysics(trackSpline);
  const initialBindings = loadKeyBindings();
  const inputManager = new InputManager(initialBindings);

  // 2. Three.js renderer & clean low-poly scene
  const canvas = document.getElementById('game-canvas') as HTMLCanvasElement;
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  renderer.setSize(window.innerWidth, window.innerHeight);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x88b4dc);
  scene.fog = new THREE.Fog(0x88b4dc, 320, 1450);

  const hemiLight = new THREE.HemisphereLight(0xf0f9ff, 0x334155, 1.15);
  scene.add(hemiLight);

  const sunLight = new THREE.DirectionalLight(0xfffbeb, 1.45);
  sunLight.position.set(320, 460, -240);
  scene.add(sunLight);

  const trackVisuals = buildTrackVisuals(trackSpline);
  scene.add(trackVisuals.group);

  const carVisuals = buildCarVisuals(
    playerTeam.colors.primary,
    playerTeam.colors.secondary
  );
  scene.add(carVisuals.root);

  const camera = new THREE.PerspectiveCamera(
    62,
    window.innerWidth / window.innerHeight,
    0.2,
    2400
  );
  const cameraController = new CameraController();

  // 3. Audio & HUD
  const audioEngine = new AudioEngine();
  let brakingLineVisible = true;
  let audioUnlocked = false;
  let lastDevice: 'keyboard' | 'gamepad' = 'keyboard';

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

  const hud = new HudController(trackSpline, playerTeam.shortName, initialBindings, {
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
    onBindingsChanged: (nextBindings) => {
      inputManager.setBindings(nextBindings);
    },
    onSettingsOpenChanged: (open) => {
      inputManager.setInputPaused(open);
    },
  });

  window.addEventListener('resize', () => {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
  });

  // 4. Fixed-timestep simulation + render loop
  let frameRenderCounter = 0;

  const loop = new GameLoop(
    (dt) => {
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

      cameraController.update(camera, s, 1 / 60);

      // Update dynamic braking line colors every 4 frames for efficiency
      if (brakingLineVisible && frameRenderCounter % 4 === 0) {
        trackVisuals.updateBrakingLineColors(s.speedMps);
      }
      frameRenderCounter++;

      audioEngine.update(s);
      hud.update(s, cameraController.mode, lastDevice);

      renderer.render(scene, camera);
    }
  );

  loop.start();
}

void bootstrap();
