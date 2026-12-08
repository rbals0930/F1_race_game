import {
  DEFAULT_DRIVING_ASSIST,
  type DrivingAssistLevel,
} from './DrivingAssistConfig';
import {
  cloneGamepadSettings,
  findActiveGamepad,
  formatGamepadName,
  isSwitchProLikeGamepad,
  loadGamepadSettings,
  type GamepadSettings,
  type GamepadTriggerSource,
} from './GamepadConfig';
import { loadKeyBindings, type KeyAction, type KeyBindings } from './KeyBindings';

export type QteDirection = 'UP' | 'DOWN' | 'LEFT' | 'RIGHT';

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
  pitTirePressed?: boolean;
  pitBoxPressed?: boolean;
  strategy1Pressed?: boolean;
  strategy2Pressed?: boolean;
  /** 피트 페널티/미예약 QTE 1단계 방향 단발 입력 */
  qteDirPressed?: QteDirection | null;
  /** 피트 페널티/미예약 QTE 2단계 타이밍 바 액션 입력 */
  qteActionPressed?: boolean;
  pausePressed: boolean;
  activeDevice: 'keyboard' | 'gamepad';
  anyInputTriggered: boolean;
}

export type GamepadConnectionListener = (connected: boolean, name: string | null) => void;

/** 트리거 캘리브레이션 시작 시점의 축/버튼 기준값 스냅샷 */
export interface TriggerCaptureBaseline {
  axes: number[];
  buttons: number[];
}

/** 설정 모달 내 실시간 입력 모니터 표시용 텔레메트리 */
export interface GamepadLiveTelemetry {
  connected: boolean;
  name: string | null;
  mapping: string;
  isSwitchMode: boolean;
  isAnalogDetected: boolean;
  steer: number;
  throttle: number;
  brake: number;
  rawTriggerInfo: string;
}

/**
 * 키보드(속도 감응 조향 보정)와 Web Gamepad API 입력을 통합 폴링하는 매니저.
 * 표준 버튼 및 비표준 축 기반 아날로그 트리거 자동 감지, 캘리브레이션, 연결 감지를 지원한다.
 */
export class InputManager {
  private keysDown = new Set<string>();
  private prevGamepadButtons = new Map<number, boolean>();
  private axisObservedNegative = new Set<number>();
  private observedAnalogTrigger = false;
  private bindings: KeyBindings;
  private gamepadSettings: GamepadSettings;
  private drivingAssist: DrivingAssistLevel = DEFAULT_DRIVING_ASSIST;
  private boundCodes = new Set<string>();
  private inputPaused = false;

  private connectionListeners: GamepadConnectionListener[] = [];
  private lastConnected = false;
  private lastGamepadName: string | null = null;

  private queuedActions = {
    shiftUp: false,
    shiftDown: false,
    cameraToggle: false,
    lineToggle: false,
    gearModeToggle: false,
    reset: false,
    pitTire: false,
    pitBox: false,
    strategy1: false,
    strategy2: false,
    qteDir: null as QteDirection | null,
    qteAction: false,
    pause: false,
    anyKey: false,
  };

  private smoothedSteer = 0;
  private smoothedThrottle = 0;
  private smoothedBrake = 0;
  private activeDevice: 'keyboard' | 'gamepad' = 'keyboard';

