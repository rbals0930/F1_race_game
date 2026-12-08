import { findActiveGamepad } from './GamepadConfig';

/** 메뉴 네비게이터가 상위 컨트롤러와 연동하기 위한 콜백 */
export interface MenuNavCallbacks {
  isMenuActive: () => boolean;
  isCapturingGamepad: () => boolean;
  onBack: () => void;
  onSettingsTabCycle?: (dir: -1 | 1) => void;
  onPauseToggle?: () => void;
  onGamepadActivity?: () => void;
}

type FocusableElement = HTMLButtonElement | HTMLInputElement;

/**
 * 로비, 솔로, 개러지, 일시정지, 조작 설정, 결과 모달을 게임패드로 탐색·조작하는 컨트롤러.
 * D-Pad/좌측 스틱으로 포커스를 이동하거나 슬라이더를 조절하고, A/B 및 LB/RB로 동작을 수행한다.
 */
export class GamepadMenuNavigator {
  private readonly callbacks: MenuNavCallbacks;
  private focusedEl: FocusableElement | null = null;
  private lastContainer: HTMLElement | null = null;
  private prevButtons = new Map<number, boolean>();

  private heldDir: 'up' | 'down' | 'left' | 'right' | null = null;
  private repeatTimer = 0;

  constructor(callbacks: MenuNavCallbacks) {
    this.callbacks = callbacks;
    window.addEventListener('pointermove', this.onPointerMove, { passive: true });
  }

  public dispose(): void {
    window.removeEventListener('pointermove', this.onPointerMove);
    this.clearFocus();
  }

  /** 마우스 이동이 감지되면 게임패드 포커스 하이라이트를 정리한다. */
  private onPointerMove = (): void => {
    this.clearFocus();
  };

  /** 화면 전환이나 모달 오픈 직후 현재 눌린 버튼 상태를 스냅샷해 오동작(이중 클릭)을 막는다. */
  public syncButtons(): void {
    this.prevButtons.clear();
    const gp = findActiveGamepad();
    if (!gp) return;

    for (let i = 0; i < gp.buttons.length; i++) {
      this.prevButtons.set(i, Boolean(gp.buttons[i]?.pressed));
    }
    this.heldDir = null;
    this.repeatTimer = 0;
  }

  /** 현재 화면에서 가장 최상위에 노출된 활성 메뉴/모달 컨테이너를 우선순위대로 반환한다. */
  private getActiveContainer(): HTMLElement | null {
    const priorityIds = [
      'settings-modal',
      'pause-modal',
      'race-summary-modal',
      'view-garage',
      'view-setup',
      'view-solo',
      'view-lobby',
    ];
    for (const id of priorityIds) {
      const el = document.getElementById(id);
      if (el && !el.classList.contains('hidden')) {
        return el;
      }
    }
    return null;
  }

  /** 컨테이너 내 실제로 화면에 보이는 조작 가능 요소(버튼, 범위 슬라이더)만 수집한다. */
  private getFocusableElements(container: HTMLElement): FocusableElement[] {
    const candidates = Array.from(
      container.querySelectorAll<FocusableElement>('button:not(:disabled), input[type="range"]:not(:disabled)')
    );
    return candidates.filter((el) => {
      if (el.offsetParent === null) return false;
      let cur: HTMLElement | null = el;
      while (cur && cur !== container) {
        if (cur.classList.contains('hidden')) return false;
        cur = cur.parentElement;
      }
      return true;
    });
  }

  private clearFocus(): void {
    if (this.focusedEl) {
      this.focusedEl.classList.remove('gp-focus');
      this.focusedEl = null;
    }
  }

