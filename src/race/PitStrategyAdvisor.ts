import type { TireCompound } from '../physics/CarPhysics';
import type { TeamDef } from '../track/types';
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
  | 'position_shift';

export interface StrategyOptionPlan {
  id: 1 | 2;
  code: 'PLAN A' | 'PLAN B';
  label: string;
  targetLap: number;
  compound: TireCompound;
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
  /** 예상 랩타임(초): 기상 변화 ETA를 랩 수로 환산하는 데 사용 */
  estLapSec?: number;
}

export interface StrategyAdviceResult {
  options: [StrategyOptionPlan, StrategyOptionPlan];
  contextSummary: string;
  radioText: string;
  radioTone: 'info' | 'warn' | 'urgent';
}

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
 * 차량 특성(carStats), 현재 기상·단기 예보(WeatherState), 현재 포지션·앞뒤 격차를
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

  const finalizeOptions = (
    optA: StrategyOptionPlan,
    optB: StrategyOptionPlan,
    summary: string,
    radioText: string,
    radioTone: StrategyAdviceResult['radioTone']
  ): StrategyAdviceResult => {
    const aLap = clampLap(optA.targetLap);
    let bLap = clampLap(optB.targetLap);
    if (bLap === aLap && curLap < maxPitLap && optA.compound === optB.compound) {
      bLap = aLap < maxPitLap ? aLap + 1 : Math.max(curLap, aLap - 1);
    }
    return {
      options: [
        { ...optA, targetLap: aLap },
        { ...optB, targetLap: bLap },
      ],
      contextSummary: summary,
      radioText,
      radioTone,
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

  // 5. 일반 능동 전략 (initial / position_shift): 차량 특성 × 기상(현재+예보) × 포지션 결합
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
  if (lapA === lapB && maxPitLap > curLap) {
    lapB = lapA > curLap ? lapA - 1 : Math.min(maxPitLap, lapA + 1);
  }

  let compA: TireCompound;
  let compB: TireCompound;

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
    { id: 1, code: 'PLAN A', label: labelA, targetLap: lapA, compound: compA },
    { id: 2, code: 'PLAN B', label: labelB, targetLap: lapB, compound: compB },
    summary,
    `${intro} 1번 플랜 A ${lapA}랩 ${compA.toUpperCase()}, 2번 플랜 B ${lapB}랩 ${compB.toUpperCase()} 중 선택하세요.`,
    reason === 'position_shift' ? 'info' : 'info'
  );
}
