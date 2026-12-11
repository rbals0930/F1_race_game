import type { TrackEnvironmentTheme } from '../track/types';

/** 로비에서 선택 가능한 날씨 프리셋 */
export type WeatherPreset = 'dry' | 'wet' | 'dynamic';

/** 4단계 트랙 기상 상태 */
export type WeatherCondition = 'DRY' | 'CLOUDY' | 'LIGHT_RAIN' | 'HEAVY_RAIN';

/** 향후 2~3랩 기준 중기 기상 전망 단계 */
export type WeatherOutlookPhase =
  | 'steady_dry'
  | 'rain_approaching'
  | 'intensifying_heavy'
  | 'easing_to_light'
  | 'drying_soon'
  | 'steady_wet';

/** 후속 기상 세그먼트 예보 정보 */
export interface WeatherForecastSegment {
  condition: WeatherCondition;
  etaSec: number;
  durationSec: number | null;
}

/** 다단계 기상 타임라인을 요약한 중기 기상 전망 */
export interface WeatherOutlook {
  phase: WeatherOutlookPhase;
  etaSec: number | null;
  peakCondition: WeatherCondition;
  rainDurationSec: number | null;
  summary: string;
}

/** 단기·중기 기상 예보 정보 */
export interface WeatherForecast {
  nextCondition: WeatherCondition | null;
  etaSec: number | null;
  trend: 'drying' | 'stable' | 'worsening';
  upcoming: WeatherForecastSegment[];
  outlook: WeatherOutlook;
}

/** 외부(세션·HUD·렌더러·오디오)에 전달되는 현재 기상 스냅샷 */
export interface WeatherState {
  preset: WeatherPreset;
  condition: WeatherCondition;
  rainIntensity: number; // 0.0 ~ 1.0
  cloudCover: number; // 0.0 ~ 1.0
  trackWetness: number; // 0.0 ~ 1.0
  trackTempC: number; // 노면 온도 (°C)
  ambientTempC: number; // 대기 온도 (°C)
  drsDisabledByWeather: boolean;
  forecast: WeatherForecast;
}

/** 기상 변화 및 예보 시 발생하는 이산 이벤트 */
export interface WeatherEvent {
  type:
    | 'forecast_rain'
    | 'forecast_dry'
    | 'forecast_heavy_rain'
    | 'forecast_rain_easing'
    | 'rain_started'
    | 'heavy_rain'
    | 'rain_stopped'
    | 'drs_disabled'
    | 'drs_enabled';
  nextCondition?: WeatherCondition;
  etaSec?: number;
}

interface WeatherSegment {
  endSec: number;
  condition: WeatherCondition;
  forecastEmitted: boolean;
}

/** FIA 규정 기준 우천 시 DRS 자동 비활성화 노면 젖음도 임계치 (25%) */
export const WEATHER_DRS_DISABLE_WETNESS = 0.25;

const CONDITION_TARGETS: Record<WeatherCondition, { rain: number; cloud: number }> = {
  DRY: { rain: 0, cloud: 0.0 },
  CLOUDY: { rain: 0, cloud: 0.58 },
  LIGHT_RAIN: { rain: 0.48, cloud: 0.84 },
  HEAVY_RAIN: { rain: 0.94, cloud: 1.0 },
};

const CONDITION_RANK: Record<WeatherCondition, number> = {
  DRY: 0,
  CLOUDY: 1,
  LIGHT_RAIN: 2,
  HEAVY_RAIN: 3,
};

/** 서킷 테마별 기본 건조 주간(라스베이거스는 야간) 대기·트랙 온도 */
const THEME_BASE_TEMPS: Record<TrackEnvironmentTheme, { ambient: number; track: number }> = {
  imola: { ambient: 25, track: 39 },
  spa: { ambient: 20, track: 31 },
  redbullring: { ambient: 23, track: 36 },
  lasvegas: { ambient: 16, track: 21 },
};

function isRainCondition(c: WeatherCondition): boolean {
  return c === 'LIGHT_RAIN' || c === 'HEAVY_RAIN';
}

/**
 * 4단계 날씨(DRY/CLOUDY/LIGHT_RAIN/HEAVY_RAIN)와 연속 노면 젖음도(0.0~1.0),
 * 기상 예보 및 DRS 안전 차단 상태를 시뮬레이션하는 순수 매니저.
 */