  constructor(initialBindings?: KeyBindings, initialGamepadSettings?: GamepadSettings) {
    this.bindings = initialBindings ? { ...initialBindings } : loadKeyBindings();
    this.gamepadSettings = initialGamepadSettings
      ? cloneGamepadSettings(initialGamepadSettings)
      : loadGamepadSettings();
    this.rebuildBoundCodes();

    // 부팅 시점에 이미 연결되어 있는 컨트롤러 상태를 동기화한다.
    const initialGp = this.findConnectedGamepad();
    this.lastConnected = Boolean(initialGp);
    this.lastGamepadName = initialGp ? formatGamepadName(initialGp.id) : null;
    if (initialGp) {
      this.observeGamepadAxes(initialGp);
    }

    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('blur', this.onBlur);
    window.addEventListener('gamepadconnected', this.onGamepadEvent);
    window.addEventListener('gamepaddisconnected', this.onGamepadEvent);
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

  /** 키보드·게임패드 공용 주행 조작 보정 단계를 설정한다. */
  public setDrivingAssist(level: DrivingAssistLevel): void {
    this.drivingAssist = level;
  }

  public getGamepadSettings(): GamepadSettings {
    return cloneGamepadSettings(this.gamepadSettings);
  }

  public setGamepadSettings(next: GamepadSettings): void {
    this.gamepadSettings = cloneGamepadSettings(next);
  }

  public onGamepadConnectionChange(listener: GamepadConnectionListener): void {
    this.connectionListeners.push(listener);
  }

  public getConnectedGamepadName(): string | null {
    return this.lastGamepadName;
  }

  public isGamepadConnected(): boolean {
    return this.lastConnected;
  }

  /** 현재 연결된 컨트롤러가 Switch Pro 모드(디지털 트리거) 계열인지 판별한다. */
  public isConnectedGamepadSwitchMode(): boolean {
    const gp = this.findConnectedGamepad();
    return gp ? isSwitchProLikeGamepad(gp.id) : false;
  }

  private findConnectedGamepad(): Gamepad | null {
    return findActiveGamepad();
  }

  private onGamepadEvent = (): void => {
    this.pollConnectionStatus();
  };

  /** 비표준 컨트롤러의 축 트리거(-1.0 휴지 상태)를 오탐 없이 판별하기 위해 음수 도달 축을 기록한다. */
  private observeGamepadAxes(gp: Gamepad): void {
    for (let i = 0; i < gp.axes.length; i++) {
      if ((gp.axes[i] ?? 0) <= -0.82) {
        this.axisObservedNegative.add(i);
      }
    }
  }

  /** 컨트롤러 연결/해제 상태 변화를 확인하고 변경 시 등록된 리스너에 알린다. */
  public pollConnectionStatus(): void {
    const gp = this.findConnectedGamepad();
    const nowConnected = Boolean(gp);
    const nowName = gp ? formatGamepadName(gp.id) : null;

    if (gp) {
      this.observeGamepadAxes(gp);
    }

    if (nowConnected !== this.lastConnected || nowName !== this.lastGamepadName) {
      this.lastConnected = nowConnected;
      this.lastGamepadName = nowName;
      this.observedAnalogTrigger = false;
      if (!nowConnected) {
        this.prevGamepadButtons.clear();
        this.axisObservedNegative.clear();
      }
      for (const listener of this.connectionListeners) {
        listener(nowConnected, nowName);
      }
    }
  }

  /** 스틱 조향값에 데드존과 감도 커브를 적용한다. */
  private computeGamepadSteer(gp: Gamepad): number {
    const rawAxis = gp.axes[0] ?? 0;
    const deadzone = Math.max(0, Math.min(0.25, this.gamepadSettings.deadzone));
    const exponent = Math.max(1.0, Math.min(2.5, this.gamepadSettings.steeringExponent));

    if (Math.abs(rawAxis) <= deadzone) return 0;
    const denom = Math.max(0.05, 1 - deadzone);
    const norm = Math.min(1, (Math.abs(rawAxis) - deadzone) / denom);
    return Math.sign(rawAxis) * Math.pow(norm, exponent);
  }

  /** 표준 버튼 또는 비표준 축 기반 트리거 값을 0.0~1.0으로 읽고 트리거 데드존을 적용한다. */
  private readTriggerValue(
    gp: Gamepad,
    source: GamepadTriggerSource,
    role: 'throttle' | 'brake'
  ): number {
    let rawVal = 0;

    if (source.kind === 'button') {
      rawVal = gp.buttons[source.index]?.value ?? 0;
    } else if (source.kind === 'axis') {
      const axisRaw = gp.axes[source.index] ?? source.rest;
      if (source.rest === -1 && source.direction === 1) {
        rawVal = (axisRaw + 1) * 0.5;
      } else if (source.rest === 1 && source.direction === -1) {
        rawVal = (1 - axisRaw) * 0.5;
      } else if (source.rest === 0 && source.direction === 1) {
        rawVal = Math.max(0, axisRaw);
      } else if (source.rest === 0 && source.direction === -1) {
        rawVal = Math.max(0, -axisRaw);
      }
    } else {
      // auto 모드: 표준 매핑 버튼을 우선 읽고, 비표준 축 트리거가 관측되면 자동 폴백한다.
      const btnIdx = role === 'throttle' ? 7 : 6;
      const btnVal = gp.buttons[btnIdx]?.value ?? 0;

      if (gp.mapping === 'standard' && gp.buttons.length > 7) {
        rawVal = btnVal;
        // 일부 드라이버가 standard로 보고하면서 버튼 값이 0이고 axes[4]/[5]로 트리거를 내보내는 경우 보완
        if (
          rawVal <= 0.01 &&
          gp.axes.length >= 6 &&
          (this.axisObservedNegative.has(4) || this.axisObservedNegative.has(5))
        ) {
          const axisIdx = role === 'throttle' ? 5 : 4;
          const axisVal = ((gp.axes[axisIdx] ?? -1) + 1) * 0.5;
          if (axisVal > 0.03) rawVal = axisVal;
        }
      } else if (
        gp.axes.length >= 6 &&
        (this.axisObservedNegative.has(5) || this.axisObservedNegative.has(4))
      ) {
        const axisIdx = role === 'throttle' ? 5 : 4;
        rawVal = ((gp.axes[axisIdx] ?? -1) + 1) * 0.5;
      } else if (
        gp.axes.length >= 5 &&
        (this.axisObservedNegative.has(4) || this.axisObservedNegative.has(3))
      ) {
        const axisIdx = role === 'throttle' ? 4 : 3;
        rawVal = ((gp.axes[axisIdx] ?? -1) + 1) * 0.5;
      } else {
        rawVal = btnVal;
      }
    }

    const clamped = Math.max(0, Math.min(1, rawVal));
    if (clamped > 0.05 && clamped < 0.95) {
      this.observedAnalogTrigger = true;
    }
    const dz = Math.max(0, Math.min(0.2, this.gamepadSettings.triggerDeadzone));
    if (clamped <= dz) return 0;
    return Math.min(1, (clamped - dz) / Math.max(0.1, 1 - dz));
  }

  /** 현재 눌린 패드 버튼을 스냅샷해 메뉴 전환 직후 오작동 입력을 방지한다. */
  public syncGamepadButtons(): void {
    this.prevGamepadButtons.clear();
    const gp = this.findConnectedGamepad();
    if (!gp) return;
    for (let i = 0; i < gp.buttons.length; i++) {
      this.prevGamepadButtons.set(i, Boolean(gp.buttons[i]?.pressed));
    }
    this.queuedActions.pause = false;
  }

  /** 현재 시점에 눌려 있는 패드 버튼 인덱스 집합을 반환한다 (버튼 리매핑 캡처 기준점). */
  public getPressedGamepadButtons(): Set<number> {
    const pressed = new Set<number>();
    const gp = this.findConnectedGamepad();
    if (!gp) return pressed;
    for (let i = 0; i < gp.buttons.length; i++) {
      if (gp.buttons[i]?.pressed) pressed.add(i);
    }
    return pressed;
  }

  /**
   * 설정 모달에서 새 패드 버튼 입력을 대기할 때 호출한다.
   * baselinePressed에 포함되지 않았던 버튼이 새로 눌리면 해당 버튼 인덱스를 반환한다.
   */
  public pollRawGamepadButtonPress(baselinePressed: Set<number>): number | null {
    const gp = this.findConnectedGamepad();
    if (!gp) return null;

    const maxButtons = Math.min(gp.buttons.length, 20);
    for (let i = 0; i < maxButtons; i++) {
      const isDown = Boolean(gp.buttons[i]?.pressed);
      if (!isDown) {
        baselinePressed.delete(i);
      } else if (!baselinePressed.has(i)) {
        return i;
      }
    }
    return null;
  }

  /** 트리거 캘리브레이션 시작 시 현재 연결된 컨트롤러의 축/버튼 상태를 스냅샷한다. */
  public captureTriggerBaseline(): TriggerCaptureBaseline {
    const gp = this.findConnectedGamepad();
    if (!gp) {
      return { axes: [], buttons: [] };
    }
    return {
      axes: gp.axes.map((v) => v ?? 0),
      buttons: gp.buttons.map((b) => b?.value ?? 0),
    };
  }

  /**
   * 설정 모달에서 트리거 입력을 대기할 때 호출한다.
   * 조향 축(axes[0])을 제외한 축 또는 버튼에서 0.55 이상의 변화가 감지되면 트리거 소스를 반환한다.
   */
  public pollRawTriggerCapture(baseline: TriggerCaptureBaseline): GamepadTriggerSource | null {
    const gp = this.findConnectedGamepad();
    if (!gp) return null;

    // 1. 아날로그 축 변화 감지 (axes[0] 좌우 조향 제외)
    for (let i = 1; i < gp.axes.length; i++) {
      const cur = gp.axes[i] ?? 0;
      const base = baseline.axes[i] ?? 0;
      if (Math.abs(cur - base) >= 0.55) {
        const rest: -1 | 0 | 1 = base <= -0.5 ? -1 : base >= 0.5 ? 1 : 0;
        const direction: 1 | -1 = cur > base ? 1 : -1;
        return { kind: 'axis', index: i, rest, direction };
      }
    }

    // 2. 버튼 값 변화 감지 (예: 표준 RT/LT 또는 디지털 트리거)
    const maxButtons = Math.min(gp.buttons.length, 20);
    for (let i = 0; i < maxButtons; i++) {
      const cur = gp.buttons[i]?.value ?? 0;
      const base = baseline.buttons[i] ?? 0;
      if (base > 0.2 && cur < 0.15) {
        baseline.buttons[i] = 0;
        continue;
      }
      if (cur - base >= 0.55) {
        return { kind: 'button', index: i };
      }
    }

    return null;
  }

  /** 설정 모달 실시간 모니터 표시를 위해 현재 패드 입력 상태와 원시 수치를 반환한다. */
  public getGamepadLiveTelemetry(): GamepadLiveTelemetry {
    const gp = this.findConnectedGamepad();
    if (!gp) {
      return {
        connected: false,
        name: null,
        mapping: '-',
        isSwitchMode: false,
        isAnalogDetected: false,
        steer: 0,
        throttle: 0,
        brake: 0,
        rawTriggerInfo: '컨트롤러 미연결',
      };
    }

    this.observeGamepadAxes(gp);
    const steer = this.computeGamepadSteer(gp);
    const throttle = this.readTriggerValue(gp, this.gamepadSettings.throttleTrigger, 'throttle');
    const brake = this.readTriggerValue(gp, this.gamepadSettings.brakeTrigger, 'brake');

    const b6 = (gp.buttons[6]?.value ?? 0).toFixed(2);
    const b7 = (gp.buttons[7]?.value ?? 0).toFixed(2);
    const axisSummaries: string[] = [];
    for (let i = 2; i < Math.min(gp.axes.length, 6); i++) {
      axisSummaries.push(`A${i}:${(gp.axes[i] ?? 0).toFixed(2)}`);
    }
    const mappingLabel = gp.mapping || 'non-standard';
    const rawTriggerInfo = `mapping=${mappingLabel} · LT(B6)=${b6} RT(B7)=${b7}${
      axisSummaries.length > 0 ? ` · ${axisSummaries.join(' ')}` : ''
    }`;

    return {
      connected: true,
      name: formatGamepadName(gp.id),
      mapping: mappingLabel,
      isSwitchMode: isSwitchProLikeGamepad(gp.id),
      isAnalogDetected: this.observedAnalogTrigger,
      steer,
      throttle,
      brake,
      rawTriggerInfo,
    };
  }

  public isInputPaused(): boolean {
    return this.inputPaused;
  }

  public setInputPaused(paused: boolean): void {
    if (this.inputPaused === paused) return;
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
    this.queuedActions.pitTire = false;
    this.queuedActions.pitBox = false;
    this.queuedActions.strategy1 = false;
    this.queuedActions.strategy2 = false;
    this.queuedActions.qteDir = null;
    this.queuedActions.qteAction = false;
    this.queuedActions.pause = false;
  }

  public dispose(): void {
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    window.removeEventListener('blur', this.onBlur);
    window.removeEventListener('gamepadconnected', this.onGamepadEvent);
    window.removeEventListener('gamepaddisconnected', this.onGamepadEvent);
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
      if (code === this.bindings.pitTire) this.queuedActions.pitTire = true;
      if (code === this.bindings.pitBox) this.queuedActions.pitBox = true;
      if (code === this.bindings.strategy1) this.queuedActions.strategy1 = true;
      if (code === this.bindings.strategy2) this.queuedActions.strategy2 = true;
      if (code === this.bindings.shiftUp) this.queuedActions.shiftUp = true;
      if (code === this.bindings.shiftDown) this.queuedActions.shiftDown = true;

      // 피트 QTE 단발 입력 캡처 (WASD / 화살표 / Space / Enter)
      if (code === 'KeyW' || code === 'ArrowUp') this.queuedActions.qteDir = 'UP';
      else if (code === 'KeyS' || code === 'ArrowDown') this.queuedActions.qteDir = 'DOWN';
      else if (code === 'KeyA' || code === 'ArrowLeft') this.queuedActions.qteDir = 'LEFT';
      else if (code === 'KeyD' || code === 'ArrowRight') this.queuedActions.qteDir = 'RIGHT';
      if (code === 'Space' || code === 'Enter') {
        if (code === 'Enter') e.preventDefault();
        this.queuedActions.qteAction = true;
      }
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
        pausePressed: false,
        activeDevice: this.activeDevice,
        anyInputTriggered: false,
      };
    }

