import { computeTireLifeGrip, TIRE_COMPOUND_SPECS, type TireCompound } from '../physics/CarPhysics';
import type { TeamDef } from '../track/types';
import type { CompoundStockSummary } from './TireInventory';
import type { WeatherOutlook, WeatherState } from './WeatherManager';

export type StrategyTriggerReason =
  | 'initial'
  | 'wing_damage'
  | 'tire_cliff'
  | 'weather_wet'
  | 'weather_dry'
  | 'weather_forecast'
  | 'weather_worsening'
  | 'weather_easing'
  | 'position_shift'
  | 'rival_undercut'
  | 'rival_overcut_chance';

/** 전략 계산용 트랙 위 차량 상태 스냅샷 */
export interface StrategyRacerInfo {
  id: string;
  position: number;
  /** 플레이어 대비 시간차(초): 양수 = 플레이어 뒤(후방), 음수 = 플레이어 앞(선행) */
  gapBehindPlayerSec: number;
  tireCompound: TireCompound;
  tireLife: number;
  pitStopsCompleted: number;
  pittingNow: boolean;
  pitRequested: boolean;
  isTeammate: boolean;
}

/** 직접 라이벌의 피트인 감지 정보 */
export interface StrategyRivalPitEvent {
  side: 'ahead' | 'behind';
  driverCode: string;
  gapSec: number;
  newCompound: TireCompound;
}

export interface StrategyOptionPlan {
  id: 1 | 2;
  code: 'PLAN A' | 'PLAN B';
  label: string;
  targetLap: number;
  compound: TireCompound;
  /** 피트 완료 후 예상 트랙 복귀 순위 */
  rejoinPos?: number;
  /** 피트 완료 후 예상 복귀 지점 트래픽 밀집도 */
  rejoinTraffic?: 'clean' | 'moderate' | 'traffic';
  /** 1스톱 / 2스톱 전술 구분 */
  stopsHint?: '1-STOP' | '2-STOP';
  /** 보유 재고 기준 새 타이어 / 중고 타이어 구분 */
  tireStockTag?: 'NEW' | 'USED';
}

export interface StrategyAdviceContext {
  carStats: TeamDef['carStats'];
  weather: WeatherState;
  position: number;
  totalRacers: number;
  gapAheadSec: number | null;
  gapBehindSec: number | null;
  currentLap: number;
  raceLaps: number;
  currentCompound: TireCompound;
  tireLife: number;
  frontWingDamage: number;
  pitStopsCompleted: number;
  reason: StrategyTriggerReason;
  /** 예상 랩타임(초): 기상 변화 ETA 및 절벽 예측 계산에 사용 */
  estLapSec?: number;
  /** 전체 활성 레이서 격차 스냅샷(피트 복귀 순위·트래픽 예측용) */
  racersSnapshot?: StrategyRacerInfo[];
  /** 서킷 기본 피트 손실 시간(초, 미지정 시 21.5초) */
  pitLossSec?: number;
  /** 주행 중 실측된 랩당 타이어 마모율(0..1) */
  observedWearPerLap?: number | null;
  /** 컴파운드별 잔여 타이어 재고 요약 */
  tireStock?: Record<TireCompound, CompoundStockSummary> | null;
  /** 피트 시 추가 소화될 미해결 시간 페널티(초) */
  pendingPenaltySec?: number;
  /** 같은 팀 동료가 이번 랩 또는 곧 피트인 예정인지 여부 */
  teammatePittingSoon?: boolean;
  /** 바로 앞/뒤 라이벌의 피트인 이벤트 정보 */
  rivalPitEvent?: StrategyRivalPitEvent | null;
}

export interface StrategyAdviceResult {
  options: [StrategyOptionPlan, StrategyOptionPlan];
  contextSummary: string;
  radioText: string;
  radioTone: 'info' | 'warn' | 'urgent';
  /** 현재 장착 타이어의 예상 절벽(30%) 도달 랩 */
  predictedCliffLap?: number | null;
}

const DRY_COMPOUNDS: readonly TireCompound[] = ['soft', 'medium', 'hard'];
const ALL_COMPOUNDS: readonly TireCompound[] = ['soft', 'medium', 'hard', 'intermediate', 'wet'];

function isUrgentOrWeatherForcedReason(reason: StrategyTriggerReason): boolean {
  return (
    reason === 'wing_damage' ||
    reason === 'tire_cliff' ||
    reason === 'weather_wet' ||
    reason === 'weather_worsening'
  );
}

/**
 * 차량 타이어 관리 능력과 실측 마모율을 결합해 랩당 타이어 마모율을 추정한다.
 */
function estimateWearPerLap(
  compound: TireCompound,
  estLapSec: number,
  tireManagement: number,
  observedWearPerLap?: number | null
): number {
  const spec = TIRE_COMPOUND_SPECS[compound];
  const mgmtFactor = 1 - (tireManagement - 90) * 0.015;
  const modelWear = Math.max(0.022, 0.00038 * 1.3 * estLapSec * spec.wearMult * mgmtFactor);
  if (
    observedWearPerLap !== undefined &&
    observedWearPerLap !== null &&
    Number.isFinite(observedWearPerLap) &&
    observedWearPerLap > 0.008 &&
    observedWearPerLap < 0.45
  ) {
    return observedWearPerLap * 0.75 + modelWear * 0.25;
  }
  return modelWear;
}

/**
 * 단일 스틴트 주행 시 그립 차이·마모 절벽으로 인한 누적 랩타임 손실(초)을 근사 계산한다.
 */
function estimateStintTimeLossSec(
  startLife: number,
  wearPerLap: number,
  stintLaps: number,
  compound: TireCompound,
  estLapSec: number
): number {
  if (stintLaps <= 0) return 0;
  const spec = TIRE_COMPOUND_SPECS[compound];
  let life = startLife;
  let totalLoss = 0;
  for (let i = 0; i < stintLaps; i++) {
    const grip = spec.gripMult * computeTireLifeGrip(life);
    // 기준 그립(1.0) 대비 느리거나 빠른 정도를 랩당 시간 편차로 환산
    totalLoss += (1.0 - grip) * estLapSec * 0.28;
    life = Math.max(0.15, life - wearPerLap);
  }
  return totalLoss;
}