export class WeatherManager {
  private preset: WeatherPreset = 'dry';
  private condition: WeatherCondition = 'DRY';
  private rainIntensity = 0;
  private cloudCover = 0;
  private trackWetness = 0;
  private drsDisabledByWeather = false;
  private theme: TrackEnvironmentTheme = 'imola';
  private ambientTempC = 25;
  private trackTempC = 39;

  private elapsedSec = 0;
  private wetnessScale = 1.0;
  private segments: WeatherSegment[] = [];
  private activeSegmentIdx = 0;

  constructor() {
    this.reset('dry', 420);
  }

  /** 프리셋과 예상 레이스 시간에 맞춰 기상 타임라인과 초기 노면·온도 상태를 구성한다. */
  public reset(
    preset: WeatherPreset,
    estRaceDurationSec = 420,
    theme?: TrackEnvironmentTheme
  ): void {
    this.preset = preset;
    if (theme) {
      this.theme = theme;
    }
    this.elapsedSec = 0;
    this.activeSegmentIdx = 0;

    const span = Math.max(150, Math.min(900, estRaceDurationSec));
    // 짧은 5랩 단축 레이스에서도 젖음/건조 크로스오버가 충분히 진행되도록 속도 배율 보정
    this.wetnessScale = Math.max(1.0, Math.min(2.6, 360 / span));

    if (preset === 'dry') {
      this.segments = [{ endSec: Infinity, condition: 'DRY', forecastEmitted: false }];
      this.condition = 'DRY';
      this.rainIntensity = 0;
      this.cloudCover = 0;
      this.trackWetness = 0;
      this.drsDisabledByWeather = false;
      this.syncTempsImmediately(false);
      return;
    }

    if (preset === 'wet') {
      const startHeavy = Math.random() < 0.35;
      const first: WeatherCondition = startHeavy ? 'HEAVY_RAIN' : 'LIGHT_RAIN';
      const second: WeatherCondition = startHeavy ? 'LIGHT_RAIN' : 'HEAVY_RAIN';
      const third: WeatherCondition = 'LIGHT_RAIN';
      this.segments = [
        { endSec: span * 0.42, condition: first, forecastEmitted: false },
        { endSec: span * 0.78, condition: second, forecastEmitted: false },
        { endSec: Infinity, condition: third, forecastEmitted: false },
      ];
      this.condition = first;
      this.rainIntensity = startHeavy ? 0.88 : 0.56;
      this.cloudCover = 0.92;
      this.trackWetness = 0.72;
      this.drsDisabledByWeather = true;
      this.syncTempsImmediately(false);
      return;
    }

    // 동적 날씨(랜덤): 4가지 F1 전략 시나리오 중 하나를 선택해 시간 비율에 맞춰 배치
    const patternIdx = Math.floor(Math.random() * 4);
    if (patternIdx === 0) {
      // 맑음 -> 흐림 -> 약한 비 -> 폭우 -> 흐림 -> 맑음
      this.segments = [
        { endSec: span * 0.24, condition: 'DRY', forecastEmitted: false },
        { endSec: span * 0.38, condition: 'CLOUDY', forecastEmitted: false },
        { endSec: span * 0.6, condition: 'LIGHT_RAIN', forecastEmitted: false },
        { endSec: span * 0.78, condition: 'HEAVY_RAIN', forecastEmitted: false },
        { endSec: span * 0.9, condition: 'CLOUDY', forecastEmitted: false },
        { endSec: Infinity, condition: 'DRY', forecastEmitted: false },
      ];
      this.condition = 'DRY';
      this.rainIntensity = 0;
      this.cloudCover = 0;
      this.trackWetness = 0;
    } else if (patternIdx === 1) {
      // 흐림 출발 -> 약한 비 -> 폭우 -> 맑음
      this.segments = [
        { endSec: span * 0.18, condition: 'CLOUDY', forecastEmitted: false },
        { endSec: span * 0.42, condition: 'LIGHT_RAIN', forecastEmitted: false },
        { endSec: span * 0.66, condition: 'HEAVY_RAIN', forecastEmitted: false },
        { endSec: Infinity, condition: 'DRY', forecastEmitted: false },
      ];
      this.condition = 'CLOUDY';
      this.rainIntensity = 0;
      this.cloudCover = 0.55;
      this.trackWetness = 0;
    } else if (patternIdx === 2) {
      // 약한 비로 시작해 중반 이후 건조되는 레이스
      this.segments = [
        { endSec: span * 0.32, condition: 'LIGHT_RAIN', forecastEmitted: false },
        { endSec: span * 0.5, condition: 'CLOUDY', forecastEmitted: false },
        { endSec: Infinity, condition: 'DRY', forecastEmitted: false },
      ];
      this.condition = 'LIGHT_RAIN';
      this.rainIntensity = 0.48;
      this.cloudCover = 0.84;
      this.trackWetness = 0.45;
    } else {
      // 맑음 유지 후 중후반 갑작스러운 소나기(폭우 -> 약한 비)
      this.segments = [
        { endSec: span * 0.35, condition: 'DRY', forecastEmitted: false },
        { endSec: span * 0.5, condition: 'CLOUDY', forecastEmitted: false },
        { endSec: span * 0.8, condition: 'HEAVY_RAIN', forecastEmitted: false },
        { endSec: Infinity, condition: 'LIGHT_RAIN', forecastEmitted: false },
      ];
      this.condition = 'DRY';
      this.rainIntensity = 0;
      this.cloudCover = 0;
      this.trackWetness = 0;
    }

    this.drsDisabledByWeather = this.trackWetness >= WEATHER_DRS_DISABLE_WETNESS;
    this.syncTempsImmediately(false);
  }

