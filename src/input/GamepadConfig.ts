/** 게임패드 버튼에 매핑할 수 있는 인게임 액션 목록 */
export type GamepadButtonAction =
  | 'shiftUp'
  | 'shiftDown'
  | 'camera'
  | 'brakingLine'
  | 'gearMode'
  | 'reset'
  | 'pitTire'
  | 'pitBox'
  | 'strategy1'
  | 'strategy2'
  | 'pause';

/** 액션별 표준 게임패드 버튼 인덱스 매핑 */
export type GamepadButtonBindings = Record<GamepadButtonAction, number>;

/** 아날로그 트리거 입력 소스 정의 (자동 감지 / 특정 버튼 / 특정 축) */
export type GamepadTriggerSource =
  | { kind: 'auto' }
  | { kind: 'button'; index: number }
  | { kind: 'axis'; index: number; rest: -1 | 0 | 1; direction: 1 | -1 };

/** 사용자 게임패드 튜닝 및 버튼/트리거 설정 구조 */
export interface GamepadSettings {
  deadzone: number;
  triggerDeadzone: number;
  digitalTriggerSmoothing: boolean;
  steeringExponent: number;
  rumbleEnabled: boolean;
  rumbleStrength: number;
  throttleTrigger: GamepadTriggerSource;
  brakeTrigger: GamepadTriggerSource;
  buttonBindings: GamepadButtonBindings;
}

/** 기본 게임패드 버튼 매핑 (Xbox/PlayStation 표준 레이아웃 기준) */
export const DEFAULT_GAMEPAD_BINDINGS: GamepadButtonBindings = {
  shiftUp: 5, // RB / R1
  shiftDown: 4, // LB / L1
  camera: 3, // Y / △
  brakingLine: 2, // X / □
  gearMode: 0, // A / ✕
  reset: 1, // B / ○
  pitTire: 14, // D-Pad Left
  pitBox: 15, // D-Pad Right
  strategy1: 12, // D-Pad Up
  strategy2: 13, // D-Pad Down
  pause: 9, // Start / Options
};

/** 설정 모달 UI에 표시할 게임패드 액션 순서 */
export const GAMEPAD_ACTION_ORDER: GamepadButtonAction[] = [
  'shiftUp',
  'shiftDown',
  'camera',
  'brakingLine',
  'gearMode',
  'reset',
  'pitTire',
  'pitBox',
  'strategy1',
  'strategy2',
  'pause',
];

/** 게임패드 액션별 한국어 라벨 */
export const GAMEPAD_ACTION_LABELS: Record<GamepadButtonAction, string> = {
  shiftUp: '업시프트 (Shift Up)',
  shiftDown: '다운시프트 (Shift Down)',
  camera: '시점 전환 (Camera)',
  brakingLine: '브레이킹 라인 (Line)',
  gearMode: '자동/수동 변속 (Gear Mode)',
  reset: '트랙 복귀 (Reset)',
  pitTire: '다음 타이어 선택 (Pit Tire)',
  pitBox: '피트인 요청 (BOX)',
  strategy1: '전략 1 선택 (Plan A)',
  strategy2: '전략 2 선택 (Plan B)',
  pause: '일시정지 메뉴 (Pause)',
};

/** 기본 게임패드 설정값 */
export const DEFAULT_GAMEPAD_SETTINGS: GamepadSettings = {
  deadzone: 0.08,
  triggerDeadzone: 0.04,
  digitalTriggerSmoothing: true,
  steeringExponent: 1.35,
  rumbleEnabled: true,
  rumbleStrength: 0.8,
  throttleTrigger: { kind: 'auto' },
  brakeTrigger: { kind: 'auto' },
  buttonBindings: { ...DEFAULT_GAMEPAD_BINDINGS },
};

const GAMEPAD_STORAGE_KEY = 'imola_simcade_gamepad_v1';