/**
 * 잔여 랩 수·차량 특성·공격 성향을 기준으로 기본 드라이 컴파운드를 선택한다.
 */
function pickDryCompound(
  remLaps: number,
  raceLaps: number,
  isTireSaver: boolean,
  isTireEater: boolean,
  preferAggressive: boolean,
  avoidCompound?: TireCompound
): TireCompound {
  const remRatio = remLaps / Math.max(1, raceLaps);
  let pick: TireCompound;

  if (preferAggressive) {
    if (remRatio > 0.62 && !isTireSaver) {
      pick = 'medium';
    } else if (remRatio > 0.42 && isTireEater) {
      pick = 'medium';
    } else {
      pick = 'soft';
    }
  } else {
    if (remRatio > 0.52 || (isTireEater && remRatio > 0.36)) {
      pick = 'hard';
    } else if (remRatio > 0.25 || isTireEater) {
      pick = 'medium';
    } else {
      pick = isTireSaver ? 'soft' : 'medium';
    }
  }

  if (avoidCompound && pick === avoidCompound) {
    if (pick === 'soft') return 'medium';
    if (pick === 'hard') return 'medium';
    return preferAggressive ? 'soft' : 'hard';
  }
  return pick;
}

/**
 * 보유 타이어 재고(7세트/5세트)를 확인해 소진된 컴파운드를 대체하고 NEW/USED 태그를 판별한다.
 */
function resolveCompoundWithStock(
  desired: TireCompound,
  tireStock: Record<TireCompound, CompoundStockSummary> | null | undefined,
  remLaps: number,
  raceLaps: number,
  preferAggressive: boolean,
  avoidCompound?: TireCompound
): { compound: TireCompound; stockTag?: 'NEW' | 'USED' } {
  if (!tireStock) {
    return { compound: desired };
  }

  const getTag = (comp: TireCompound): 'NEW' | 'USED' | undefined => {
    const info = tireStock[comp];
    if (!info || info.availableForPit <= 0) return undefined;
    return info.freshForPit > 0 ? 'NEW' : 'USED';
  };

  const hasAvail = (comp: TireCompound): boolean => (tireStock[comp]?.availableForPit ?? 0) > 0;
  const anyAvail = ALL_COMPOUNDS.some((c) => hasAvail(c));
  if (!anyAvail) {
    return { compound: desired };
  }

  // 요청 컴파운드의 재고가 충분하고 회피 대상이 아니거나 유일한 선택이면 그대로 사용
  if (hasAvail(desired) && desired !== avoidCompound) {
    return { compound: desired, stockTag: getTag(desired) };
  }

  // 우천 컴파운드 요청 시 우천 재고 우선, 없으면 드라이 폴백
  if (desired === 'wet' || desired === 'intermediate') {
    if (hasAvail(desired)) {
      return { compound: desired, stockTag: getTag(desired) };
    }
    const otherWet: TireCompound = desired === 'wet' ? 'intermediate' : 'wet';
    if (hasAvail(otherWet)) {
      return { compound: otherWet, stockTag: getTag(otherWet) };
    }
    const dryFallback = DRY_COMPOUNDS.find((c) => hasAvail(c)) ?? desired;
    return { compound: dryFallback, stockTag: getTag(dryFallback) };
  }

  // 드라이 컴파운드 소진(또는 회피) 시 잔여 랩·공격성에 맞춰 가용 드라이 중 최적 선택
  const remRatio = remLaps / Math.max(1, raceLaps);
  const priorityOrder: TireCompound[] = preferAggressive
    ? remRatio > 0.55
      ? ['medium', 'soft', 'hard']
      : ['soft', 'medium', 'hard']
    : remRatio > 0.45
      ? ['hard', 'medium', 'soft']
      : ['medium', 'hard', 'soft'];

  const availDry = priorityOrder.filter((c) => hasAvail(c));
  if (availDry.length > 0) {
    const nonAvoid = availDry.find((c) => c !== avoidCompound);
    const chosen = nonAvoid ?? availDry[0];
    return { compound: chosen, stockTag: getTag(chosen) };
  }

  // 드라이 재고까지 모두 소진된 극단 상황에는 남은 컴파운드 중 선택
  const fallback = ALL_COMPOUNDS.find((c) => hasAvail(c)) ?? desired;
  return { compound: fallback, stockTag: getTag(fallback) };
}

/**
 * 특정 랩에 피트인했을 때의 예상 복귀 순위(rejoinPos)와 복귀 지점 트래픽 밀집도를 시뮬레이션한다.
 */
function simulatePitRejoin(
  ctx: StrategyAdviceContext,
  targetLap: number,
  curLap: number,
  wearPerLap: number
): { rejoinPos?: number; rejoinTraffic?: 'clean' | 'moderate' | 'traffic' } {
  const snapshot = ctx.racersSnapshot;
  if (!snapshot || snapshot.length === 0) {
    return {};
  }

  const basePitLoss = ctx.pitLossSec ?? 21.5;
  const wingRepairSec = ctx.frontWingDamage > 0.04 ? 2.8 : 0;
  const penaltySec = Math.min(10, Math.max(0, ctx.pendingPenaltySec ?? 0));
  const effectivePitLossSec = basePitLoss + wingRepairSec + penaltySec;

  const lapDelta = Math.max(0, targetLap - curLap);
  const playerEndLife = Math.max(0.15, ctx.tireLife - wearPerLap * lapDelta);
  const playerAvgGrip =
    (computeTireLifeGrip(ctx.tireLife) + computeTireLifeGrip(playerEndLife)) * 0.5;

  let passCount = 0;
  let maxBehindPassedGap = -Infinity;
  let packCount = 0;

  for (const r of snapshot) {
    if (r.id === 'player' || r.pittingNow) continue;

    // targetLap이 미래일 경우 내 타이어 마모와 상대 타이어 수명 차이에 따른 미세 격차 변화 반영
    const rivalGrip = computeTireLifeGrip(r.tireLife);
    const paceDriftPerLap = Math.max(-0.35, Math.min(0.35, (rivalGrip - playerAvgGrip) * 2.2));
    const projGap = r.gapBehindPlayerSec - paceDriftPerLap * lapDelta;

    if (r.gapBehindPlayerSec > 0 && projGap < effectivePitLossSec) {
      passCount += 1;
      if (projGap > maxBehindPassedGap) {
        maxBehindPassedGap = projGap;
      }
    }

    if (Math.abs(projGap - effectivePitLossSec) <= 2.6) {
      packCount += 1;
    }
  }

  const rejoinPos = Math.max(1, Math.min(ctx.totalRacers, ctx.position + passCount));
  const gapAheadAfterRejoin =
    maxBehindPassedGap > -Infinity ? effectivePitLossSec - maxBehindPassedGap : Infinity;

  let rejoinTraffic: 'clean' | 'moderate' | 'traffic';
  if ((gapAheadAfterRejoin <= 1.8 && packCount >= 2) || packCount >= 3) {
    rejoinTraffic = 'traffic';
  } else if (gapAheadAfterRejoin <= 2.4 || packCount >= 2) {
    rejoinTraffic = 'moderate';
  } else {
    rejoinTraffic = 'clean';
  }

  return { rejoinPos, rejoinTraffic };
}