  /** 현재 서킷 테마, 운량, 강우, 젖음도 및 주행 열기를 바탕으로 목표 대기·노면 온도를 계산한다. */
  private computeTargetTemps(hasTraffic: boolean): { ambient: number; track: number } {
    const base = THEME_BASE_TEMPS[this.theme] ?? THEME_BASE_TEMPS.imola;
    const drift = Math.sin(this.elapsedSec * 0.008) * 1.4;
    const targetAmbient = Math.max(
      10,
      Math.min(
        38,
        base.ambient - this.cloudCover * 3.5 - this.rainIntensity * 3.5 + drift * 0.6
      )
    );
    const targetTrack = Math.max(
      12,
      Math.min(
        52,
        base.track -
          this.cloudCover * 6.5 -
          this.trackWetness * 10.5 -
          this.rainIntensity * 3.0 +
          (hasTraffic ? 1.2 : 0) +
          drift
      )
    );
    return { ambient: targetAmbient, track: targetTrack };
  }

  /** 초기화 및 수동 테스트 시 목표 온도로 즉시 동기화한다. */
  private syncTempsImmediately(hasTraffic: boolean): void {
    const t = this.computeTargetTemps(hasTraffic);
    this.ambientTempC = t.ambient;
    this.trackTempC = t.track;
  }