  private applyFocus(el: FocusableElement | null): void {
    if (this.focusedEl === el) return;
    if (this.focusedEl) {
      this.focusedEl.classList.remove('gp-focus');
    }
    this.focusedEl = el;
    if (el) {
      el.classList.add('gp-focus');
      el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }

  /** 현재 포커스된 범위 슬라이더 값을 방향(-1/1)에 따라 1스텝 증감한다. */
  private adjustRangeSlider(slider: HTMLInputElement, deltaSign: -1 | 1): void {
    const min = Number(slider.min || '0');
    const max = Number(slider.max || '1');
    const step = Number(slider.step || '0.05');
    const current = Number(slider.value);
    const next = Math.max(min, Math.min(max, Math.round((current + deltaSign * step) * 1000) / 1000));
    if (next !== current) {
      slider.value = String(next);
      slider.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }

  /** 방향키 또는 좌측 스틱(허용된 화면 한정)에서 현재 활성화된 방향을 판별한다. */
  private readDirection(gp: Gamepad, allowLeftStick: boolean): 'up' | 'down' | 'left' | 'right' | null {
    if (gp.buttons[12]?.pressed) return 'up';
    if (gp.buttons[13]?.pressed) return 'down';
    if (gp.buttons[14]?.pressed) return 'left';
    if (gp.buttons[15]?.pressed) return 'right';

    if (!allowLeftStick) return null;

    const axX = gp.axes[0] ?? 0;
    const axY = gp.axes[1] ?? 0;
    const threshold = 0.55;
    if (Math.abs(axY) >= Math.abs(axX)) {
      if (axY <= -threshold) return 'up';
      if (axY >= threshold) return 'down';
    } else {
      if (axX <= -threshold) return 'left';
      if (axX >= threshold) return 'right';
    }
    return null;
  }

  /** 매 프레임 메뉴 입력 상태를 폴링하여 UI 탐색 및 선택을 수행한다. */
  public update(dt: number): void {
    if (!this.callbacks.isMenuActive() || this.callbacks.isCapturingGamepad()) {
      return;
    }

    const gp = findActiveGamepad();
    if (!gp) {
      this.prevButtons.clear();
      return;
    }

    const container = this.getActiveContainer();
    if (!container) {
      this.clearFocus();
      this.lastContainer = null;
      return;
    }

    const items = this.getFocusableElements(container);
    if (container !== this.lastContainer) {
      this.lastContainer = container;
      this.clearFocus();
    } else if (this.focusedEl && !items.includes(this.focusedEl)) {
      this.clearFocus();
    }

    const pressedJustNow = (btnIdx: number): boolean => {
      const isDown = Boolean(gp.buttons[btnIdx]?.pressed);
      const wasDown = this.prevButtons.get(btnIdx) ?? false;
      this.prevButtons.set(btnIdx, isDown);
      return isDown && !wasDown;
    };

    // 상승 엣지 체크를 위해 주요 버튼 상태 갱신
    const aPressed = pressedJustNow(0);
    const bPressed = pressedJustNow(1);
    const lbPressed = pressedJustNow(4);
    const rbPressed = pressedJustNow(5);
    const startPressed = pressedJustNow(9);

    // 1. 설정 모달이 열려 있을 때 LB / RB로 키보드↔게임패드 탭 전환
    if (container.id === 'settings-modal') {
      if (lbPressed) {
        this.callbacks.onGamepadActivity?.();
        this.callbacks.onSettingsTabCycle?.(-1);
        return;
      }
      if (rbPressed) {
        this.callbacks.onGamepadActivity?.();
        this.callbacks.onSettingsTabCycle?.(1);
        return;
      }
    }

    // 2. 일시정지 모달에서 Start/Options 버튼으로 재개 토글
    if (container.id === 'pause-modal' && startPressed) {
      this.callbacks.onGamepadActivity?.();
      this.callbacks.onPauseToggle?.();
      return;
    }

    // 3. B / ○ 버튼으로 현재 모달·서브화면 뒤로가기
    if (bPressed) {
      this.callbacks.onGamepadActivity?.();
      this.callbacks.onBack();
      return;
    }

    // 4. 방향키 / 스틱 이동 및 슬라이더 좌우 조절 (설정 모달에서는 스틱 테스트 간섭 방지를 위해 D-Pad만 사용)
    const allowLeftStick = container.id !== 'settings-modal';
    const dir = this.readDirection(gp, allowLeftStick);
    let triggerDir: 'up' | 'down' | 'left' | 'right' | null = null;
    if (dir === null) {
      this.heldDir = null;
      this.repeatTimer = 0;
    } else if (dir !== this.heldDir) {
      this.heldDir = dir;
      this.repeatTimer = 0.34;
      triggerDir = dir;
    } else {
      this.repeatTimer -= dt;
      if (this.repeatTimer <= 0) {
        this.repeatTimer = 0.12;
        triggerDir = dir;
      }
    }

    if (triggerDir && items.length > 0) {
      this.callbacks.onGamepadActivity?.();

      if (!this.focusedEl) {
        const preferred =
          items.find((el) => el.classList.contains('primary') || el.classList.contains('selected')) ??
          items[0];
        this.applyFocus(preferred);
      } else if (
        this.focusedEl instanceof HTMLInputElement &&
        this.focusedEl.type === 'range' &&
        (triggerDir === 'left' || triggerDir === 'right')
      ) {
        this.adjustRangeSlider(this.focusedEl, triggerDir === 'right' ? 1 : -1);
      } else {
        const curIdx = items.indexOf(this.focusedEl);
        const step = triggerDir === 'up' || triggerDir === 'left' ? -1 : 1;
        const nextIdx = (curIdx + step + items.length) % items.length;
        this.applyFocus(items[nextIdx]);
      }
    }

    // 5. A / ✕ 버튼으로 현재 포커스 요소 선택/클릭
    if (aPressed && items.length > 0) {
      this.callbacks.onGamepadActivity?.();
      if (!this.focusedEl) {
        const preferred =
          items.find((el) => el.classList.contains('primary') || el.classList.contains('selected')) ??
          items[0];
        this.applyFocus(preferred);
        return;
      }
      if (this.focusedEl instanceof HTMLButtonElement) {
        this.focusedEl.click();
      }
    }
  }
}
