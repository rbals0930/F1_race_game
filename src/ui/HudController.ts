import {
  DEFAULT_KEY_BINDINGS,
  KEY_ACTION_LABELS,
  KEY_ACTION_ORDER,
  formatKeyCode,
  saveKeyBindings,
  type KeyAction,
  type KeyBindings,
} from '../input/KeyBindings';
import type { CarState } from '../physics/CarPhysics';
import type { CameraMode } from '../render/CameraController';
import { TrackSpline } from '../track/TrackSpline';
import type { SurfaceType } from '../track/types';

function formatTime(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  const ms = Math.floor((seconds % 1) * 1000);
  return `${mins}:${secs.toString().padStart(2, '0')}.${ms.toString().padStart(3, '0')}`;
}

function formatSector(seconds: number | null): string {
  if (seconds === null) return '--.--';
  return seconds.toFixed(2);
}

const SURFACE_LABEL: Record<SurfaceType, { text: string; cls: string }> = {
  asphalt: { text: 'ASPHALT', cls: 'surface-asphalt' },
  kerb: { text: 'KERB', cls: 'surface-kerb' },
  grass: { text: 'GRASS', cls: 'surface-grass' },
  gravel: { text: 'GRAVEL', cls: 'surface-gravel' },
};

export interface HudCallbacks {
  onToggleCamera: () => void;
  onToggleLine: () => void;
  onToggleGearMode: () => void;
  onToggleMute: () => void;
  onReset: () => void;
  onReturnToLobby: () => void;
  onBindingsChanged: (bindings: KeyBindings) => void;
  onSettingsOpenChanged: (open: boolean) => void;
  isSettingsShortcutAllowed: () => boolean;
}

export class HudController {
  private readonly hudRoot = document.getElementById('hud')!;
  private readonly lapEl = document.getElementById('hud-lap')!;
  private readonly currentLapEl = document.getElementById('hud-current-lap')!;
  private readonly bestLapEl = document.getElementById('hud-best-lap')!;
  private readonly lastLapEl = document.getElementById('hud-last-lap')!;
  private readonly s1El = document.getElementById('hud-s1')!;
  private readonly s2El = document.getElementById('hud-s2')!;
  private readonly s3El = document.getElementById('hud-s3')!;
  private readonly surfaceEl = document.getElementById('hud-surface')!;
  private readonly teamPillEl = document.getElementById('hud-team-pill')!;

  private readonly cameraBadgeEl = document.getElementById('hud-camera-badge')!;
  private readonly inputBadgeEl = document.getElementById('hud-input-badge')!;
  private readonly speedEl = document.getElementById('hud-speed')!;
  private readonly gearEl = document.getElementById('hud-gear')!;
  private readonly gearModeEl = document.getElementById('hud-gear-mode')!;
  private readonly throttleBarEl = document.getElementById('hud-throttle-bar')!;
  private readonly brakeBarEl = document.getElementById('hud-brake-bar')!;
  private readonly rpmLedEls: HTMLDivElement[] = [];

  private readonly btnCam = document.getElementById('btn-cam')!;
  private readonly btnLine = document.getElementById('btn-line')!;
  private readonly btnGearMode = document.getElementById('btn-gear-mode')!;
  private readonly btnMute = document.getElementById('btn-mute')!;
  private readonly btnReset = document.getElementById('btn-reset')!;
  private readonly btnKeys = document.getElementById('btn-keys')!;
  private readonly btnLobby = document.getElementById('btn-lobby')!;
  private readonly hintBanner = document.getElementById('controls-hint')!;

  private readonly settingsModal = document.getElementById('settings-modal')!;
  private readonly keybindListEl = document.getElementById('keybind-list')!;
  private readonly btnSettingsClose = document.getElementById('btn-settings-close')!;
  private readonly btnKeysDefault = document.getElementById('btn-keys-default')!;
  private readonly btnKeysDone = document.getElementById('btn-keys-done')!;

  private readonly minimapCanvas = document.getElementById('minimap-canvas') as HTMLCanvasElement;
  private readonly minimapCtx = this.minimapCanvas.getContext('2d')!;
  private readonly minimapPoints: { x: number; y: number }[] = [];
  private minimapTransform = { minX: 0, minZ: 0, scale: 1, offsetX: 0, offsetY: 0 };