  /** 고정 타임스텝마다 기상 상태, 노면 젖음도, 예보 및 상태 전환 이벤트를 갱신한다. */
  public step(dt: number, activeTraffic = true): WeatherEvent[] {
    const events: WeatherEvent[] = [];
    if (dt <= 0) return events;

    this.elapsedSec += dt;

    // 1. 기상 타임라인 세그먼트 전환 판별
    const prevCondition = this.condition;
    while (
      this.activeSegmentIdx < this.segments.length - 1 &&
      this.elapsedSec >= this.segments[this.activeSegmentIdx].endSec
    ) {
      this.activeSegmentIdx += 1;
    }
    const curSeg = this.segments[this.activeSegmentIdx];
    this.condition = curSeg ? curSeg.condition : this.condition;

    if (this.condition !== prevCondition) {
      if (!isRainCondition(prevCondition) && isRainCondition(this.condition)) {
        events.push({ type: 'rain_started' });
      }
      if (prevCondition !== 'HEAVY_RAIN' && this.condition === 'HEAVY_RAIN') {
        events.push({ type: 'heavy_rain' });
      }
      if (isRainCondition(prevCondition) && !isRainCondition(this.condition)) {
        events.push({ type: 'rain_stopped' });
      }
    }

    // 2. 다음 기상 변화까지 45초 이내로 접근 시 단기 예보 이벤트 1회 발행
    if (curSeg && this.activeSegmentIdx < this.segments.length - 1) {
      const nextSeg = this.segments[this.activeSegmentIdx + 1];
      const eta = Math.max(0, curSeg.endSec - this.elapsedSec);
      if (!curSeg.forecastEmitted && eta <= 45 && eta > 2) {
        if (!isRainCondition(this.condition) && isRainCondition(nextSeg.condition)) {
          curSeg.forecastEmitted = true;
          events.push({
            type: 'forecast_rain',
            nextCondition: nextSeg.condition,
            etaSec: eta,
          });
        } else if (isRainCondition(this.condition) && !isRainCondition(nextSeg.condition)) {
          curSeg.forecastEmitted = true;
          events.push({
            type: 'forecast_dry',
            nextCondition: nextSeg.condition,
            etaSec: eta,
          });
        } else if (this.condition === 'LIGHT_RAIN' && nextSeg.condition === 'HEAVY_RAIN') {
          curSeg.forecastEmitted = true;
          events.push({
            type: 'forecast_heavy_rain',
            nextCondition: nextSeg.condition,
            etaSec: eta,
          });
        } else if (this.condition === 'HEAVY_RAIN' && nextSeg.condition === 'LIGHT_RAIN') {
          curSeg.forecastEmitted = true;
          events.push({
            type: 'forecast_rain_easing',
            nextCondition: nextSeg.condition,
            etaSec: eta,
          });
        }
      }
    }

    // 3. 강우량 및 운량 부드러운 보간
    const targets = CONDITION_TARGETS[this.condition];
    const lerpAlpha = Math.min(1, dt * 0.28);
    this.rainIntensity += (targets.rain - this.rainIntensity) * lerpAlpha;
    this.cloudCover += (targets.cloud - this.cloudCover) * lerpAlpha;
    if (Math.abs(targets.rain - this.rainIntensity) < 0.001) {
      this.rainIntensity = targets.rain;
    }
    if (Math.abs(targets.cloud - this.cloudCover) < 0.001) {
      this.cloudCover = targets.cloud;
    }

    // 4. 연속 노면 젖음도(trackWetness) 누적 / 자연 건조
    if (this.rainIntensity > 0.02) {
      const targetMax = this.condition === 'LIGHT_RAIN' ? 0.56 : 1.0;
      if (this.trackWetness < targetMax) {
        const addRate = this.rainIntensity * 0.024 * this.wetnessScale;
        this.trackWetness = Math.min(targetMax, this.trackWetness + addRate * dt);
      } else if (this.trackWetness > targetMax + 0.02) {
        // 폭우 -> 약한 비 전환 시 물 빠짐으로 목표 젖음도까지 서서히 낮아짐
        this.trackWetness = Math.max(
          targetMax,
          this.trackWetness - 0.009 * this.wetnessScale * dt
        );
      }
    } else if (this.trackWetness > 0) {
      const dryBase = this.condition === 'DRY' ? 0.015 : 0.008;
      const trafficMult = activeTraffic ? 1.25 : 0.85;
      this.trackWetness = Math.max(
        0,
        this.trackWetness - dryBase * trafficMult * this.wetnessScale * dt
      );
    }

    // 5. 우천 노면 DRS 안전 차단 상태 갱신
    const nextDrsDisabled = this.trackWetness >= WEATHER_DRS_DISABLE_WETNESS;
    if (nextDrsDisabled !== this.drsDisabledByWeather) {
      this.drsDisabledByWeather = nextDrsDisabled;
      events.push({ type: nextDrsDisabled ? 'drs_disabled' : 'drs_enabled' });
    }

    // 6. 기상·젖음도·주행 차량 열기에 따른 대기 및 노면 온도 연속 변동
    const targetTemps = this.computeTargetTemps(activeTraffic);
    this.ambientTempC += (targetTemps.ambient - this.ambientTempC) * Math.min(1, dt * 0.03);
    this.trackTempC += (targetTemps.track - this.trackTempC) * Math.min(1, dt * 0.06);

    return events;
  }

  /** 시뮬레이션 테스트용으로 날씨와 노면 젖음도를 즉시 설정하고 전환 이벤트를 반환한다. */
  public setManualStateForTest(
    condition: WeatherCondition,
    trackWetness: number,
    rainIntensity?: number
  ): WeatherEvent[] {
    const events: WeatherEvent[] = [];
    const prevCondition = this.condition;
    const prevDrsDisabled = this.drsDisabledByWeather;

    this.condition = condition;
    this.cloudCover = CONDITION_TARGETS[condition].cloud;
    this.rainIntensity =
      rainIntensity !== undefined ? Math.max(0, Math.min(1, rainIntensity)) : CONDITION_TARGETS[condition].rain;
    this.trackWetness = Math.max(0, Math.min(1, trackWetness));
    this.drsDisabledByWeather = this.trackWetness >= WEATHER_DRS_DISABLE_WETNESS;
    this.segments = [{ endSec: Infinity, condition, forecastEmitted: false }];
    this.activeSegmentIdx = 0;
    this.syncTempsImmediately(false);

    if (!isRainCondition(prevCondition) && isRainCondition(condition)) {
      events.push({ type: 'rain_started' });
    }
    if (prevCondition !== 'HEAVY_RAIN' && condition === 'HEAVY_RAIN') {
      events.push({ type: 'heavy_rain' });
    }
    if (isRainCondition(prevCondition) && !isRainCondition(condition)) {
      events.push({ type: 'rain_stopped' });
    }
    if (this.drsDisabledByWeather !== prevDrsDisabled) {
      events.push({ type: this.drsDisabledByWeather ? 'drs_disabled' : 'drs_enabled' });
    }
    return events;
  }

