import type { TireCompound } from '../physics/CarPhysics';

/** 풀 레이스 주말(퀄리파잉 + 본 레이스) 타이어 컴파운드별 할당 세트 수 (총 7세트: S2/M2/H1/I1/W1) */
export const WEEKEND_TIRE_ALLOCATION: Record<TireCompound, number> = {
  soft: 2,
  medium: 2,
  hard: 1,
  intermediate: 1,
  wet: 1,
};

/** 퀵 레이스 단일 세션 타이어 컴파운드별 할당 세트 수 (총 5세트: S1/M1/H1/I1/W1) */
export const QUICK_RACE_TIRE_ALLOCATION: Record<TireCompound, number> = {
  soft: 1,
  medium: 1,
  hard: 1,
  intermediate: 1,
  wet: 1,
};

const COMPOUND_SHORT: Record<TireCompound, string> = {
  soft: 'S',
  medium: 'M',
  hard: 'H',
  intermediate: 'I',
  wet: 'W',
};

const COMPOUND_ORDER: readonly TireCompound[] = ['soft', 'medium', 'hard', 'intermediate', 'wet'];

/** 개별 타이어 세트 상태 (새 타이어 / 중고 잔여 수명 / 주행 랩 / 현재 장착 여부) */
export interface TireSetItem {
  id: string;
  compound: TireCompound;
  label: string;
  life: number;
  used: boolean;
  lapsRun: number;
  fitted: boolean;
}

/** 컴파운드별 잔여 타이어 세트 요약 */
export interface CompoundStockSummary {
  compound: TireCompound;
  total: number;
  fresh: number;
  used: number;
  availableForPit: number;
  /** 미장착 새 타이어 잔여 수 */
  freshForPit: number;
}

/**
 * 풀 레이스(7세트: S2/M2/H1/I1/W1) 및 퀵 레이스(5세트: S1/M1/H1/I1/W1)에서 사용할 수 있는 타이어 세트를 관리한다.
 * 사용한 타이어는 잔여 내구도(life)와 함께 중고(used)로 보존되며, 소진 시 추가 장착이 제한된다.
 */
export class TireInventory {
  private sets: TireSetItem[] = [];

  constructor() {
    this.reset();
  }

  /** 지정된 할당량(기본: 풀 레이스 7세트 S2/M2/H1/I1/W1)으로 타이어 세트를 전부 새 상태로 초기화한다. */
  public reset(allocation: Record<TireCompound, number> = WEEKEND_TIRE_ALLOCATION): void {
    const next: TireSetItem[] = [];
    for (const compound of COMPOUND_ORDER) {
      const count = allocation[compound] ?? 0;
      const short = COMPOUND_SHORT[compound];
      for (let idx = 1; idx <= count; idx++) {
        next.push({
          id: `${compound}-${idx}`,
          compound,
          label: `${short}${idx}`,
          life: 1.0,
          used: false,
          lapsRun: 0,
          fitted: false,
        });
      }
    }
    this.sets = next;
  }

  /** 전체 보유 타이어 세트 목록 사본을 반환한다. */
  public getSets(): TireSetItem[] {
    return this.sets.map((s) => ({ ...s }));
  }

  /** 현재 차량에 장착된 타이어 세트 사본을 반환한다. */
  public getFittedSet(): TireSetItem | null {
    const found = this.sets.find((s) => s.fitted);
    return found ? { ...found } : null;
  }

  /** 현재 장착 중인 타이어 세트의 잔여 내구도와 누적 주행 랩 수를 동기화한다. */
  public syncFittedLife(currentLife: number, addLap = false): void {
    const fitted = this.sets.find((s) => s.fitted);
    if (!fitted) return;
    fitted.life = Math.max(0.15, Math.min(1.0, currentLife));
    if (fitted.life < 0.995 || addLap) {
      fitted.used = true;
    }
    if (addLap) {
      fitted.lapsRun += 1;
    }
  }

  /** 지정한 ID의 타이어 세트를 차량에 장착한다 (markUsed=true 시 즉시 중고 처리). */
  public equipSet(setId: string, markUsed = false): TireSetItem | null {
    const target = this.sets.find((s) => s.id === setId);
    if (!target) return null;
    for (const s of this.sets) {
      s.fitted = s.id === setId;
    }
    if (markUsed) {
      target.used = true;
    }
    return { ...target };
  }

  /**
   * 지정한 컴파운드에서 가장 상태가 좋은 세트(새 타이어 우선 -> 잔여 내구도 높은 순)를 장착한다.
   * 피트스톱 교체 등 excludeCurrentFitted=true일 때는 현재 장착 세트를 제외하고 찾는다.
   */
  public equipBestAvailable(
    compound: TireCompound,
    markUsed = true,
    excludeCurrentFitted = false
  ): TireSetItem | null {
    const candidates = this.sets
      .filter((s) => s.compound === compound && (!excludeCurrentFitted || !s.fitted))
      .sort((a, b) => {
        if (a.used !== b.used) return a.used ? 1 : -1;
        return b.life - a.life;
      });
    const best = candidates[0];
    if (!best) return null;
    return this.equipSet(best.id, markUsed);
  }

  /** 피트스톱 시 해당 컴파운드로 교체할 수 있는 여분 세트(미장착 + life > 0.35) 존재 여부를 반환한다. */
  public hasAvailableForPit(compound: TireCompound): boolean {
    return this.sets.some((s) => s.compound === compound && !s.fitted && s.life > 0.35);
  }

  /** 다른 컴파운드를 포함해 피트 교체 가능한 전체 여분 세트가 하나라도 있는지 확인한다. */
  public hasAnyAvailableForPit(): boolean {
    return this.sets.some((s) => !s.fitted && s.life > 0.35);
  }

  /** 컴파운드별 잔여 새/중고/피트 교체 가능 세트 수 요약을 반환한다. */
  public getCompoundSummaries(): Record<TireCompound, CompoundStockSummary> {
    const result = {} as Record<TireCompound, CompoundStockSummary>;
    for (const compound of COMPOUND_ORDER) {
      const list = this.sets.filter((s) => s.compound === compound);
      result[compound] = {
        compound,
        total: list.length,
        fresh: list.filter((s) => !s.used).length,
        used: list.filter((s) => s.used).length,
        availableForPit: list.filter((s) => !s.fitted && s.life > 0.35).length,
        freshForPit: list.filter((s) => !s.fitted && !s.used).length,
      };
    }
    return result;
  }
}