  private bindings: KeyBindings;
  private settingsOpen = false;
  private capturingAction: KeyAction | null = null;
  private keybindButtons = new Map<KeyAction, HTMLButtonElement>();
  private readonly callbacks: HudCallbacks;

  constructor(
    track: TrackSpline,
    teamShortName: string,
    initialBindings: KeyBindings,
    callbacks: HudCallbacks
  ) {
    this.bindings = { ...initialBindings };
    this.callbacks = callbacks;
    this.teamPillEl.textContent = teamShortName;

    // Build 15 RPM LEDs
    const rpmContainer = document.getElementById('hud-rpm-leds')!;
    rpmContainer.innerHTML = '';
    for (let i = 0; i < 15; i++) {
      const led = document.createElement('div');
      led.className = 'rpm-led';
      rpmContainer.appendChild(led);
      this.rpmLedEls.push(led);
    }

    // Precompute minimap projection
    this.prepareMinimap(track);

    this.btnCam.addEventListener('click', callbacks.onToggleCamera);
    this.btnLine.addEventListener('click', callbacks.onToggleLine);
    this.btnGearMode.addEventListener('click', callbacks.onToggleGearMode);
    this.btnMute.addEventListener('click', callbacks.onToggleMute);
    this.btnReset.addEventListener('click', callbacks.onReset);
    this.btnLobby.addEventListener('click', callbacks.onReturnToLobby);

    // Settings Modal Listeners
    this.btnKeys.addEventListener('click', () => this.toggleSettingsModal());
    this.btnSettingsClose.addEventListener('click', () => this.setSettingsOpen(false));
    this.btnKeysDone.addEventListener('click', () => this.setSettingsOpen(false));
    this.btnKeysDefault.addEventListener('click', () => this.resetDefaultBindings());
    this.settingsModal.addEventListener('click', (e) => {
      if (e.target === this.settingsModal) {
        this.setSettingsOpen(false);
      }
    });
    window.addEventListener('keydown', this.onGlobalKeyDown, { capture: true });

    this.buildKeybindRows();
    this.refreshBindingsDisplay();
  }

  private onGlobalKeyDown = (e: KeyboardEvent): void => {
    if (e.code === 'Escape') {
      if (this.capturingAction) {
        e.preventDefault();
        e.stopPropagation();
        this.capturingAction = null;
        this.refreshKeybindButtons();
      } else if (this.settingsOpen) {
        e.preventDefault();
        e.stopPropagation();
        this.setSettingsOpen(false);
      } else if (this.callbacks.isSettingsShortcutAllowed()) {
        e.preventDefault();
        e.stopPropagation();
        this.setSettingsOpen(true);
      }
      return;
    }

    if (this.settingsOpen && this.capturingAction) {
      e.preventDefault();
      e.stopPropagation();
      this.assignKeyToAction(this.capturingAction, e.code);
    }
  };

  public isSettingsOpen(): boolean {
    return this.settingsOpen;
  }

  public openSettings(): void {
    this.setSettingsOpen(true);
  }

  public setVisible(visible: boolean): void {
    this.hudRoot.classList.toggle('hidden', !visible);
  }

  public setTeamDisplay(teamShortName: string, driverCode: string, primaryHex: string): void {
    this.teamPillEl.textContent = `${teamShortName} · ${driverCode}`;
    this.teamPillEl.style.borderColor = primaryHex;
    this.teamPillEl.style.color = '#f8fafc';
    this.teamPillEl.style.backgroundColor = `${primaryHex}44`;
  }

  private toggleSettingsModal(): void {
    this.setSettingsOpen(!this.settingsOpen);
  }

  private setSettingsOpen(open: boolean): void {
    this.settingsOpen = open;
    this.capturingAction = null;
    this.settingsModal.classList.toggle('hidden', !open);
    this.btnKeys.classList.toggle('active', open);
    this.refreshKeybindButtons();
    this.callbacks.onSettingsOpenChanged(open);
  }