  /** 시뮬레이션 테스트용으로 현재 상태와 후속 기상 타임라인(다단계 예보)을 즉시 설정한다. */
  public setManualForecastForTest(
    condition: WeatherCondition,
    trackWetness: number,
    upcoming: Array<{ condition: WeatherCondition; afterSec: number; durationSec?: number }>,
    rainIntensity?: number
  ): WeatherEvent[] {
    const events = this.setManualStateForTest(condition, trackWetness, rainIntensity);
    this.elapsedSec = 0;

    if (upcoming.length === 0) {
      return events;
    }

    const firstStart = Math.max(0.5, upcoming[0].afterSec);
    const built: WeatherSegment[] = [
      { endSec: firstStart, condition, forecastEmitted: false },
    ];
    for (let i = 0; i < upcoming.length; i++) {
      const item = upcoming[i];
      const segStart = Math.max(built[built.length - 1].endSec, item.afterSec);
      let segEnd = Infinity;
      if (i + 1 < upcoming.length) {
        segEnd = Math.max(segStart + 1, upcoming[i + 1].afterSec);
      } else if (item.durationSec !== undefined && Number.isFinite(item.durationSec)) {
        segEnd = segStart + Math.max(1, item.durationSec);
      }
      built.push({
        endSec: segEnd,
        condition: item.condition,
        forecastEmitted: false,
      });
    }
    this.segments = built;
    this.activeSegmentIdx = 0;
    return events;
  }

