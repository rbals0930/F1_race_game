import { loadKeyBindings, type KeyAction, type KeyBindings } from './KeyBindings';

export interface ControlInput {
  steer: number; // -1 (left) to +1 (right)
  throttle: number; // 0 to 1
  brake: number; // 0 to 1
  shiftUpPressed: boolean;
  shiftDownPressed: boolean;
  cameraTogglePressed: boolean;
  lineTogglePressed: boolean;
  gearModeTogglePressed: boolean;
  resetPressed: boolean;
  activeDevice: 'keyboard' | 'gamepad';
  anyInputTriggered: boolean;
}

export class InputManager {
  private keysDown = new Set<string>();
  private prevGamepadButtons = new Map<number, boolean>();
  private bindings: KeyBindings;
  private boundCodes = new Set<string>();
  private inputPaused = false;

  private queuedActions = {
    shiftUp: false,
    shiftDown: false,
    cameraToggle: false,
    lineToggle: false,
    gearModeToggle: false,
    reset: false,
    anyKey: false,
  };

  private smoothedSteer = 0;
  private smoothedThrottle = 0;
  private smoothedBrake = 0;
  private activeDevice: 'keyboard' | 'gamepad' = 'keyboard';

  constructor(initialBindings?: KeyBindings) {
    this.bindings = initialBindings ? { ...initialBindings } : loadKeyBindings();
    this.rebuildBoundCodes();
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', this.onBlur);
  }

  private rebuildBoundCodes(): void {
    this.boundCodes = new Set(Object.values(this.bindings));
  }

  public getBindings(): KeyBindings {
    return { ...this.bindings };
  }

  public setBindings(next: KeyBindings): void {
    this.bindings = { ...next };
    this.rebuildBoundCodes();
  }

  public setInputPaused(paused: boolean): void {
    this.inputPaused = paused;
    if (paused) {
      this.resetState();
    }
  }

  public resetState(): void {
    this.keysDown.clear();
    this.smoothedSteer = 0;
    this.smoothedThrottle = 0;
    this.smoothedBrake = 0;
    this.queuedActions.shiftUp = false;
    this.queuedActions.shiftDown = false;
    this.queuedActions.cameraToggle = false;
    this.queuedActions.lineToggle = false;
    this.queuedActions.gearModeToggle = false;
    this.queuedActions.reset = false;
  }

  public dispose(): void {
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    window.removeEventListener('blur', this.onBlur);
  }

  private onBlur = (): void => {
    this.keysDown.clear();
  };

  private onKeyDown = (e: KeyboardEvent): void => {
    if (this.inputPaused) return;

    const code = e.code;
    if (
      code === 'ArrowUp' ||
      code === 'ArrowDown' ||
      code === 'ArrowLeft' ||
      code === 'ArrowRight' ||
      code === 'Space' ||
      this.boundCodes.has(code)
    ) {
      e.preventDefault();
    }

    this.activeDevice = 'keyboard';
    this.queuedActions.anyKey = true;

    if (!e.repeat) {
      if (code === this.bindings.camera) this.queuedActions.cameraToggle = true;
      if (code === this.bindings.brakingLine) this.queuedActions.lineToggle = true;
      if (code === this.bindings.gearMode) this.queuedActions.gearModeToggle = true;
      if (code === this.bindings.reset) this.queuedActions.reset = true;
      if (code === this.bindings.shiftUp) this.queuedActions.shiftUp = true;
      if (code === this.bindings.shiftDown) this.queuedActions.shiftDown = true;
    }

    this.keysDown.add(code);
  };

  private onKeyUp = (e: KeyboardEvent): void => {
    this.keysDown.delete(e.code);
  };

  private isActionHeld(action: KeyAction, fallbackArrow?: string): boolean {
    if (this.keysDown.has(this.bindings[action])) return true;
    if (
      fallbackArrow &&
      !this.isKeyBoundElsewhere(fallbackArrow, action) &&
      this.keysDown.has(fallbackArrow)
    ) {
      return true;
    }
    return false;
  }

  private isKeyBoundElsewhere(code: string, currentAction: KeyAction): boolean {
    for (const [act, bound] of Object.entries(this.bindings)) {
      if (act !== currentAction && bound === code) return true;
    }
    return false;
  }