function clampNumber(val: unknown, min: number, max: number, fallback: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.max(min, Math.min(max, val));
}

function cloneTriggerSource(src: GamepadTriggerSource): GamepadTriggerSource {
  if (src.kind === 'button') return { kind: 'button', index: src.index };
  if (src.kind === 'axis') {
    return { kind: 'axis', index: src.index, rest: src.rest, direction: src.direction };
  }
  return { kind: 'auto' };
}

function parseTriggerSource(raw: unknown): GamepadTriggerSource {
  if (!raw || typeof raw !== 'object') return { kind: 'auto' };
  const obj = raw as Record<string, unknown>;
  if (obj.kind === 'button' && typeof obj.index === 'number' && Number.isInteger(obj.index) && obj.index >= 0 && obj.index <= 24) {
    return { kind: 'button', index: obj.index };
  }
  if (
    obj.kind === 'axis' &&
    typeof obj.index === 'number' &&
    Number.isInteger(obj.index) &&
    obj.index >= 0 &&
    obj.index <= 16 &&
    (obj.rest === -1 || obj.rest === 0 || obj.rest === 1) &&
    (obj.direction === 1 || obj.direction === -1)
  ) {
    return {
      kind: 'axis',
      index: obj.index,
      rest: obj.rest,
      direction: obj.direction,
    };
  }
  return { kind: 'auto' };
}

/** 설정 객체를 안전하게 깊은 복사한다. */
export function cloneGamepadSettings(settings: GamepadSettings): GamepadSettings {
  return {
    deadzone: settings.deadzone,
    triggerDeadzone: settings.triggerDeadzone,
    digitalTriggerSmoothing: settings.digitalTriggerSmoothing,
    steeringExponent: settings.steeringExponent,
    rumbleEnabled: settings.rumbleEnabled,
    rumbleStrength: settings.rumbleStrength,
    throttleTrigger: cloneTriggerSource(settings.throttleTrigger),
    brakeTrigger: cloneTriggerSource(settings.brakeTrigger),
    buttonBindings: { ...settings.buttonBindings },
  };
}

/** localStorage에서 게임패드 설정을 불러오고 유효 범위를 보정한다. */
export function loadGamepadSettings(): GamepadSettings {
  const base = cloneGamepadSettings(DEFAULT_GAMEPAD_SETTINGS);
  try {
    const raw = localStorage.getItem(GAMEPAD_STORAGE_KEY);
    if (!raw) return base;
    const parsed = JSON.parse(raw) as Partial<GamepadSettings>;

    base.deadzone = clampNumber(parsed.deadzone, 0.0, 0.25, DEFAULT_GAMEPAD_SETTINGS.deadzone);
    base.triggerDeadzone = clampNumber(
      parsed.triggerDeadzone,
      0.0,
      0.2,
      DEFAULT_GAMEPAD_SETTINGS.triggerDeadzone
    );
    base.digitalTriggerSmoothing =
      typeof parsed.digitalTriggerSmoothing === 'boolean'
        ? parsed.digitalTriggerSmoothing
        : DEFAULT_GAMEPAD_SETTINGS.digitalTriggerSmoothing;
    base.steeringExponent = clampNumber(
      parsed.steeringExponent,
      1.0,
      2.5,
      DEFAULT_GAMEPAD_SETTINGS.steeringExponent
    );
    base.rumbleEnabled =
      typeof parsed.rumbleEnabled === 'boolean'
        ? parsed.rumbleEnabled
        : DEFAULT_GAMEPAD_SETTINGS.rumbleEnabled;
    base.rumbleStrength = clampNumber(
      parsed.rumbleStrength,
      0.0,
      1.0,
      DEFAULT_GAMEPAD_SETTINGS.rumbleStrength
    );
    base.throttleTrigger = parseTriggerSource(parsed.throttleTrigger);
    base.brakeTrigger = parseTriggerSource(parsed.brakeTrigger);

    if (parsed.buttonBindings && typeof parsed.buttonBindings === 'object') {
      const incoming = parsed.buttonBindings as Partial<Record<GamepadButtonAction, unknown>>;
      for (const action of GAMEPAD_ACTION_ORDER) {
        const idx = incoming[action];
        if (typeof idx === 'number' && Number.isInteger(idx) && idx >= 0 && idx <= 20) {
          base.buttonBindings[action] = idx;
        }
      }
    }
    return base;
  } catch {
    return base;
  }
}