  /** 현재 기상 상태 및 단기·중기 예보 스냅샷 사본을 반환한다. */
  public getState(): WeatherState {
    const curSeg = this.segments[this.activeSegmentIdx];
    let nextCondition: WeatherCondition | null = null;
    let etaSec: number | null = null;
    if (curSeg && this.activeSegmentIdx < this.segments.length - 1 && Number.isFinite(curSeg.endSec)) {
      nextCondition = this.segments[this.activeSegmentIdx + 1].condition;
      etaSec = Math.max(0, curSeg.endSec - this.elapsedSec);
    }

    let trend: WeatherForecast['trend'] = 'stable';
    if (nextCondition !== null) {
      const diff = CONDITION_RANK[nextCondition] - CONDITION_RANK[this.condition];
      if (diff > 0) trend = 'worsening';
      else if (diff < 0) trend = 'drying';
    } else if (!isRainCondition(this.condition) && this.trackWetness > 0.02) {
      trend = 'drying';
    }

    // 이후 최대 3개 세그먼트 예보 목록 수집
    const upcoming: WeatherForecastSegment[] = [];
    for (
      let i = this.activeSegmentIdx + 1;
      i < this.segments.length && upcoming.length < 3;
      i++
    ) {
      const prevSeg = this.segments[i - 1];
      const seg = this.segments[i];
      if (!prevSeg || !Number.isFinite(prevSeg.endSec)) break;
      const segEta = Math.max(0, prevSeg.endSec - this.elapsedSec);
      const durationSec = Number.isFinite(seg.endSec)
        ? Math.max(0, seg.endSec - prevSeg.endSec)
        : null;
      upcoming.push({
        condition: seg.condition,
        etaSec: segEta,
        durationSec,
      });
    }

    // 향후 180초(약 2~3랩) 창 기준 중기 기상 전망(outlook) 산출
    const horizonSec = 180;
    const inHorizon = upcoming.filter((u) => u.etaSec <= horizonSec);
    let peakCondition: WeatherCondition = this.condition;
    for (const u of inHorizon) {
      if (CONDITION_RANK[u.condition] > CONDITION_RANK[peakCondition]) {
        peakCondition = u.condition;
      }
    }

    let outlook: WeatherOutlook;
    if (!isRainCondition(this.condition)) {
      const firstRainIdx = inHorizon.findIndex((u) => isRainCondition(u.condition));
      if (firstRainIdx >= 0) {
        const firstRain = inHorizon[firstRainIdx];
        let rainDurSum: number | null = 0;
        for (let k = firstRainIdx; k < upcoming.length; k++) {
          const seg = upcoming[k];
          if (!isRainCondition(seg.condition)) break;
          if (seg.durationSec === null) {
            rainDurSum = null;
            break;
          }
          rainDurSum = (rainDurSum ?? 0) + seg.durationSec;
        }
        outlook = {
          phase: 'rain_approaching',
          etaSec: firstRain.etaSec,
          peakCondition,
          rainDurationSec: rainDurSum,
          summary: firstRain.condition === 'HEAVY_RAIN' ? '폭우 접근 예보' : '비 접근 예보',
        };
      } else {
        outlook = {
          phase: 'steady_dry',
          etaSec: null,
          peakCondition,
          rainDurationSec: null,
          summary: this.trackWetness > 0.1 ? '노면 건조 진행' : '맑음 지속',
        };
      }
    } else {
      // 현재 강우 중: 잔여 연속 강우 지속 시간 계산
      let remRainSec: number | null =
        curSeg && Number.isFinite(curSeg.endSec)
          ? Math.max(0, curSeg.endSec - this.elapsedSec)
          : null;
      if (remRainSec !== null) {
        for (const u of upcoming) {
          if (!isRainCondition(u.condition)) break;
          if (u.durationSec === null) {
            remRainSec = null;
            break;
          }
          remRainSec += u.durationSec;
        }
      }

      const firstDryIdx = inHorizon.findIndex((u) => !isRainCondition(u.condition));
      const firstDry = firstDryIdx >= 0 ? inHorizon[firstDryIdx] : null;
      const heavyIdx = inHorizon.findIndex((u) => u.condition === 'HEAVY_RAIN');
      const heavyBeforeDry =
        heavyIdx >= 0 && (firstDryIdx < 0 || heavyIdx < firstDryIdx)
          ? inHorizon[heavyIdx]
          : null;

      if (this.condition === 'LIGHT_RAIN') {
        if (heavyBeforeDry) {
          outlook = {
            phase: 'intensifying_heavy',
            etaSec: heavyBeforeDry.etaSec,
            peakCondition,
            rainDurationSec: remRainSec,
            summary: '폭우 악화 예보',
          };
        } else if (firstDry && firstDry.etaSec <= 120) {
          outlook = {
            phase: 'drying_soon',
            etaSec: firstDry.etaSec,
            peakCondition,
            rainDurationSec: remRainSec,
            summary: '곧 비 그침 예보',
          };
        } else {
          outlook = {
            phase: 'steady_wet',
            etaSec: null,
            peakCondition,
            rainDurationSec: remRainSec,
            summary: '우천 지속',
          };
        }
      } else {
        // HEAVY_RAIN
        const firstUpcoming = upcoming[0];
        if (firstDry && firstDry.etaSec <= 110) {
          outlook = {
            phase: 'drying_soon',
            etaSec: firstDry.etaSec,
            peakCondition,
            rainDurationSec: remRainSec,
            summary: '폭우 종료·건조 예보',
          };
        } else if (
          firstUpcoming &&
          firstUpcoming.condition === 'LIGHT_RAIN' &&
          firstUpcoming.etaSec <= 130
        ) {
          outlook = {
            phase: 'easing_to_light',
            etaSec: firstUpcoming.etaSec,
            peakCondition,
            rainDurationSec: remRainSec,
            summary: '빗줄기 약화 예보',
          };
        } else {
          outlook = {
            phase: 'steady_wet',
            etaSec: null,
            peakCondition,
            rainDurationSec: remRainSec,
            summary: '폭우 지속',
          };
        }
      }
    }

    return {
      preset: this.preset,
      condition: this.condition,
      rainIntensity: this.rainIntensity,
      cloudCover: this.cloudCover,
      trackWetness: this.trackWetness,
      trackTempC: this.trackTempC,
      ambientTempC: this.ambientTempC,
      drsDisabledByWeather: this.drsDisabledByWeather,
      forecast: {
        nextCondition,
        etaSec,
        trend,
        upcoming,
        outlook,
      },
    };
  }
}