  private buildKeybindRows(): void {
    this.keybindListEl.innerHTML = '';
    this.keybindButtons.clear();

    for (const action of KEY_ACTION_ORDER) {
      const row = document.createElement('div');
      row.className = 'keybind-row';

      const label = document.createElement('span');
      label.className = 'keybind-label';
      label.textContent = KEY_ACTION_LABELS[action];

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'keybind-btn';
      btn.addEventListener('click', () => {
        this.capturingAction = this.capturingAction === action ? null : action;
        this.refreshKeybindButtons();
      });

      row.append(label, btn);
      this.keybindListEl.appendChild(row);
      this.keybindButtons.set(action, btn);
    }
  }

  private assignKeyToAction(action: KeyAction, newCode: string): void {
    const prevCode = this.bindings[action];
    // If another action already uses newCode, swap keys cleanly
    for (const other of KEY_ACTION_ORDER) {
      if (other !== action && this.bindings[other] === newCode) {
        this.bindings[other] = prevCode;
      }
    }
    this.bindings[action] = newCode;
    this.capturingAction = null;
    saveKeyBindings(this.bindings);
    this.callbacks.onBindingsChanged({ ...this.bindings });
    this.refreshBindingsDisplay();
  }

  private resetDefaultBindings(): void {
    this.bindings = { ...DEFAULT_KEY_BINDINGS };
    this.capturingAction = null;
    saveKeyBindings(this.bindings);
    this.callbacks.onBindingsChanged({ ...this.bindings });
    this.refreshBindingsDisplay();
  }

  private refreshKeybindButtons(): void {
    for (const action of KEY_ACTION_ORDER) {
      const btn = this.keybindButtons.get(action);
      if (!btn) continue;
      if (this.capturingAction === action) {
        btn.textContent = '키를 누르세요...';
        btn.classList.add('listening');
      } else {
        btn.textContent = formatKeyCode(this.bindings[action]);
        btn.classList.remove('listening');
      }
    }
  }

  private refreshBindingsDisplay(): void {
    this.refreshKeybindButtons();

    const k = (act: KeyAction) => formatKeyCode(this.bindings[act]);
    this.btnCam.textContent = `CAM [${k('camera')}]`;
    this.btnLine.textContent = `LINE [${k('brakingLine')}]`;
    this.btnReset.textContent = `RESET [${k('reset')}]`;

    this.hintBanner.innerHTML =
      `<strong>CONTROLS:</strong> ` +
      `${k('throttle')} 가속 · ${k('brake')} 브레이크 · ${k('steerLeft')}/${k('steerRight')} 조향 · ` +
      `${k('camera')} 시점 · ${k('brakingLine')} 라인 · ${k('gearMode')} 자동/수동(${k('shiftUp')}/${k('shiftDown')}) · ` +
      `${k('reset')} 복귀 · ESC 키 설정 ` +
      `<span class="audio-hint">(아무 키나 클릭 시 엔진 사운드 활성화)</span>`;
  }

  private prepareMinimap(track: TrackSpline): void {
    const w = this.minimapCanvas.width;
    const h = this.minimapCanvas.height;
    const pad = 16;

    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;

    for (const s of track.samples) {
      if (s.position.x < minX) minX = s.position.x;
      if (s.position.x > maxX) maxX = s.position.x;
      if (s.position.z < minZ) minZ = s.position.z;
      if (s.position.z > maxZ) maxZ = s.position.z;
    }

    const spanX = maxX - minX || 1;
    const spanZ = maxZ - minZ || 1;
    const scale = Math.min((w - pad * 2) / spanX, (h - pad * 2) / spanZ);
    const offsetX = (w - spanX * scale) / 2;
    const offsetY = (h - spanZ * scale) / 2;

    this.minimapTransform = { minX, minZ, scale, offsetX, offsetY };
    for (let i = 0; i < track.samples.length; i += 4) {
      const p = track.samples[i].position;
      this.minimapPoints.push({
        x: offsetX + (p.x - minX) * scale,
        y: offsetY + (p.z - minZ) * scale,
      });
    }
  }

  public fadeHintBanner(): void {
    this.hintBanner.classList.add('faded');
  }

  public setLineButtonActive(active: boolean): void {
    this.btnLine.classList.toggle('active', active);
  }