/**
 * 차량 특성(carStats), 기상·예보, 실측 마모율, 트래픽 복귀 예측, 보유 타이어 재고, 라이벌 움직임을
 * 종합 분석해 Plan A / Plan B 피트 전략과 엔지니어 무전 문구를 산출한다.
 * 마지막 랩(currentLap >= raceLaps)에서는 피트 전략을 제안하지 않고 null을 반환한다.
 */
export function computeAdaptivePitStrategy(
  ctx: StrategyAdviceContext
): StrategyAdviceResult | null {
  if (ctx.raceLaps < 2 || ctx.currentLap >= ctx.raceLaps) {
    return null;
  }

  const maxPitLap = ctx.raceLaps - 1;
  const curLap = Math.max(1, Math.min(maxPitLap, ctx.currentLap));
  const clampLap = (lap: number): number => Math.max(curLap, Math.min(maxPitLap, Math.round(lap)));

  const { carStats, weather, position, gapAheadSec, gapBehindSec, reason } = ctx;
  const isTireSaver = carStats.tireManagement >= 91;
  const isTireEater = carStats.tireManagement <= 88;
  const isStraightBeast = carStats.topSpeed >= 94;
  const isCornerSpec = carStats.cornering >= 94;

  const carTag = isTireSaver
    ? '타이어 절약'
    : isTireEater
      ? '타이어 소모형'
      : isStraightBeast
        ? '직선 강점'
        : isCornerSpec
          ? '코너링 특화'
          : '밸런스 섀시';

  const isFrontPack = position <= 3;
  const isMidPack = position > 3 && position <= 12;
  const isBackPack = position > 12;
  const underThreat = gapBehindSec !== null && gapBehindSec <= 2.4;
  const canUndercut = gapAheadSec !== null && gapAheadSec <= 2.2;

  const posTag = isFrontPack
    ? underThreat
      ? `P${position} 선두 방어`
      : `P${position} 선두 관리`
    : isMidPack
      ? canUndercut
        ? `P${position} 언더컷 기회`
        : `P${position} 중위 공략`
      : `P${position} 역전 노림`;

  const wetness = weather.trackWetness;
  const forecast = weather.forecast;
  const estLapSec = Math.max(45, ctx.estLapSec ?? 82);
  const outlook: WeatherOutlook = forecast.outlook ?? {
    phase: wetness >= 0.25 ? 'steady_wet' : 'steady_dry',
    etaSec: null,
    peakCondition: weather.condition,
    rainDurationSec: null,
    summary: wetness >= 0.25 ? '우천 지속' : '맑음 지속',
  };
  const etaLaps = outlook.etaSec !== null ? outlook.etaSec / estLapSec : null;
  const changeLap =
    etaLaps !== null ? clampLap(curLap + Math.max(0, Math.round(etaLaps))) : clampLap(curLap + 1);
  const isBriefRain =
    outlook.rainDurationSec !== null && outlook.rainDurationSec <= estLapSec * 1.4;
  const rainSoon =
    outlook.phase === 'rain_approaching' &&
    etaLaps !== null &&
    etaLaps <= Math.max(2.0, (ctx.raceLaps - curLap) * 0.65);

  const remLapsTotal = Math.max(1, ctx.raceLaps - curLap);

  // 현재 장착 타이어의 실측·모델 블렌딩 마모율 및 절벽(30%) 도달 예상 랩 계산
  const wearPerLap = estimateWearPerLap(
    ctx.currentCompound,
    estLapSec,
    carStats.tireManagement,
    ctx.observedWearPerLap
  );
  const lapsToCliff = Math.max(0, (ctx.tireLife - 0.3) / Math.max(0.012, wearPerLap));
  const predictedCliffLap = Math.min(ctx.raceLaps, Math.floor(curLap + lapsToCliff));

  const allowDoubleStackOffset = !isUrgentOrWeatherForcedReason(reason);

  const finalizeOptions = (
    optA: StrategyOptionPlan,
    optB: StrategyOptionPlan,
    summary: string,
    radioText: string,
    radioTone: StrategyAdviceResult['radioTone'],
    forcePreferAggA = false,
    forcePreferAggB = true
  ): StrategyAdviceResult => {
    let aLap = clampLap(optA.targetLap);
    let bLap = clampLap(optB.targetLap);
    let doubleStackNoted = false;

    // 팀메이트가 지금 피트 중이고 긴급/기상 강제 상황이 아니면 더블스택 방지를 위해 1랩 오프셋
    if (allowDoubleStackOffset && ctx.teammatePittingSoon && curLap < maxPitLap) {
      if (aLap === curLap) {
        aLap = curLap + 1;
        doubleStackNoted = true;
      }
      if (bLap === curLap) {
        bLap = curLap + 1;
        doubleStackNoted = true;
      }
    }

    // 재고 확인 및 소진 컴파운드 대체 (단, 우천/건조 직접 지시에서 가용 재고가 있을 때 보정)
    const remAfterA = Math.max(1, ctx.raceLaps - aLap);
    const remAfterB = Math.max(1, ctx.raceLaps - bLap);
    const resA = resolveCompoundWithStock(
      optA.compound,
      ctx.tireStock,
      remAfterA,
      ctx.raceLaps,
      forcePreferAggA
    );
    const resB = resolveCompoundWithStock(
      optB.compound,
      ctx.tireStock,
      remAfterB,
      ctx.raceLaps,
      forcePreferAggB,
      resA.compound === 'wet' || resA.compound === 'intermediate' ? undefined : resA.compound
    );

    if (bLap === aLap && curLap < maxPitLap && resA.compound === resB.compound) {
      bLap = aLap < maxPitLap ? aLap + 1 : Math.max(curLap, aLap - 1);
    }

    const rejoinA = simulatePitRejoin(ctx, aLap, curLap, wearPerLap);
    const rejoinB = simulatePitRejoin(ctx, bLap, curLap, wearPerLap);

    const finalSummary = doubleStackNoted ? `${summary} · 더블스택 회피` : summary;
    const finalRadio = doubleStackNoted
      ? `${radioText} (동료 피트 중이라 더블스택을 피해 1랩 뒤로 조정했습니다.)`
      : radioText;

    return {
      options: [
        {
          ...optA,
          targetLap: aLap,
          compound: resA.compound,
          tireStockTag: resA.stockTag ?? optA.tireStockTag,
          rejoinPos: rejoinA.rejoinPos ?? optA.rejoinPos,
          rejoinTraffic: rejoinA.rejoinTraffic ?? optA.rejoinTraffic,
        },
        {
          ...optB,
          targetLap: bLap,
          compound: resB.compound,
          tireStockTag: resB.stockTag ?? optB.tireStockTag,
          rejoinPos: rejoinB.rejoinPos ?? optB.rejoinPos,
          rejoinTraffic: rejoinB.rejoinTraffic ?? optB.rejoinTraffic,
        },
      ],
      contextSummary: finalSummary,
      radioText: finalRadio,
      radioTone,
      predictedCliffLap,
    };
  };

  // 1-A. 우천 중 폭우 악화 예보 (약한 비 -> 곧 폭우 강해짐): 인터 낭비 대신 WET 선제 대응
  if (
    reason === 'weather_worsening' ||
    (reason === 'weather_wet' && outlook.phase === 'intensifying_heavy')
  ) {
    const heavyLap = etaLaps !== null && etaLaps <= 0.65 ? curLap : changeLap;
    const labelB = heavyLap === curLap ? '인터 1랩 버티기' : '즉시 인터 대응';
    return finalizeOptions(
      { id: 1, code: 'PLAN A', label: '폭우 선제 풀웨트', targetLap: heavyLap, compound: 'wet' },
      { id: 2, code: 'PLAN B', label: labelB, targetLap: curLap, compound: 'intermediate' },
      `${carTag} · ${outlook.summary}`,
      `곧 폭우로 강해질 전망입니다! 지금 인터로 바꾸기보다 1번 플랜 A ${heavyLap}랩 WET 선제 대응, 2번 플랜 B 이번 랩 INTER 중 선택하세요.`,
      'urgent'
    );
  }

  // 1-B. 우천 중 약화 또는 곧 그침 예보: 불필요한 풀웨트/인터 교체 대신 버티고 직행해 피트 1회 절약
  if (
    reason === 'weather_easing' ||
    (reason === 'weather_wet' &&
      (outlook.phase === 'easing_to_light' || outlook.phase === 'drying_soon'))
  ) {
    if (outlook.phase === 'drying_soon' && (etaLaps === null || etaLaps <= 1.8)) {
      const dryLap = clampLap(Math.max(curLap + 1, changeLap));
      const dryComp = pickDryCompound(
        Math.max(1, ctx.raceLaps - dryLap),
        ctx.raceLaps,
        isTireSaver,
        isTireEater,
        !isFrontPack
      );
      return finalizeOptions(
        { id: 1, code: 'PLAN A', label: '비 그침 대기 슬릭', targetLap: dryLap, compound: dryComp },
        { id: 2, code: 'PLAN B', label: '안전 인터 단기 대응', targetLap: curLap, compound: 'intermediate' },
        `${carTag} · ${outlook.summary}`,
        `비가 금방 그칠 전망입니다! 버티다 피트를 아끼는 1번 ${dryLap}랩 ${dryComp.toUpperCase()} 직행, 안전하게 2번 이번 랩 INTER 중 선택하세요.`,
        'warn'
      );
    }

    const currentlyWet = ctx.currentCompound === 'wet';
    const optA: StrategyOptionPlan = currentlyWet
      ? {
          id: 1,
          code: 'PLAN A',
          label: '약화 시점 인터 전환',
          targetLap: clampLap(Math.max(curLap + 1, changeLap)),
          compound: 'intermediate',
        }
      : {
          id: 1,
          code: 'PLAN A',
          label: '인터로 약화 대기',
          targetLap: curLap,
          compound: 'intermediate',
        };
    const optB: StrategyOptionPlan = currentlyWet
      ? {
          id: 2,
          code: 'PLAN B',
          label: '즉시 인터 선제 전환',
          targetLap: curLap,
          compound: 'intermediate',
        }
      : {
          id: 2,
          code: 'PLAN B',
          label: '안전 풀웨트 단기',
          targetLap: curLap,
          compound: 'wet',
        };
    return finalizeOptions(
      optA,
      optB,
      `${carTag} · ${outlook.summary}`,
      `강한 비구름이 빠져나가 곧 빗줄기가 약해질 전망입니다! 1번 플랜 A ${optA.targetLap}랩 ${optA.compound.toUpperCase()}, 2번 플랜 B ${optB.targetLap}랩 ${optB.compound.toUpperCase()} 중 선택하세요.`,
      'info'
    );
  }

  // 1-C. 일반 우천 크로스오버 (건조/인터 -> 젖은 노면 지속)
  if (reason === 'weather_wet') {
    if (wetness >= 0.65) {
      const compA: TireCompound = 'wet';
      const compB: TireCompound = isCornerSpec ? 'intermediate' : 'wet';
      const labelB = isCornerSpec ? '코너링 버티기' : '1랩 대기 폭우';
      const lapB = clampLap(curLap + 1);
      return finalizeOptions(
        { id: 1, code: 'PLAN A', label: '즉시 폭우 대응', targetLap: curLap, compound: compA },
        { id: 2, code: 'PLAN B', label: labelB, targetLap: lapB, compound: compB },
        `${carTag} · ${outlook.summary}`,
        `폭우 노면입니다! ${posTag} 전략으로 1번 이번 랩 ${compA.toUpperCase()}, 2번 ${lapB}랩 ${compB.toUpperCase()} 중 선택하세요.`,
        'urgent'
      );
    }
    const compA: TireCompound = 'intermediate';
    const wantPreWet = isBackPack || outlook.peakCondition === 'HEAVY_RAIN';
    const compB: TireCompound = wantPreWet ? 'wet' : 'intermediate';
    const lapB = wantPreWet ? curLap : clampLap(curLap + 1);
    const labelB = wantPreWet ? '폭우 선제 도박' : '1랩 대기 대응';
    return finalizeOptions(
      { id: 1, code: 'PLAN A', label: '즉시 우천 대응', targetLap: curLap, compound: compA },
      { id: 2, code: 'PLAN B', label: labelB, targetLap: lapB, compound: compB },
      `${carTag} · ${posTag} · ${outlook.summary}`,
      `노면이 젖어 크로스오버 시점입니다! 1번 플랜 A 이번 랩 ${compA.toUpperCase()}, 2번 플랜 B ${lapB}랩 ${compB.toUpperCase()} 중 선택하세요.`,
      'urgent'
    );
  }

  // 2. 건조 크로스오버 (우천 타이어 -> 슬릭)
  if (reason === 'weather_dry') {
    const compA = pickDryCompound(
      remLapsTotal,
      ctx.raceLaps,
      isTireSaver,
      isTireEater,
      isBackPack || isMidPack
    );
    const compB = pickDryCompound(
      Math.max(1, remLapsTotal - 1),
      ctx.raceLaps,
      isTireSaver,
      isTireEater,
      false,
      compA
    );
    const lapB = clampLap(curLap + 1);
    return finalizeOptions(
      {
        id: 1,
        code: 'PLAN A',
        label: isBackPack ? '즉시 공격 슬릭' : '즉시 슬릭 전환',
        targetLap: curLap,
        compound: compA,
      },
      { id: 2, code: 'PLAN B', label: '완전 건조 후 전환', targetLap: lapB, compound: compB },
      `${carTag} · ${posTag} · 건조 전환`,
      `노면이 말랐습니다! ${posTag} 전략으로 1번 이번 랩 ${compA.toUpperCase()}, 2번 ${lapB}랩 ${compB.toUpperCase()} 중 선택하세요.`,
      'warn'
    );
  }

  // 3. 단기/중기 기상 예보 선제 대응 (비 접근 예보 / 그침 예보)
  if (reason === 'weather_forecast') {
    if (outlook.phase === 'rain_approaching' || wetness < 0.22) {
      const rainLap = clampLap(Math.max(curLap, curLap + Math.round(etaLaps ?? 1)));
      const rainComp: TireCompound =
        outlook.peakCondition === 'HEAVY_RAIN' ? 'wet' : 'intermediate';
      const labelA = isBriefRain ? '소나기 대비 인터' : '강우 시점 원스톱';
      const bIsWait = rainLap === curLap && curLap < maxPitLap;
      const optB: StrategyOptionPlan = bIsWait
        ? { id: 2, code: 'PLAN B', label: '1랩 버티기 후 전환', targetLap: clampLap(curLap + 1), compound: rainComp }
        : { id: 2, code: 'PLAN B', label: '강우 전 소프트 공격', targetLap: curLap, compound: 'soft' };
      const etaLapsDisp = Math.max(1, Math.round(etaLaps ?? 1));
      return finalizeOptions(
        {
          id: 1,
          code: 'PLAN A',
          label: labelA,
          targetLap: rainLap,
          compound: rainComp,
        },
        optB,
        `${carTag} · ${outlook.summary}`,
        `약 ${etaLapsDisp}랩 후 비가 예보되어 전략을 조정합니다! 1번 ${rainLap}랩 ${rainComp.toUpperCase()}(${labelA}), 2번 ${optB.targetLap}랩 ${optB.compound.toUpperCase()} 중 선택하세요.`,
        'warn'
      );
    }
    const waitLap = clampLap(Math.max(curLap + 1, changeLap));
    const dryComp = pickDryCompound(
      Math.max(1, ctx.raceLaps - waitLap),
      ctx.raceLaps,
      isTireSaver,
      isTireEater,
      !isFrontPack
    );
    return finalizeOptions(
      { id: 1, code: 'PLAN A', label: '건조 대기 슬릭', targetLap: waitLap, compound: dryComp },
      { id: 2, code: 'PLAN B', label: '인터 단기 버티기', targetLap: curLap, compound: 'intermediate' },
      `${carTag} · ${outlook.summary}`,
      `곧 비가 그칠 전망입니다! 1번 ${waitLap}랩 ${dryComp.toUpperCase()} 건조 전환, 2번 이번 랩 INTER 교체 중 선택하세요.`,
      'info'
    );
  }

  // 4. 긴급 손상 / 타이어 절벽 (미래 기상 예보도 함께 반영해 중복 피트 방지)
  if (reason === 'wing_damage' || reason === 'tire_cliff') {
    const lapB = clampLap(curLap + 1);
    const rainImminent =
      outlook.phase === 'rain_approaching' && etaLaps !== null && etaLaps <= 0.9;
    const dryingOrEasing =
      outlook.phase === 'drying_soon' || outlook.phase === 'easing_to_light';
    const heavyImminent =
      outlook.phase === 'intensifying_heavy' && etaLaps !== null && etaLaps <= 0.9;

    let compA: TireCompound;
    let compB: TireCompound;
    let labelA = '이번 랩 긴급 피트';
    let labelB = lapB === curLap ? '공격 대안' : '다음 랩 대응 피트';

    if (wetness >= 0.65) {
      compA = dryingOrEasing ? 'intermediate' : 'wet';
      compB = dryingOrEasing ? 'wet' : 'intermediate';
      if (dryingOrEasing) labelA = '약화 대비 인터 절충';
    } else if (wetness >= 0.22) {
      compA = heavyImminent ? 'wet' : 'intermediate';
      compB = heavyImminent ? 'intermediate' : 'wet';
      if (heavyImminent) labelA = '폭우 선제 풀웨트';
    } else {
      compA = pickDryCompound(remLapsTotal, ctx.raceLaps, isTireSaver, isTireEater, isBackPack);
      if (rainImminent) {
        compB = outlook.peakCondition === 'HEAVY_RAIN' ? 'wet' : 'intermediate';
        labelB = '강우 선제 원스톱';
      } else {
        compB = pickDryCompound(
          Math.max(1, remLapsTotal - 1),
          ctx.raceLaps,
          isTireSaver,
          isTireEater,
          isStraightBeast && !isFrontPack,
          compA
        );
      }
    }

    const reasonText =
      reason === 'wing_damage' ? '프론트윙 파손 확인!' : '타이어 절벽 진입!';
    const weatherNote = rainImminent
      ? ' 곧 비 예보가 있어 2번 우천 타이어 선제 장착도 가능합니다.'
      : dryingOrEasing && wetness >= 0.22
        ? ' 비가 약화·건조될 전망이라 인터 절충안을 포함했습니다.'
        : '';
    return finalizeOptions(
      { id: 1, code: 'PLAN A', label: labelA, targetLap: curLap, compound: compA },
      {
        id: 2,
        code: 'PLAN B',
        label: labelB,
        targetLap: rainImminent ? curLap : lapB,
        compound: compB,
      },
      `${carTag} · 긴급 피트 (${outlook.summary})`,
      `${reasonText}${weatherNote} 1번 이번 랩 ${compA.toUpperCase()}, 2번 ${rainImminent ? curLap : lapB}랩 ${compB.toUpperCase()} 중 선택하세요.`,
      'urgent'
    );
  }

  // 4-B. 직접 라이벌 피트 실시간 대응 (뒤차 언더컷 커버 / 앞차 피트 시 오버컷·맞대응)
  if (reason === 'rival_undercut' || reason === 'rival_overcut_chance') {
    const rival = ctx.rivalPitEvent;
    const rivalName = rival?.driverCode ?? '라이벌';
    const wetTire = wetness >= 0.65 ? 'wet' : wetness >= 0.22 ? 'intermediate' : null;
    const nowRejoin = simulatePitRejoin(ctx, curLap, curLap, wearPerLap);
    const laterLap = clampLap(curLap + 2);

    if (reason === 'rival_undercut') {
      const compCover =
        wetTire ??
        pickDryCompound(remLapsTotal, ctx.raceLaps, isTireSaver, isTireEater, true);
      const compExtend =
        wetTire ??
        pickDryCompound(
          Math.max(1, ctx.raceLaps - laterLap),
          ctx.raceLaps,
          isTireSaver,
          isTireEater,
          false,
          compCover
        );
      return finalizeOptions(
        { id: 1, code: 'PLAN A', label: '언더컷 커버', targetLap: curLap, compound: compCover, stopsHint: '1-STOP' },
        { id: 2, code: 'PLAN B', label: '오버컷 연장', targetLap: laterLap, compound: compExtend, stopsHint: '1-STOP' },
        `언더컷 위협 (${rivalName} 피트)`,
        `${rivalName}이(가) 피트인해 언더컷을 시도합니다! 1번 이번 랩 ${compCover.toUpperCase()} 커버 방어, 2번 ${laterLap}랩 ${compExtend.toUpperCase()} 오버컷 중 선택하세요.`,
        'urgent',
        true,
        false
      );
    }

    // rival_overcut_chance (바로 앞차 피트)
    const nowTraffic = nowRejoin.rejoinTraffic === 'traffic';
    const compNow =
      wetTire ??
      pickDryCompound(remLapsTotal, ctx.raceLaps, isTireSaver, isTireEater, true);
    const compOvercut =
      wetTire ??
      pickDryCompound(
        Math.max(1, ctx.raceLaps - laterLap),
        ctx.raceLaps,
        isTireSaver,
        isTireEater,
        false,
        compNow
      );

    if (nowTraffic) {
      return finalizeOptions(
        { id: 1, code: 'PLAN A', label: '오버컷 푸시', targetLap: laterLap, compound: compOvercut, stopsHint: '1-STOP' },
        { id: 2, code: 'PLAN B', label: '즉시 맞대응', targetLap: curLap, compound: compNow, stopsHint: '1-STOP' },
        `${rivalName} 피트 · 클린에어 오버컷`,
        `앞차 ${rivalName}이(가) 피트인했습니다! 지금 들어가면 트래픽이므로 1번 ${laterLap}랩 오버컷 푸시, 2번 이번 랩 맞대응 중 선택하세요.`,
        'warn',
        false,
        true
      );
    }

    return finalizeOptions(
      { id: 1, code: 'PLAN A', label: '즉시 맞대응 피트', targetLap: curLap, compound: compNow, stopsHint: '1-STOP' },
      { id: 2, code: 'PLAN B', label: '클린에어 오버컷', targetLap: laterLap, compound: compOvercut, stopsHint: '1-STOP' },
      `${rivalName} 피트 · 맞대응 기회`,
      `앞차 ${rivalName}이(가) 피트인했습니다! 복귀 구간이 여유로우니 1번 이번 랩 맞대응, 2번 ${laterLap}랩 오버컷 중 선택하세요.`,
      'warn',
      true,
      false
    );
  }

  // 5. 일반 능동 전략 (initial / position_shift):
  //    차량 특성 × 기상(현재+예보) × 실측 절벽 예측 × 트래픽 회피 × 1/2스톱 총 시간 비교 결합
  const baseRatio = 0.5;
  const carShift = isTireSaver ? 0.08 : isTireEater ? -0.07 : 0;

  let ratioA = baseRatio + carShift;
  let ratioB = baseRatio - 0.14;
  let labelA = isTireSaver ? '타이어 절약 연장' : isTireEater ? '조기 안전 교체' : '정석 스틴트';
  let labelB = '공격 언더컷';
  let preferAggA = false;
  let preferAggB = true;

  if (isFrontPack) {
    if (underThreat) {
      ratioA = 0.44 + (isTireSaver ? 0.04 : -0.04);
      ratioB = 0.6 + carShift * 0.5;
      labelA = '언더컷 커버 방어';
      labelB = '트랙 포지션 연장';
      preferAggA = false;
      preferAggB = false;
    } else {
      ratioA = 0.56 + carShift;
      ratioB = 0.42;
      labelA = '선두 안정 스틴트';
      labelB = '안정 커버 피트';
      preferAggA = false;
      preferAggB = true;
    }
  } else if (isMidPack) {
    if (canUndercut || isStraightBeast) {
      ratioA = Math.max(0.28, 0.42 + carShift * 0.4);
      ratioB = Math.min(0.76, 0.58 + carShift);
      labelA = isStraightBeast ? '직선 가속 언더컷' : '공격 언더컷';
      labelB = '오버컷 공략';
      preferAggA = true;
      preferAggB = false;
    } else {
      ratioA = 0.52 + carShift;
      ratioB = 0.38;
      labelA = isTireSaver ? '오버컷 연장' : '표준 전략';
      labelB = '조기 언더컷';
      preferAggA = false;
      preferAggB = true;
    }
  } else {
    // 하위권 (P13~P22): 역전용 역발상 이원화
    ratioA = Math.min(0.78, 0.62 + carShift);
    ratioB = Math.max(0.24, 0.34 - (isTireEater ? 0.04 : 0));
    labelA = '역전 롱 스틴트';
    labelB = '조기 반격 언더컷';
    preferAggA = true;
    preferAggB = true;
  }

  let lapA = clampLap(curLap + Math.max(0, Math.round(remLapsTotal * ratioA)));
  let lapB = clampLap(curLap + Math.max(0, Math.round(remLapsTotal * ratioB)));
  if (ctx.raceLaps >= 3 && lapA === curLap && ratioA > 0.35 && curLap < maxPitLap) {
    lapA = clampLap(curLap + 1);
  }

  // 마른 노면 주행 중 실측·예측 타이어 절벽 랩이 레이스 종료 전이라면 절벽 이전으로 윈도우 제한
  const maxSafeDryLap =
    wetness < 0.22 && predictedCliffLap < ctx.raceLaps
      ? Math.max(curLap, Math.min(maxPitLap, predictedCliffLap))
      : maxPitLap;
  if (wetness < 0.22 && !rainSoon) {
    lapA = Math.min(lapA, maxSafeDryLap);
    lapB = Math.min(lapB, maxSafeDryLap);
  }

  // 트래픽 회피 보정 (건조 일반 주행 시 Plan A가 트래픽 팩에 갇히면 인접 클린에어 랩 탐색)
  if (wetness < 0.22 && !rainSoon && ctx.racersSnapshot && ctx.racersSnapshot.length > 0) {
    const simA = simulatePitRejoin(ctx, lapA, curLap, wearPerLap);
    if (simA.rejoinTraffic === 'traffic') {
      const candidates = [lapA + 1, lapA - 1, lapA + 2, lapA - 2].filter(
        (l) => l >= curLap && l <= maxSafeDryLap
      );
      let bestLap = lapA;
      let bestScore = 2; // 0=clean, 1=moderate, 2=traffic
      for (const cand of candidates) {
        const s = simulatePitRejoin(ctx, cand, curLap, wearPerLap);
        const sc = s.rejoinTraffic === 'clean' ? 0 : s.rejoinTraffic === 'moderate' ? 1 : 2;
        if (sc < bestScore) {
          bestScore = sc;
          bestLap = cand;
          if (sc === 0) break;
        }
      }
      if (bestLap !== lapA) {
        lapA = bestLap;
        labelA = bestLap > curLap ? '트래픽 회피 연장' : '클린에어 조기 피트';
      }
    }
  }

  if (lapA === lapB && maxPitLap > curLap) {
    lapB = lapA > curLap ? lapA - 1 : Math.min(maxPitLap, lapA + 1);
  }

  let compA: TireCompound;
  let compB: TireCompound;
  let stopsHintA: '1-STOP' | '2-STOP' | undefined;
  let stopsHintB: '1-STOP' | '2-STOP' | undefined;

  if (wetness >= 0.65) {
    if (outlook.phase === 'drying_soon' && (etaLaps === null || etaLaps <= 1.8)) {
      const dryLap = clampLap(Math.max(curLap + 1, changeLap));
      compA = pickDryCompound(
        Math.max(1, ctx.raceLaps - dryLap),
        ctx.raceLaps,
        isTireSaver,
        isTireEater,
        !isFrontPack
      );
      compB = 'intermediate';
      lapA = dryLap;
      lapB = clampLap(curLap + 1);
      labelA = '건조 직행 버티기';
      labelB = '인터 안전 전환';
    } else if (outlook.phase === 'easing_to_light') {
      compA = 'intermediate';
      compB = 'wet';
      lapA = clampLap(Math.max(curLap + 1, changeLap));
      labelA = '약화 시점 인터 전환';
      labelB = '폭우 유지 스틴트';
    } else {
      compA = 'wet';
      compB = isCornerSpec ? 'intermediate' : 'wet';
      labelA = isFrontPack ? '폭우 선두 방어' : '폭우 안정 스틴트';
      labelB = isCornerSpec ? '인터 코너링 공략' : '폭우 대체 스틴트';
    }
  } else if (wetness >= 0.22) {
    if (outlook.phase === 'intensifying_heavy') {
      lapA = etaLaps !== null && etaLaps <= 0.65 ? curLap : changeLap;
      compA = 'wet';
      compB = 'intermediate';
      labelA = '폭우 선제 풀웨트';
      labelB = '인터 버티기';
    } else if (outlook.phase === 'drying_soon' && (etaLaps === null || etaLaps <= 1.8)) {
      const dryLap = clampLap(Math.max(curLap + 1, changeLap));
      compA = pickDryCompound(
        Math.max(1, ctx.raceLaps - dryLap),
        ctx.raceLaps,
        isTireSaver,
        isTireEater,
        !isFrontPack
      );
      compB = 'intermediate';
      lapA = dryLap;
      labelA = '건조 대기 슬릭';
      labelB = '인터 안정 연장';
    } else {
      compA = 'intermediate';
      compB = outlook.peakCondition === 'HEAVY_RAIN' || isBackPack ? 'wet' : 'intermediate';
      labelA = '우천 인터 스틴트';
      labelB = compB === 'wet' ? '폭우 대비 풀웨트' : '우천 대체 스틴트';
    }
  } else if (rainSoon) {
    // 건조/흐림 중 비 접근 예보: 예상 강우 랩에 맞춰 원스톱 선제 설계
    const rainComp: TireCompound =
      outlook.peakCondition === 'HEAVY_RAIN' ? 'wet' : 'intermediate';
    const rainLap = clampLap(Math.max(curLap, curLap + Math.round(etaLaps ?? 1)));
    lapA = rainLap;
    compA = rainComp;
    compB = 'soft';
    labelA = isBriefRain ? '소나기 대비 인터' : '비 접근 원스톱 대기';
    labelB = '강우 전 소프트 공격';
  } else {
    const remAfterA = Math.max(1, ctx.raceLaps - lapA);
    const remAfterB = Math.max(1, ctx.raceLaps - lapB);
    compA = pickDryCompound(
      remAfterA,
      ctx.raceLaps,
      isTireSaver,
      isTireEater,
      preferAggA,
      ctx.pitStopsCompleted === 0 && ctx.currentCompound === 'hard' && !isTireEater
        ? 'hard'
        : undefined
    );
    compB = pickDryCompound(
      remAfterB,
      ctx.raceLaps,
      isTireSaver,
      isTireEater,
      preferAggB,
      compA
    );
    stopsHintA = '1-STOP';
    stopsHintB = '1-STOP';

    // 중·장거리 드라이 레이스에서 1스톱 vs 2스톱 총 시간 비교 (재고가 2회 피트를 허용할 때만)
    const availableDrySets = ctx.tireStock
      ? DRY_COMPOUNDS.reduce((sum, c) => sum + (ctx.tireStock?.[c]?.availableForPit ?? 0), 0)
      : 3;
    if (remLapsTotal >= 8 && availableDrySets >= 2) {
      const pitLoss = ctx.pitLossSec ?? 21.5;
      const stint1Laps = lapA - curLap;
      const oneStopLoss =
        estimateStintTimeLossSec(ctx.tireLife, wearPerLap, stint1Laps, ctx.currentCompound, estLapSec) +
        pitLoss +
        estimateStintTimeLossSec(
          1.0,
          estimateWearPerLap(compA, estLapSec, carStats.tireManagement),
          remAfterA,
          compA,
          estLapSec
        );

      const lap2Early = clampLap(curLap + Math.max(1, Math.round(remLapsTotal * 0.3)));
      const midStintLaps = Math.max(2, Math.round((ctx.raceLaps - lap2Early) * 0.52));
      const finalStintLaps = Math.max(1, ctx.raceLaps - lap2Early - midStintLaps);
      const twoCompMid: TireCompound =
        ctx.tireStock && (ctx.tireStock.soft?.availableForPit ?? 0) === 0 ? 'medium' : 'soft';
      const twoCompEnd: TireCompound =
        twoCompMid === 'soft' && ctx.tireStock && (ctx.tireStock.soft?.availableForPit ?? 0) < 2
          ? 'medium'
          : twoCompMid;

      const twoStopLoss =
        estimateStintTimeLossSec(
          ctx.tireLife,
          wearPerLap,
          lap2Early - curLap,
          ctx.currentCompound,
          estLapSec
        ) +
        pitLoss +
        estimateStintTimeLossSec(
          1.0,
          estimateWearPerLap(twoCompMid, estLapSec, carStats.tireManagement),
          midStintLaps,
          twoCompMid,
          estLapSec
        ) +
        pitLoss +
        estimateStintTimeLossSec(
          1.0,
          estimateWearPerLap(twoCompEnd, estLapSec, carStats.tireManagement),
          finalStintLaps,
          twoCompEnd,
          estLapSec
        );

      const attackThreshold = isTireEater || !isFrontPack ? 2.5 : -0.5;
      if (twoStopLoss <= oneStopLoss + attackThreshold) {
        lapB = lap2Early;
        compB = twoCompMid;
        labelB = '2스톱 어택';
        stopsHintB = '2-STOP';
      }
    }
  }

  const hasWeatherOutlook =
    outlook.phase !== 'steady_dry' && outlook.phase !== 'steady_wet';
  const summary = hasWeatherOutlook
    ? `${carTag} · ${outlook.summary}`
    : `${carTag} · ${posTag}`;
  const intro =
    reason === 'position_shift'
      ? `상황 변화(${posTag}) 반영 전략:`
      : `맞춤 피트 전략(${summary}):`;

  return finalizeOptions(
    {
      id: 1,
      code: 'PLAN A',
      label: labelA,
      targetLap: lapA,
      compound: compA,
      stopsHint: stopsHintA,
    },
    {
      id: 2,
      code: 'PLAN B',
      label: labelB,
      targetLap: lapB,
      compound: compB,
      stopsHint: stopsHintB,
    },
    summary,
    `${intro} 1번 플랜 A ${lapA}랩 ${compA.toUpperCase()}, 2번 플랜 B ${lapB}랩 ${compB.toUpperCase()} 중 선택하세요.`,
    'info',
    preferAggA,
    preferAggB
  );
}