    // 1. 키보드 입력 폴링
    const kbThrottle = this.isActionHeld('throttle', 'ArrowUp') ? 1 : 0;
    const kbBrake = this.isActionHeld('brake', 'ArrowDown') ? 1 : 0;
    const kbLeft = this.isActionHeld('steerLeft', 'ArrowLeft') ? 1 : 0;
    const kbRight = this.isActionHeld('steerRight', 'ArrowRight') ? 1 : 0;
    const kbRawSteer = kbRight - kbLeft;

    // 2. Web Gamepad API 폴링 (표준 버튼 + 비표준 축 트리거 자동 감지 및 사용자 매핑 적용)
    let gpSteer = 0;
    let gpThrottle = 0;
    let gpBrake = 0;
    let gpActive = false;

    const gp = this.findConnectedGamepad();
    if (gp) {
      this.observeGamepadAxes(gp);
      gpSteer = this.computeGamepadSteer(gp);
      gpThrottle = this.readTriggerValue(gp, this.gamepadSettings.throttleTrigger, 'throttle');
      gpBrake = this.readTriggerValue(gp, this.gamepadSettings.brakeTrigger, 'brake');

      // 모든 버튼의 에지(이번 프레임 새로 눌림) 상태를 1회만 계산해 중복 소비를 방지한다.
      const gpJustPressed = new Set<number>();
      for (let i = 0; i < gp.buttons.length; i++) {
        const isDown = Boolean(gp.buttons[i]?.pressed);
        const wasDown = this.prevGamepadButtons.get(i) ?? false;
        this.prevGamepadButtons.set(i, isDown);
        if (isDown && !wasDown) {
          gpJustPressed.add(i);
        }
      }

      const gb = this.gamepadSettings.buttonBindings;
      if (gpJustPressed.has(gb.camera)) this.queuedActions.cameraToggle = true;
      if (gpJustPressed.has(gb.brakingLine)) this.queuedActions.lineToggle = true;
      if (gpJustPressed.has(gb.reset)) this.queuedActions.reset = true;
      if (gpJustPressed.has(gb.pitTire)) this.queuedActions.pitTire = true;
      if (gpJustPressed.has(gb.pitBox)) this.queuedActions.pitBox = true;
      if (gpJustPressed.has(gb.strategy1)) this.queuedActions.strategy1 = true;
      if (gpJustPressed.has(gb.strategy2)) this.queuedActions.strategy2 = true;
      if (gpJustPressed.has(gb.shiftUp)) this.queuedActions.shiftUp = true;
      if (gpJustPressed.has(gb.shiftDown)) this.queuedActions.shiftDown = true;
      if (gpJustPressed.has(gb.gearMode)) this.queuedActions.gearModeToggle = true;
      if (gpJustPressed.has(gb.pause)) this.queuedActions.pause = true;

      // 게임패드 QTE 입력 (D-Pad 12/13/14/15 + A/Cross 버튼 0)
      if (gpJustPressed.has(12)) this.queuedActions.qteDir = 'UP';
      else if (gpJustPressed.has(13)) this.queuedActions.qteDir = 'DOWN';
      else if (gpJustPressed.has(14)) this.queuedActions.qteDir = 'LEFT';
      else if (gpJustPressed.has(15)) this.queuedActions.qteDir = 'RIGHT';
      if (gpJustPressed.has(0)) this.queuedActions.qteAction = true;

      let gpAnyButtonPressed = false;
      for (let i = 0; i < Math.min(gp.buttons.length, 16); i++) {
        if (gp.buttons[i]?.pressed) {
          gpAnyButtonPressed = true;
          break;
        }
      }

      if (
        Math.abs(gpSteer) > 0.02 ||
        gpThrottle > 0.02 ||
        gpBrake > 0.02 ||
        gpAnyButtonPressed
      ) {
        gpActive = true;
        this.activeDevice = 'gamepad';
        this.queuedActions.anyKey = true;
      }
    }