  public setMuteButtonState(muted: boolean): void {
    this.btnMute.textContent = muted ? 'MUTED' : 'AUDIO ON';
    this.btnMute.classList.toggle('active', !muted);
  }

  public update(
    car: CarState,
    cameraMode: CameraMode,
    activeDevice: 'keyboard' | 'gamepad'
  ): void {
    this.lapEl.textContent = String(car.lap);
    this.currentLapEl.textContent = formatTime(car.currentLapTime);
    this.bestLapEl.textContent = car.bestLapTime !== null ? formatTime(car.bestLapTime) : '--:--.---';
    this.lastLapEl.textContent = car.lastLapTime !== null ? formatTime(car.lastLapTime) : '--:--.---';

    this.updateSectorPill(this.s1El, 1, car.sectorTimes[0]);
    this.updateSectorPill(this.s2El, 2, car.sectorTimes[1]);
    this.updateSectorPill(this.s3El, 3, car.sectorTimes[2]);

    const surf = SURFACE_LABEL[car.surface];
    this.surfaceEl.textContent = surf.text;
    this.surfaceEl.className = `surface-badge ${surf.cls}`;

    this.cameraBadgeEl.textContent = `CAM: ${cameraMode === 'TOP' ? 'TOP VIEW' : cameraMode === 'TCAM' ? 'T-CAM' : 'CHASE'}`;
    this.inputBadgeEl.textContent = activeDevice === 'gamepad' ? 'GAMEPAD' : 'KEYBOARD';

    this.speedEl.textContent = String(Math.round(car.speedMps * 3.6));
    this.gearEl.textContent = car.gear === -1 ? 'R' : car.gear === 0 ? 'N' : String(car.gear);
    this.gearModeEl.textContent = car.autoGear ? 'AUTO' : 'MANUAL';
    this.btnGearMode.textContent = `${car.autoGear ? 'AUTO' : 'MANUAL'} [${formatKeyCode(this.bindings.gearMode)}]`;
    this.btnGearMode.classList.toggle('active', !car.autoGear);

    this.throttleBarEl.style.height = `${Math.round(car.throttle * 100)}%`;
    this.brakeBarEl.style.height = `${Math.round(car.brake * 100)}%`;

    const rpmFrac = Math.max(0, Math.min(1, (car.rpm - 4500) / 9000));
    const litCount = Math.round(rpmFrac * 15);
    for (let i = 0; i < 15; i++) {
      const led = this.rpmLedEls[i];
      if (i < litCount) {
        led.className =
          i < 5 ? 'rpm-led on-green' : i < 10 ? 'rpm-led on-red' : 'rpm-led on-blue';
      } else {
        led.className = 'rpm-led';
      }
    }

    this.drawMinimap(car.x, car.z);
  }

  private updateSectorPill(el: HTMLElement, idx: number, time: number | null): void {
    el.textContent = `S${idx} ${formatSector(time)}`;
    el.classList.toggle('recorded', time !== null);
  }

  private drawMinimap(carX: number, carZ: number): void {
    const ctx = this.minimapCtx;
    const w = this.minimapCanvas.width;
    const h = this.minimapCanvas.height;
    ctx.clearRect(0, 0, w, h);

    if (this.minimapPoints.length === 0) return;

    ctx.beginPath();
    ctx.moveTo(this.minimapPoints[0].x, this.minimapPoints[0].y);
    for (let i = 1; i < this.minimapPoints.length; i++) {
      ctx.lineTo(this.minimapPoints[i].x, this.minimapPoints[i].y);
    }
    ctx.closePath();
    ctx.lineWidth = 4;
    ctx.strokeStyle = 'rgba(226, 232, 240, 0.55)';
    ctx.stroke();

    // Start/Finish marker
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(this.minimapPoints[0].x - 2.5, this.minimapPoints[0].y - 2.5, 5, 5);

    // Player dot
    const { minX, minZ, scale, offsetX, offsetY } = this.minimapTransform;
    const px = offsetX + (carX - minX) * scale;
    const py = offsetY + (carZ - minZ) * scale;

    ctx.beginPath();
    ctx.arc(px, py, 5, 0, Math.PI * 2);
    ctx.fillStyle = '#ff8000';
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = '#ffffff';
    ctx.stroke();
  }
}
