/** 키보드 및 게임패드 공용 주행 조작 보정 단계 */
export type DrivingAssistLevel = 'off' | 'light' | 'strong';

export const DEFAULT_DRIVING_ASSIST: DrivingAssistLevel = 'light';

export const DRIVING_ASSIST_ORDER: DrivingAssistLevel[] = ['off', 'light', 'strong'];

export const DRIVING_ASSIST_LABELS: Record<DrivingAssistLevel, string> = {
  off: 'OFF',
  light: '약하게',
  strong: '강하게',
};

export const DRIVING_ASSIST_DESCRIPTIONS: Record<DrivingAssistLevel, string> = {
  off: '보정 없음 · 순수 2-DOF 물리 100% 그대로 조작',
  light: '권장 · 고속 과조향·차체 흔들림을 부드럽게 보정 (최대 선회력 유지)',
  strong: '초보자용 · 직진·코너 진입 안정화 및 자동 카운터스티어 강화',
};

const DRIVING_ASSIST_STORAGE_KEY = 'imola_simcade_driving_assist_v1';

/** 로컬 스토리지에서 저장된 주행 조작 보정 단계를 불러온다. */
export function loadDrivingAssist(): DrivingAssistLevel {
  try {
    const raw = window.localStorage.getItem(DRIVING_ASSIST_STORAGE_KEY);
    if (raw === 'off' || raw === 'light' || raw === 'strong') {
      return raw;
    }
  } catch {
    // 스토리지 접근 불가 환경에서는 기본값 반환
  }
  return DEFAULT_DRIVING_ASSIST;
}

/** 선택한 주행 조작 보정 단계를 로컬 스토리지에 저장한다. */
export function saveDrivingAssist(level: DrivingAssistLevel): void {
  try {
    window.localStorage.setItem(DRIVING_ASSIST_STORAGE_KEY, level);
  } catch {
    // 스토리지 제한 환경은 무시
  }
}