  public poll(dt: number, speedMps: number): ControlInput {
    if (this.inputPaused) {
      return {
        steer: 0,
        throttle: 0,
        brake: 0,
        shiftUpPressed: false,
        shiftDownPressed: false,
        cameraTogglePressed: false,
        lineTogglePressed: false,
        gearModeTogglePressed: false,
        resetPressed: false,
        activeDevice: this.activeDevice,
        anyInputTriggered: false,
      };
    }

    // 1. Poll keyboard raw inputs (Space is no longer hardcoded to brake!)
    const kbThrottle = this.isActionHeld('throttle', 'ArrowUp') ? 1 : 0;
    const kbBrake = this.isActionHeld('brake', 'ArrowDown') ? 1 : 0;
    const kbLeft = this.isActionHeld('steerLeft', 'ArrowLeft') ? 1 : 0;
    const kbRight = this.isActionHeld('steerRight', 'ArrowRight') ? 1 : 0;
    const kbRawSteer = kbRight - kbLeft;

    // 2. Poll Web Gamepad API
    let gpSteer = 0;
    let gpThrottle = 0;
    let gpBrake = 0;
    let gpActive = false;

    const gamepads = navigator.getGamepads ? navigator.getGamepads() : [];
    const gp = gamepads.find((g): g is Gamepad => Boolean(g && g.connected));
    if (gp) {
      const rawAxis = gp.axes[0] ?? 0;
      const deadzone = 0.08;
      if (Math.abs(rawAxis) > deadzone) {
        const norm = (Math.abs(rawAxis) - deadzone) / (1 - deadzone);
        gpSteer = Math.sign(rawAxis) * Math.pow(norm, 1.35);
      }

      gpThrottle = gp.buttons[7]?.value ?? 0; // RT
      gpBrake = gp.buttons[6]?.value ?? 0; // LT

      const pressedJustNow = (btnIdx: number): boolean => {
        const isDown = Boolean(gp.buttons[btnIdx]?.pressed);
        const wasDown = this.prevGamepadButtons.get(btnIdx) ?? false;
        this.prevGamepadButtons.set(btnIdx, isDown);
        return isDown && !wasDown;
      };

      if (pressedJustNow(3)) this.queuedActions.cameraToggle = true; // Y / Triangle
      if (pressedJustNow(2)) this.queuedActions.lineToggle = true; // X / Square
      if (pressedJustNow(1)) this.queuedActions.reset = true; // B / Circle
      if (pressedJustNow(5)) this.queuedActions.shiftUp = true; // RB
      if (pressedJustNow(4)) this.queuedActions.shiftDown = true; // LB
      if (pressedJustNow(9)) this.queuedActions.gearModeToggle = true; // Start

      if (Math.abs(gpSteer) > 0.02 || gpThrottle > 0.05 || gpBrake > 0.05) {
        gpActive = true;
        this.activeDevice = 'gamepad';
        this.queuedActions.anyKey = true;
      }
    }

    // 3. Combine & apply speed-sensitive steering smoothing for keyboard
    let finalSteer: number;
    let finalThrottle: number;
    let finalBrake: number;

    if (
      gpActive ||
      (this.activeDevice === 'gamepad' &&
        kbRawSteer === 0 &&
        kbThrottle === 0 &&
        kbBrake === 0)
    ) {
      finalSteer = gpSteer;
      finalThrottle = gpThrottle;
      finalBrake = gpBrake;
      this.smoothedSteer = gpSteer;
      this.smoothedThrottle = gpThrottle;
      this.smoothedBrake = gpBrake;
    } else {
      const speedKmh = speedMps * 3.6;
      const speedSteerCap = Math.max(0.42, 1.0 - (speedKmh / 340) * 0.58);
      const targetSteer = kbRawSteer * speedSteerCap;

      const steerRate = kbRawSteer !== 0 ? 5.8 : 9.5;
      const alphaSteer = Math.min(1, dt * steerRate);
      this.smoothedSteer += (targetSteer - this.smoothedSteer) * alphaSteer;

      const pedalRate = Math.min(1, dt * 11);
      this.smoothedThrottle += (kbThrottle - this.smoothedThrottle) * pedalRate;
      this.smoothedBrake += (kbBrake - this.smoothedBrake) * pedalRate;

      finalSteer = this.smoothedSteer;
      finalThrottle = this.smoothedThrottle;
      finalBrake = this.smoothedBrake;
    }

    const out: ControlInput = {
      steer: Math.max(-1, Math.min(1, finalSteer)),
      throttle: Math.max(0, Math.min(1, finalThrottle)),
      brake: Math.max(0, Math.min(1, finalBrake)),
      shiftUpPressed: this.queuedActions.shiftUp,
      shiftDownPressed: this.queuedActions.shiftDown,
      cameraTogglePressed: this.queuedActions.cameraToggle,
      lineTogglePressed: this.queuedActions.lineToggle,
      gearModeTogglePressed: this.queuedActions.gearModeToggle,
      resetPressed: this.queuedActions.reset,
      activeDevice: this.activeDevice,
      anyInputTriggered: this.queuedActions.anyKey,
    };

    this.queuedActions.shiftUp = false;
    this.queuedActions.shiftDown = false;
    this.queuedActions.cameraToggle = false;
    this.queuedActions.lineToggle = false;
    this.queuedActions.gearModeToggle = false;
    this.queuedActions.reset = false;
    this.queuedActions.anyKey = false;

    return out;
  }
}