/** 게임패드 설정을 localStorage에 저장한다. */
export function saveGamepadSettings(settings: GamepadSettings): void {
  try {
    localStorage.setItem(GAMEPAD_STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // 제한된 스토리지 환경에서는 저장 오류를 무시한다.
  }
}

/** 표준 게임패드 버튼 인덱스를 콘솔 호환 표기 문자열로 변환한다. */
export function formatGamepadButton(index: number): string {
  switch (index) {
    case 0:
      return 'A / ✕';
    case 1:
      return 'B / ○';
    case 2:
      return 'X / □';
    case 3:
      return 'Y / △';
    case 4:
      return 'LB / L1';
    case 5:
      return 'RB / R1';
    case 6:
      return 'LT / L2';
    case 7:
      return 'RT / R2';
    case 8:
      return 'View / Share';
    case 9:
      return 'Start / Options';
    case 10:
      return 'L3';
    case 11:
      return 'R3';
    case 12:
      return 'D-Up';
    case 13:
      return 'D-Down';
    case 14:
      return 'D-Left';
    case 15:
      return 'D-Right';
    default:
      return `BTN ${index}`;
  }
}

/** 트리거 입력 소스를 사용자에게 보여줄 읽기 쉬운 라벨로 변환한다. */
export function formatTriggerSource(
  source: GamepadTriggerSource,
  role: 'throttle' | 'brake'
): string {
  if (source.kind === 'auto') {
    return role === 'throttle' ? '자동 (RT / R2)' : '자동 (LT / L2)';
  }
  if (source.kind === 'button') {
    return formatGamepadButton(source.index);
  }
  return `AXIS ${source.index} (${source.direction > 0 ? '+' : '-'})`;
}

/** 브라우저의 긴 Gamepad ID 문자열에서 벤더/프로덕트 메타정보를 제거해 읽기 쉽게 정리한다. */
export function formatGamepadName(rawId: string): string {
  const cleaned = rawId.replace(/\s*\([^)]*\)\s*/g, ' ').replace(/\s+/g, ' ').trim();
  if (cleaned.length > 0) {
    return cleaned.length > 34 ? `${cleaned.slice(0, 31)}...` : cleaned;
  }
  const trimmed = rawId.trim();
  if (!trimmed) return 'Standard Gamepad';
  return trimmed.length > 34 ? `${trimmed.slice(0, 31)}...` : trimmed;
}

/** Switch Pro Controller(8BitDo Switch 블루투스 모드 포함)처럼 디지털 트리거만 전송하는 장치인지 판별한다. */
export function isSwitchProLikeGamepad(rawId: string): boolean {
  return /pro\s*controller|nintendo|057e/i.test(rawId);
}

/**
 * 연결된 게임패드 목록에서 가상/보조 장치를 피하고 실제 주행 가능한 컨트롤러를 우선 선택한다.
 */
export function findActiveGamepad(): Gamepad | null {
  if (typeof navigator === 'undefined' || !navigator.getGamepads) return null;
  const connected = Array.from(navigator.getGamepads()).filter(
    (g): g is Gamepad => Boolean(g && g.connected)
  );
  if (connected.length === 0) return null;

  const standard = connected.find((g) => g.mapping === 'standard' && g.buttons.length >= 6);
  if (standard) return standard;

  const usable = connected.find((g) => g.buttons.length >= 4 && g.axes.length >= 2);
  if (usable) return usable;

  return connected[0];
}
