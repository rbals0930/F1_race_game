export type KeyAction =
  | 'throttle'
  | 'brake'
  | 'steerLeft'
  | 'steerRight'
  | 'shiftUp'
  | 'shiftDown'
  | 'camera'
  | 'brakingLine'
  | 'gearMode'
  | 'reset'
  | 'pitTire'
  | 'pitBox'
  | 'strategy1'
  | 'strategy2';

export type KeyBindings = Record<KeyAction, string>;

export const DEFAULT_KEY_BINDINGS: KeyBindings = {
  throttle: 'KeyW',
  brake: 'KeyS',
  steerLeft: 'KeyA',
  steerRight: 'KeyD',
  shiftUp: 'ShiftLeft',
  shiftDown: 'Space',
  camera: 'KeyC',
  brakingLine: 'KeyL',
  gearMode: 'KeyM',
  reset: 'KeyR',
  pitTire: 'KeyG',
  pitBox: 'KeyH',
  strategy1: 'Digit1',
  strategy2: 'Digit2',
};

export const KEY_ACTION_ORDER: KeyAction[] = [
  'throttle',
  'brake',
  'steerLeft',
  'steerRight',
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
];

export const KEY_ACTION_LABELS: Record<KeyAction, string> = {
  throttle: '가속 (Throttle)',
  brake: '브레이크 (Brake)',
  steerLeft: '좌측 조향 (Steer Left)',
  steerRight: '우측 조향 (Steer Right)',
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
};

const STORAGE_KEY = 'imola_simcade_keybindings_v1';

export function loadKeyBindings(): KeyBindings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_KEY_BINDINGS };
    const parsed = JSON.parse(raw) as Partial<Record<KeyAction, unknown>>;
    const merged: KeyBindings = { ...DEFAULT_KEY_BINDINGS };
    for (const action of KEY_ACTION_ORDER) {
      const val = parsed[action];
      if (typeof val === 'string' && val.length > 0) {
        merged[action] = val;
      }
    }
    return merged;
  } catch {
    return { ...DEFAULT_KEY_BINDINGS };
  }
}

export function saveKeyBindings(bindings: KeyBindings): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(bindings));
  } catch {
    // Ignore storage errors in restricted contexts
  }
}

export function formatKeyCode(code: string): string {
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  switch (code) {
    case 'ShiftLeft':
      return 'L-Shift';
    case 'ShiftRight':
      return 'R-Shift';
    case 'Space':
      return 'Space';
    case 'ControlLeft':
      return 'L-Ctrl';
    case 'ControlRight':
      return 'R-Ctrl';
    case 'AltLeft':
      return 'L-Alt';
    case 'AltRight':
      return 'R-Alt';
    case 'ArrowUp':
      return '↑';
    case 'ArrowDown':
      return '↓';
    case 'ArrowLeft':
      return '←';
    case 'ArrowRight':
      return '→';
    case 'Tab':
      return 'Tab';
    case 'Enter':
      return 'Enter';
    default:
      return code;
  }
}