    // 3. 키보드 속도 감응 스무딩 또는 패드 아날로그 입력 선택 (공용 주행 조작 보정 반영)
    const speedRatio = Math.min(1, speedMps / 93);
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
      // 보정 단계에 따라 고속 구간 미세 흔들림 완화 및 떨림 필터링만 적용해 최대 타각은 유지한다.
      const expAdd =
        this.drivingAssist === 'strong' ? 0.35 : this.drivingAssist === 'light' ? 0.18 : 0.0;
      const assistedGpSteer =
        expAdd > 0
          ? Math.sign(gpSteer) * Math.pow(Math.abs(gpSteer), 1 + expAdd * speedRatio)
          : gpSteer;
      const filterRate =
        this.drivingAssist === 'strong'
          ? 18.0 - 7.5 * speedRatio
          : this.drivingAssist === 'light'
            ? 20.0 - 5.5 * speedRatio
            : 20.0;
      this.smoothedSteer += (assistedGpSteer - this.smoothedSteer) * Math.min(1, dt * filterRate);
      finalSteer = this.smoothedSteer;

      // Switch Pro 등 디지털 트리거만 오는 환경에서는 부드러운 램프업/다운 보정을 적용한다.
      // 실제 아날로그 중간값(0.05~0.95)이 관측되면 즉시 아날로그 직결 모드로 전환한다.
      const shouldSmoothTrigger =
        this.gamepadSettings.digitalTriggerSmoothing && !this.observedAnalogTrigger;
      if (shouldSmoothTrigger) {
        const thrRate = gpThrottle > this.smoothedThrottle ? 7.5 : 13.0;
        const brkRate = gpBrake > this.smoothedBrake ? 9.5 : 15.0;
        this.smoothedThrottle += (gpThrottle - this.smoothedThrottle) * Math.min(1, dt * thrRate);
        this.smoothedBrake += (gpBrake - this.smoothedBrake) * Math.min(1, dt * brkRate);
        finalThrottle = this.smoothedThrottle;
        finalBrake = this.smoothedBrake;
      } else {
        finalThrottle = gpThrottle;
        finalBrake = gpBrake;
        this.smoothedThrottle = gpThrottle;
        this.smoothedBrake = gpBrake;
      }
    } else {
      // 게임패드 입력이 없고 키보드 주행 키가 눌려 있으면 활성 장치를 즉시 키보드로 유지한다.
      if (kbRawSteer !== 0 || kbThrottle > 0 || kbBrake > 0) {
        this.activeDevice = 'keyboard';
      }
      // 보정 단계에 맞춰 고속 탭 조향 안정화를 부드럽게 조절한다.
      const buildRate =
        this.drivingAssist === 'strong'
          ? 4.0 - 2.2 * speedRatio
          : this.drivingAssist === 'light'
            ? 4.6 - 2.1 * speedRatio
            : 5.2 - 1.8 * speedRatio;
      const returnRate =
        this.drivingAssist === 'strong' ? 13.5 : this.drivingAssist === 'light' ? 12.0 : 10.5;
      const steerRate = kbRawSteer !== 0 ? buildRate : returnRate;
      this.smoothedSteer += (kbRawSteer - this.smoothedSteer) * Math.min(1, dt * steerRate);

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
      pitTirePressed: this.queuedActions.pitTire,
      pitBoxPressed: this.queuedActions.pitBox,
      strategy1Pressed: this.queuedActions.strategy1,
      strategy2Pressed: this.queuedActions.strategy2,
      qteDirPressed: this.queuedActions.qteDir,
      qteActionPressed: this.queuedActions.qteAction,
      pausePressed: this.queuedActions.pause,
      activeDevice: this.activeDevice,
      anyInputTriggered: this.queuedActions.anyKey,
    };

    this.queuedActions.shiftUp = false;
    this.queuedActions.shiftDown = false;
    this.queuedActions.cameraToggle = false;
    this.queuedActions.lineToggle = false;
    this.queuedActions.gearModeToggle = false;
    this.queuedActions.reset = false;
    this.queuedActions.pitTire = false;
    this.queuedActions.pitBox = false;
    this.queuedActions.strategy1 = false;
    this.queuedActions.strategy2 = false;
    this.queuedActions.qteDir = null;
    this.queuedActions.qteAction = false;
    this.queuedActions.pause = false;
    this.queuedActions.anyKey = false;

    return out;
  }
}
