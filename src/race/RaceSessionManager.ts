import { AI_DIFFICULTY_PACE, AiDriver, type AiDifficulty, type AiNeighborInfo } from '../ai/AiDriver';
import { DEFAULT_DRIVING_ASSIST, type DrivingAssistLevel } from '../input/DrivingAssistConfig';
import type { ControlInput } from '../input/InputManager';
import { CarPhysics } from '../physics/CarPhysics';
import { TrackSpline } from '../track/TrackSpline';
import type { TeamDef, TeamDriverDef } from '../track/types';

export type GameMode = 'TIME_TRIAL' | 'QUICK_RACE';

/** 모드별 옐로우 플래그 발동·해제 정책 설정 */
export interface YellowFlagPolicy {
  /** 트랙 이탈 저속 차량을 옐로우 위험으로 판정할지 여부(퀵 레이스 false, 향후 풀 레이스 true) */
  includeOffTrackHazard: boolean;
  startGraceSec: number;
  slowSpeedThresholdMps: number;
  slowPersistSec: number;
  spinHeadingDeg: number;
  offTrackSpeedThresholdMps: number;
  offTrackPersistSec: number;
  sectorClearHoldSec: number;
  hazardApproachDistM: number;
}

export const QUICK_RACE_YELLOW_POLICY: YellowFlagPolicy = {
  includeOffTrackHazard: false,
  startGraceSec: 6.0,
  slowSpeedThresholdMps: 4.5,
  slowPersistSec: 1.0,
  spinHeadingDeg: 75,
  offTrackSpeedThresholdMps: 18,
  offTrackPersistSec: 1.0,
  sectorClearHoldSec: 2.0,
  hazardApproachDistM: 180,
};

export const FULL_RACE_YELLOW_POLICY: YellowFlagPolicy = {
  ...QUICK_RACE_YELLOW_POLICY,
  includeOffTrackHazard: true,
};

export type SessionPhase =
  | 'IDLE'
  | 'QUALIFYING'
  | 'QUALI_RESULTS'
  | 'GRID_LIGHTS'
  | 'RACING'
  | 'RACE_RESULTS';

export interface RaceRacer {
  id: string;
  isPlayer: boolean;
  team: TeamDef;
  driver: TeamDriverDef;
  physics: CarPhysics;
  ai: AiDriver | null;
  qualiTimeSec: number | null;
  gridPosition: number; // 1..22
  position: number; // 1..22
  gapToLeaderSec: number;
  intervalSec: number;
  estimatedFinishSec: number | null;
  prevTrackT: number;
}

export interface RaceControlAlert {
  text: string;
  tone: 'info' | 'warn' | 'penalty' | 'drs';
  ttl: number;
}

export type RaceSfxEvent =
  | { type: 'light_beep'; isGo: boolean }
  | { type: 'drs_chime'; open: boolean }
  | { type: 'collision'; intensity: number };

export type SectorStatus = 'none' | 'yellow' | 'green' | 'purple';

export interface PracticeLapRecord {
  lap: number;
  lapTime: number;
  sectors: [number | null, number | null, number | null];
  valid: boolean;
}

export interface SessionSnapshot {
  mode: GameMode;
  phase: SessionPhase;
  difficulty: AiDifficulty;
  raceLaps: number;
  lightsCount: number;
  jumpStartTriggered: boolean;
  jumpStartPenaltySec: number;
  penaltySlowdownRemainingSec: number;
  raceElapsedSec: number;
  sectorYellowFlags: [boolean, boolean, boolean];
  alert: RaceControlAlert | null;
  racers: RaceRacer[];
  player: RaceRacer;
  practiceLaps: PracticeLapRecord[];
  playerSectorTimes: [number | null, number | null, number | null];
  playerSectorStatuses: [SectorStatus, SectorStatus, SectorStatus];
  playerLiveDeltaSec: number | null;
  playerPredictedLapSec: number | null;
  sfxEvents: RaceSfxEvent[];
}

const DELTA_BINS = 200;

export class RaceSessionManager {
  private track: TrackSpline;
  private readonly teams: TeamDef[];

  public mode: GameMode = 'TIME_TRIAL';
  public phase: SessionPhase = 'IDLE';
  public difficulty: AiDifficulty = 'normal';
  public raceLaps = 21;

  public racers: RaceRacer[] = [];
  public player!: RaceRacer;

  private lightsTimer = 0;
  private lightsHoldDuration = 1.0;
  public lightsCount = 0;
  public jumpStartTriggered = false;
  public raceElapsedSec = 0;
  public sectorYellowFlags: [boolean, boolean, boolean] = [false, false, false];
  private yellowPolicy: YellowFlagPolicy = { ...QUICK_RACE_YELLOW_POLICY };
  private slowHazardTimers = new Map<string, number>();
  private offTrackHazardTimers = new Map<string, number>();
  private racerIsHazard = new Map<string, boolean>();
  private activeHazardT: Array<{ id: string; t: number }> = [];
  private sectorYellowHoldTimers: [number, number, number] = [0, 0, 0];
  private alert: RaceControlAlert | null = null;
  private sfxEvents: RaceSfxEvent[] = [];
  private practiceLaps: PracticeLapRecord[] = [];
  private sessionBestSectors: [number | null, number | null, number | null] = [null, null, null];
  private playerCurrentSectorStatuses: [SectorStatus, SectorStatus, SectorStatus] = [
    'none',
    'none',
    'none',
  ];
  private playerLastLapSectorStatuses: [SectorStatus, SectorStatus, SectorStatus] = [
    'none',
    'none',
    'none',
  ];
  private prevPlayerDrsOpen = false;
  private collisionSoundCooldown = 0;
  private racerArmedDrsZone = new Map<string, number>();
  private drivingAssist: DrivingAssistLevel = DEFAULT_DRIVING_ASSIST;
  private playerInitialGridCum = 0;
  private jumpStartPenaltySec = 0;
  private jumpStartSevere = false;
  private racerSlowdownTimers = new Map<string, number>();
  private racerSlowdownCaps = new Map<string, number>();
  private racerCollisionCooldowns = new Map<string, number>();
  private aiPenaltyAlertCooldown = 0;
  private yellowOvertakeCooldown = 0;
  private prevAiAheadOfPlayer = new Map<string, boolean>();

  // 200구간 거리 인덱스 기반 실시간 델타·예상 랩타임 추적 테이블
  private currentLapTrace = new Float32Array(DELTA_BINS).fill(-1);
  private currentLapLastBin = -1;
  private currentLapLastTime = 0;
  private referenceLapTrace: Float32Array | null = null;
  private referenceLapTime: number | null = null;
  private smoothedLiveDeltaSec: number | null = null;
  private livePredictedLapSec: number | null = null;

  constructor(track: TrackSpline, teams: TeamDef[]) {
    this.track = track;
    this.teams = teams;
    this.raceLaps = track.definition.quickLaps;
    this.setupTimeTrial(teams[0], teams[0].drivers[0]);
  }

  /** 활성 서킷 스플라인을 교체하고 현재 팀/드라이버로 타임 트라이얼 세션을 재초기화한다. */
  public setTrack(track: TrackSpline): void {
    this.track = track;
    this.raceLaps = track.definition.quickLaps;
    const team = this.player?.team ?? this.teams[0];
    const driver = this.player?.driver ?? team.drivers[0];
    this.setupTimeTrial(team, driver);
  }

  /** 서킷 길이 및 트랙 정의 기반 기준 퀄리파잉 랩타임(초)을 반환한다. */
  private getReferenceLapSec(): number {
    return this.track.definition.referenceLapSec ?? (this.track.totalLength / 4904) * 81.1;
  }

  /** 현재 세션에 적용되는 옐로우 플래그 정책을 설정한다(향후 풀 레이스 전환 대비). */
  public setYellowFlagPolicy(policy: Partial<YellowFlagPolicy>): void {
    this.yellowPolicy = { ...this.yellowPolicy, ...policy };
  }

  /** 플레이어 차량에 적용할 키보드·패드 공용 주행 조작 보정 단계를 설정한다. */
  public setDrivingAssist(level: DrivingAssistLevel): void {
    this.drivingAssist = level;
  }

  /** 옐로우 플래그 상태 및 위험 차량 누적 타이머를 초기화한다. */
  private resetYellowFlagState(): void {
    this.sectorYellowFlags = [false, false, false];
    this.sectorYellowHoldTimers = [0, 0, 0];
    this.slowHazardTimers.clear();
    this.offTrackHazardTimers.clear();
    this.racerIsHazard.clear();
    this.activeHazardT = [];
  }

  /** 섹터 전체/개인 베스트 및 HUD 표시 색상 상태를 초기화한다. */
  private resetSectorTracking(): void {
    this.sessionBestSectors = [null, null, null];
    this.playerCurrentSectorStatuses = ['none', 'none', 'none'];
    this.playerLastLapSectorStatuses = ['none', 'none', 'none'];
  }

  /** 실시간 델타·예상 랩타임 추적 테이블을 초기화한다(clearReference=true 시 개인 베스트 기준표까지 초기화). */
  private resetDeltaTracking(clearReference: boolean): void {
    this.currentLapTrace.fill(-1);
    this.currentLapLastBin = -1;
    this.currentLapLastTime = 0;
    this.smoothedLiveDeltaSec = null;
    this.livePredictedLapSec = null;
    if (clearReference) {
      this.referenceLapTrace = null;
      this.referenceLapTime = null;
    }
  }

  /** 현재 랩 진행률(trackProgressT)에 따른 구간별 경과 시간을 순방향 선형 보간으로 기록한다. */
  private recordCurrentLapTrace(
    trackProgressT: number,
    lapTime: number,
    cumulativeDistance: number
  ): void {
    if (cumulativeDistance < 0 || lapTime < 0) return;
    const binIdx = Math.max(0, Math.min(DELTA_BINS - 1, Math.floor(trackProgressT * DELTA_BINS)));

    if (this.currentLapLastBin === -1) {
      if (binIdx <= 12) {
        const span = Math.max(1, binIdx);
        for (let k = 0; k <= binIdx; k++) {
          this.currentLapTrace[k] = binIdx === 0 ? lapTime : (lapTime * k) / span;
        }
        this.currentLapLastBin = binIdx;
        this.currentLapLastTime = lapTime;
      }
      return;
    }

    if (binIdx > this.currentLapLastBin && binIdx - this.currentLapLastBin <= 20) {
      const gap = binIdx - this.currentLapLastBin;
      for (let k = this.currentLapLastBin + 1; k <= binIdx; k++) {
        const ratio = (k - this.currentLapLastBin) / gap;
        this.currentLapTrace[k] =
          this.currentLapLastTime + (lapTime - this.currentLapLastTime) * ratio;
      }
      this.currentLapLastBin = binIdx;
      this.currentLapLastTime = lapTime;
    }
  }

  /** 랩 완주 시 유효한 신기록이면 현재 랩 거리 기록표를 개인 베스트 기준표로 승격하고 새 랩 기록을 시작한다. */
  private commitLapToReference(completedLapTime: number, isValid: boolean): void {
    if (
      isValid &&
      completedLapTime > 5 &&
      this.currentLapLastBin >= Math.floor(DELTA_BINS * 0.75) &&
      (this.referenceLapTime === null || completedLapTime < this.referenceLapTime)
    ) {
      const rem = DELTA_BINS - this.currentLapLastBin;
      for (let k = this.currentLapLastBin + 1; k < DELTA_BINS; k++) {
        const ratio = (k - this.currentLapLastBin) / Math.max(1, rem);
        this.currentLapTrace[k] =
          this.currentLapLastTime + (completedLapTime - this.currentLapLastTime) * ratio;
      }
      this.referenceLapTrace = new Float32Array(this.currentLapTrace);
      this.referenceLapTime = completedLapTime;
    }

    this.resetDeltaTracking(false);
    this.currentLapTrace[0] = 0;
    this.currentLapLastBin = 0;
    this.currentLapLastTime = 0;
  }

  /** 개인 베스트 기준표와의 선형 보간 비교로 실시간 델타 타임과 예상 랩타임을 계산한다. */
  private updateLiveDelta(
    dt: number,
    trackProgressT: number,
    lapTime: number,
    cumulativeDistance: number
  ): void {
    if (
      this.referenceLapTrace === null ||
      this.referenceLapTime === null ||
      cumulativeDistance < 0 ||
      this.phase === 'GRID_LIGHTS'
    ) {
      this.smoothedLiveDeltaSec = null;
      this.livePredictedLapSec = null;
      return;
    }

    const f = Math.max(0, Math.min(DELTA_BINS - 1e-4, trackProgressT * DELTA_BINS));
    const b0 = Math.floor(f);
    const frac = f - b0;
    const t0 = this.referenceLapTrace[b0];
    const t1 = b0 + 1 < DELTA_BINS ? this.referenceLapTrace[b0 + 1] : this.referenceLapTime;
    if (t0 < 0 || t1 < 0) return;

    const refTimeAtT = t0 + (t1 - t0) * frac;
    const rawDelta = lapTime - refTimeAtT;
    if (this.smoothedLiveDeltaSec === null || trackProgressT < 0.012) {
      this.smoothedLiveDeltaSec = rawDelta;
    } else {
      const alpha = Math.min(1, dt * 12);
      this.smoothedLiveDeltaSec += (rawDelta - this.smoothedLiveDeltaSec) * alpha;
    }
    this.livePredictedLapSec = Math.max(1, this.referenceLapTime + this.smoothedLiveDeltaSec);
  }

  /** 섹터 완료 시 전체(퍼플)·개인(그린)·일반(옐로우) 색상을 판정해 기록한다. */
  private recordSector(
    racer: RaceRacer,
    sectorIdx: 0 | 1 | 2,
    secTime: number,
    lapValid = true
  ): void {
    if (secTime <= 0.5 || !Number.isFinite(secTime)) return;

    const invalid = !lapValid || racer.physics.state.currentLapInvalid;
    const prevOverall = this.sessionBestSectors[sectorIdx];
    const prevPersonal = racer.physics.state.bestSectorTimes[sectorIdx];

    let status: SectorStatus;
    if (invalid) {
      status = 'yellow';
    } else if (prevOverall === null || secTime < prevOverall - 1e-4) {
      status = 'purple';
      this.sessionBestSectors[sectorIdx] = secTime;
    } else if (prevPersonal === null || secTime < prevPersonal - 1e-4) {
      status = 'green';
    } else {
      status = 'yellow';
    }

    if (!invalid && (prevPersonal === null || secTime < prevPersonal)) {
      racer.physics.state.bestSectorTimes[sectorIdx] = secTime;
    }

    if (racer.isPlayer) {
      this.playerCurrentSectorStatuses[sectorIdx] = status;
      if (sectorIdx === 2) {
        this.playerLastLapSectorStatuses = [
          ...this.playerCurrentSectorStatuses,
        ] as [SectorStatus, SectorStatus, SectorStatus];
        this.playerCurrentSectorStatuses = ['none', 'none', 'none'];
      }
    }
  }

  /** 페널티·출력 제한·추월 감시 상태를 초기화한다. */
  private resetPenaltyState(): void {
    this.jumpStartTriggered = false;
    this.jumpStartPenaltySec = 0;
    this.jumpStartSevere = false;
    this.racerSlowdownTimers.clear();
    this.racerSlowdownCaps.clear();
    this.racerCollisionCooldowns.clear();
    this.aiPenaltyAlertCooldown = 0;
    this.yellowOvertakeCooldown = 0;
    this.prevAiAheadOfPlayer.clear();
  }

  /** 지정한 차량(플레이어·AI 공통)에 일정 시간 최고 속도·출력 제한(슬로우다운) 페널티를 적용한다. */
  private applyRacerSlowdown(racerId: string, durationSec: number, speedCapMps: number): void {
    const prevRem = this.racerSlowdownTimers.get(racerId) ?? 0;
    const prevCap = this.racerSlowdownCaps.get(racerId);
    if (prevRem > 0 && prevCap !== undefined) {
      this.racerSlowdownCaps.set(racerId, Math.min(prevCap, speedCapMps));
      this.racerSlowdownTimers.set(racerId, Math.max(prevRem, durationSec));
    } else {
      this.racerSlowdownCaps.set(racerId, speedCapMps);
      this.racerSlowdownTimers.set(racerId, durationSec);
    }
  }

  /** HUD RESET 버튼 클릭 시 플레이어 차량을 트랙에 복귀시키고 세션 규칙에 따라 무효·페널티를 적용한다. */
  public resetPlayerToTrack(): void {
    this.player.physics.resetToNearestTrackPoint();
    if (this.mode === 'TIME_TRIAL' && !this.player.physics.state.currentLapInvalid) {
      this.player.physics.state.currentLapInvalid = true;
      this.pushAlert('LAP INVALIDATED · 트랙 복귀 사용으로 현재 랩 무효', 'penalty', 3.4);
    } else if (
      this.mode === 'QUICK_RACE' &&
      (this.phase === 'QUALIFYING' || this.phase === 'RACING')
    ) {
      this.player.physics.state.penaltySeconds += 5;
      this.pushAlert(
        `TRACK RESET PENALTY · 트랙 복귀 사용 +5.0s (총 +${this.player.physics.state.penaltySeconds}s)`,
        'penalty',
        3.2
      );
    }
  }

  public setupTimeTrial(playerTeam: TeamDef, playerDriver: TeamDriverDef): void {
    this.mode = 'TIME_TRIAL';
    this.phase = 'RACING';
    this.lightsCount = 0;
    this.playerInitialGridCum = 0;
    this.raceElapsedSec = 0;
    this.yellowPolicy = { ...QUICK_RACE_YELLOW_POLICY };
    this.resetYellowFlagState();
    this.resetPenaltyState();
    this.alert = null;
    this.sfxEvents = [];
    this.practiceLaps = [];
    this.resetSectorTracking();
    this.resetDeltaTracking(true);
    this.prevPlayerDrsOpen = false;
    this.racerArmedDrsZone.clear();

    const physics = new CarPhysics(this.track);
    physics.setCarStats(playerTeam.carStats);
    physics.resetToGrid();

    this.player = {
      id: 'player',
      isPlayer: true,
      team: playerTeam,
      driver: playerDriver,
      physics,
      ai: null,
      qualiTimeSec: null,
      gridPosition: 1,
      position: 1,
      gapToLeaderSec: 0,
      intervalSec: 0,
      estimatedFinishSec: null,
      prevTrackT: physics.state.trackProgressT,
    };
    this.racers = [this.player];
  }

  public setupQuickRace(
    playerTeam: TeamDef,
    playerDriver: TeamDriverDef,
    difficulty: AiDifficulty,
    raceLaps: number
  ): void {
    this.mode = 'QUICK_RACE';
    this.difficulty = difficulty;
    this.raceLaps = raceLaps;
    this.lightsCount = 0;
    this.playerInitialGridCum = 0;
    this.raceElapsedSec = 0;
    this.yellowPolicy = { ...QUICK_RACE_YELLOW_POLICY };
    this.resetYellowFlagState();
    this.resetPenaltyState();
    this.sfxEvents = [];
    this.practiceLaps = [];
    this.resetSectorTracking();
    this.resetDeltaTracking(true);
    this.prevPlayerDrsOpen = false;
    this.racerArmedDrsZone.clear();

    // Build 22-car grid: Player + 21 remaining drivers across all 11 teams
    const playerPhysics = new CarPhysics(this.track);
    playerPhysics.setCarStats(playerTeam.carStats);

    this.player = {
      id: 'player',
      isPlayer: true,
      team: playerTeam,
      driver: playerDriver,
      physics: playerPhysics,
      ai: null,
      qualiTimeSec: null,
      gridPosition: 1,
      position: 1,
      gapToLeaderSec: 0,
      intervalSec: 0,
      estimatedFinishSec: null,
      prevTrackT: 0,
    };

    const list: RaceRacer[] = [this.player];
    let aiIdx = 0;
    for (const team of this.teams) {
      for (const drv of team.drivers) {
        if (team.id === playerTeam.id && drv.code === playerDriver.code) {
          continue;
        }
        const phys = new CarPhysics(this.track);
        phys.setCarStats(team.carStats);
        const lanePref = ((aiIdx % 5) - 2) * 0.7;
        const ai = new AiDriver(this.track, team, drv, lanePref);
        list.push({
          id: `ai_${team.id}_${drv.code}`,
          isPlayer: false,
          team,
          driver: drv,
          physics: phys,
          ai,
          qualiTimeSec: null,
          gridPosition: list.length + 1,
          position: list.length + 1,
          gapToLeaderSec: 0,
          intervalSec: 0,
          estimatedFinishSec: null,
          prevTrackT: 0,
        });
        aiIdx++;
      }
    }

    this.racers = list;
    this.startOneShotQualifying();
  }

  private startOneShotQualifying(): void {
    this.phase = 'QUALIFYING';
    this.lightsCount = 0;
    this.resetYellowFlagState();
    // 원샷 퀄리파잉은 마지막 구간 직선 진입 전 정지 상태(0 km/h)에서 출발
    const startS = this.track.totalLength * 0.94;
    const initCum = -(this.track.totalLength * 0.06);
    this.player.physics.placeAtTrackS(startS, 0, 0, initCum);
    this.player.prevTrackT = this.player.physics.state.trackProgressT;
    this.player.qualiTimeSec = null;
    this.pushAlert('원샷 퀄리파잉 시작! 정지 상태에서 출발해 1랩 최고 기록을 세우세요', 'info', 4.5);
  }

  public skipQualifying(): void {
    if (this.phase !== 'QUALIFYING') return;
    const refLap = this.getReferenceLapSec();
    const basePace = (refLap + 0.1) / AI_DIFFICULTY_PACE[this.difficulty];
    // 스킵 시 트랙 기준 랩타임 대비 중위권 퀄리파잉 기록을 부여한다
    this.player.qualiTimeSec = basePace + 1.15 * (refLap / 81.1);
    this.finalizeQualifyingGrid();
  }

  private finalizeQualifyingGrid(): void {
    const basePace = AI_DIFFICULTY_PACE[this.difficulty];
    const refLap = this.getReferenceLapSec();
    const timeScale = refLap / 81.1;

    for (const r of this.racers) {
      if (r.isPlayer) {
        if (r.qualiTimeSec === null) {
          r.qualiTimeSec = (refLap + 0.9) / basePace;
        }
        continue;
      }
      // 서킷 기준 랩타임에 맞춰 팀 성능·드라이버 기량·난수 편차를 비례 적용
      const st = r.team.carStats;
      const weightedScore =
        st.cornering * 0.34 + st.acceleration * 0.3 + st.topSpeed * 0.22 + st.braking * 0.14;
      const teamDelta = (90 - weightedScore) * 0.18;
      const driverDelta = -r.driver.skillDelta * 0.28;
      const variance = (Math.random() - 0.5) * 0.45;
      r.qualiTimeSec = (refLap + (teamDelta + driverDelta + variance) * timeScale) / basePace;
    }

    const sorted = [...this.racers].sort(
      (a, b) => (a.qualiTimeSec ?? 999) - (b.qualiTimeSec ?? 999)
    );
    sorted.forEach((r, idx) => {
      r.gridPosition = idx + 1;
      r.position = idx + 1;
    });

    this.racers = sorted;
    this.phase = 'QUALI_RESULTS';
    this.alert = null;
  }

  public startMainRace(): void {
    if (this.mode !== 'QUICK_RACE') return;
    const total = this.track.totalLength;

    // Place all 22 cars in staggered 2x2 F1 grid slots behind Start/Finish
    const sortedByGrid = [...this.racers].sort((a, b) => a.gridPosition - b.gridPosition);
    sortedByGrid.forEach((r, idx) => {
      const slotDistBehind = 14 + idx * 8.5;
      const lateral = idx % 2 === 0 ? -2.7 : 2.7;
      r.physics.placeAtTrackS(total - slotDistBehind, lateral, 0, -slotDistBehind);
      if (r.isPlayer) {
        this.playerInitialGridCum = -slotDistBehind;
      }
      r.prevTrackT = r.physics.state.trackProgressT;
      r.position = idx + 1;
      r.gapToLeaderSec = 0;
      r.intervalSec = 0;
      r.estimatedFinishSec = null;
    });

    this.racers = sortedByGrid;
    this.phase = 'GRID_LIGHTS';
    this.lightsTimer = 0;
    this.lightsCount = 0;
    this.lightsHoldDuration = 0.65 + Math.random() * 1.05;
    this.raceElapsedSec = 0;
    this.resetYellowFlagState();
    this.resetPenaltyState();
    for (const r of this.racers) {
      if (!r.isPlayer) {
        this.prevAiAheadOfPlayer.set(r.id, r.gridPosition < this.player.gridPosition);
      }
    }
    this.resetSectorTracking();
    this.resetDeltaTracking(true);
    this.prevPlayerDrsOpen = false;
    this.racerArmedDrsZone.clear();
    this.pushAlert('그리드 정렬 완료 · 신호등을 주시하세요!', 'info', 3.0);
  }

  private pushAlert(
    text: string,
    tone: RaceControlAlert['tone'],
    ttl = 3.0
  ): void {
    this.alert = { text, tone, ttl };
  }

  public step(dt: number, playerInput: ControlInput): void {
    this.collisionSoundCooldown = Math.max(0, this.collisionSoundCooldown - dt);
    this.aiPenaltyAlertCooldown = Math.max(0, this.aiPenaltyAlertCooldown - dt);
    this.yellowOvertakeCooldown = Math.max(0, this.yellowOvertakeCooldown - dt);
    for (const [rid, cd] of this.racerCollisionCooldowns) {
      if (cd <= dt) {
        this.racerCollisionCooldowns.delete(rid);
      } else {
        this.racerCollisionCooldowns.set(rid, cd - dt);
      }
    }
    if (this.phase === 'QUALIFYING' || this.phase === 'RACING') {
      for (const [rid, rem] of this.racerSlowdownTimers) {
        if (rem <= dt) {
          this.racerSlowdownTimers.delete(rid);
          this.racerSlowdownCaps.delete(rid);
        } else {
          this.racerSlowdownTimers.set(rid, rem - dt);
        }
      }
    }
    if (this.alert) {
      this.alert.ttl -= dt;
      if (this.alert.ttl <= 0) this.alert = null;
    }

    if (this.mode === 'TIME_TRIAL') {
      const ev = this.player.physics.step(dt, playerInput, {
        invalidateOnOffTrack: true,
        drivingAssist: this.drivingAssist,
      });
      if (ev?.type === 'lap_invalidated') {
        const msg =
          ev.invalidateReason === 'reset'
            ? 'LAP INVALIDATED · 트랙 복귀 사용으로 현재 랩 무효'
            : 'LAP INVALIDATED · 트랙 이탈로 현재 랩 기록 무효';
        this.pushAlert(msg, 'penalty', 3.4);
      } else if (
        ev?.type === 'sector_complete' &&
        ev.sectorIndex !== undefined &&
        ev.sectorTime !== undefined
      ) {
        this.recordSector(
          this.player,
          ev.sectorIndex,
          ev.sectorTime,
          !this.player.physics.state.currentLapInvalid
        );
      } else if (ev?.type === 'lap_complete' && ev.lapTime !== undefined) {
        const isValid = ev.lapValid !== false;
        const s3 = ev.sectorTimes?.[2];
        if (s3 !== null && s3 !== undefined) {
          this.recordSector(this.player, 2, s3, isValid);
        }
        this.practiceLaps.push({
          lap: ev.completedLap ?? this.practiceLaps.length + 1,
          lapTime: ev.lapTime,
          sectors: ev.sectorTimes
            ? ([...ev.sectorTimes] as [number | null, number | null, number | null])
            : [null, null, null],
          valid: isValid,
        });
        this.commitLapToReference(ev.lapTime, isValid);
        this.pushAlert(
          isValid
            ? `LAP COMPLETE: ${ev.lapTime.toFixed(3)}s`
            : `INVALID LAP: ${ev.lapTime.toFixed(3)}s (기록 제외)`,
          isValid ? 'info' : 'warn',
          2.8
        );
      }
      const pSt = this.player.physics.state;
      this.recordCurrentLapTrace(pSt.trackProgressT, pSt.currentLapTime, pSt.cumulativeDistance);
      this.updateLiveDelta(dt, pSt.trackProgressT, pSt.currentLapTime, pSt.cumulativeDistance);
      return;
    }

    if (this.phase === 'QUALIFYING') {
      const playerSlowRem = this.racerSlowdownTimers.get(this.player.id) ?? 0;
      const ev = this.player.physics.step(dt, playerInput, {
        trackLimitsEnabled: true,
        strictQualiTrackLimits: true,
        speedCapMps:
          playerSlowRem > 0 ? this.racerSlowdownCaps.get(this.player.id) : undefined,
        enableTireWear: false,
        enableDamage: false,
        drivingAssist: this.drivingAssist,
      });
      if (ev?.type === 'corner_cut_penalty') {
        this.applyRacerSlowdown(this.player.id, 2.5, 36.1);
        this.pushAlert(
          `CORNER CUTTING! +${ev.addedPenaltySec ?? 5}.0s · 2.5초 출력 제한 (총 +${ev.penaltySeconds}s)`,
          'penalty',
          3.2
        );
      } else if (ev?.type === 'track_limit_penalty') {
        this.pushAlert(
          `QUALI TRACK LIMITS! +${ev.addedPenaltySec ?? 3}.0s (총 +${ev.penaltySeconds}s)`,
          'penalty',
          3.0
        );
      } else if (
        ev?.type === 'sector_complete' &&
        ev.sectorIndex !== undefined &&
        ev.sectorTime !== undefined
      ) {
        this.recordSector(this.player, ev.sectorIndex, ev.sectorTime);
      } else if (ev?.type === 'lap_complete' && ev.lapTime !== undefined) {
        const s3 = ev.sectorTimes?.[2];
        if (s3 !== null && s3 !== undefined) {
          this.recordSector(this.player, 2, s3);
        }
        this.player.qualiTimeSec = ev.lapTime + this.player.physics.state.penaltySeconds;
        this.finalizeQualifyingGrid();
      }
      return;
    }

    if (this.phase === 'QUALI_RESULTS' || this.phase === 'RACE_RESULTS' || this.phase === 'IDLE') {
      return;
    }

    if (this.phase === 'GRID_LIGHTS') {
      this.lightsTimer += dt;
      const lightsTotalDuration = 5 * 0.95 + this.lightsHoldDuration;
      const remainingToGo = Math.max(0, lightsTotalDuration - this.lightsTimer);
      const nextLights = Math.min(5, Math.floor(this.lightsTimer / 0.95));
      if (nextLights > this.lightsCount) {
        this.lightsCount = nextLights;
        this.sfxEvents.push({ type: 'light_beep', isGo: false });
      }

      // 플레이어는 신호 전 부정 출발 가능(미입력 시 그리드 경사 밀림 방지, 부정 출발 시 소등 전 65km/h 상한)
      this.player.physics.step(dt, playerInput, {
        holdOnGrid: false,
        gridStandingAssist: true,
        trackLimitsEnabled: false,
        speedCapMps: this.jumpStartTriggered ? 18.0 : undefined,
        drivingAssist: this.drivingAssist,
      });
      const pGridSt = this.player.physics.state;
      if (
        !this.jumpStartTriggered &&
        (pGridSt.forwardSpeed > 0.8 || pGridSt.cumulativeDistance > this.playerInitialGridCum + 0.6)
      ) {
        this.jumpStartTriggered = true;
        const severe = remainingToGo >= 1.5 || pGridSt.cumulativeDistance >= 0;
        this.jumpStartSevere = severe;
        this.jumpStartPenaltySec = severe ? 15 : 10;
        pGridSt.penaltySeconds += this.jumpStartPenaltySec;
        this.pushAlert(
          severe
            ? 'SEVERE JUMP START! +15.0s · 출발 후 5.0초 출력 제한'
            : 'JUMP START! +10.0s · 출발 후 3.5초 출력 제한',
          'penalty',
          4.5
        );
      } else if (
        this.jumpStartTriggered &&
        !this.jumpStartSevere &&
        pGridSt.cumulativeDistance >= 0
      ) {
        // 경미한 점프 스타트 후에도 소등 전 스타트 라인을 먼저 넘으면 중대 위반(+15s)으로 승격
        this.jumpStartSevere = true;
        this.jumpStartPenaltySec = 15;
        pGridSt.penaltySeconds += 5;
        this.pushAlert('SEVERE JUMP START! +15.0s · 출발 후 5.0초 출력 제한', 'penalty', 4.5);
      }

      for (const r of this.racers) {
        if (r.isPlayer) continue;
        r.physics.step(
          dt,
          {
            steer: 0,
            throttle: 0.75,
            brake: 0,
            shiftUpPressed: false,
            shiftDownPressed: false,
            cameraTogglePressed: false,
            lineTogglePressed: false,
            gearModeTogglePressed: false,
            resetPressed: false,
            pausePressed: false,
            activeDevice: 'keyboard',
            anyInputTriggered: false,
          },
          { holdOnGrid: true }
        );
      }

      if (this.lightsTimer >= lightsTotalDuration) {
        this.lightsCount = 0;
        this.phase = 'RACING';
        this.sfxEvents.push({ type: 'light_beep', isGo: true });
        if (this.jumpStartTriggered) {
          this.applyRacerSlowdown(
            this.player.id,
            this.jumpStartSevere ? 5.0 : 3.5,
            this.jumpStartSevere ? 27.8 : 32.0
          );
          this.pushAlert(
            `LIGHTS OUT · 점프 스타트 출력 제한 작동 (${this.jumpStartSevere ? '5.0' : '3.5'}s)`,
            'penalty',
            3.5
          );
        } else {
          this.pushAlert('LIGHTS OUT AND AWAY WE GO!', 'info', 2.5);
        }
      }
      return;
    }

    // RACING phase (22 cars active)
    this.raceElapsedSec += dt;

    // 1. 스타트 유예 이후 섹터별 옐로우 플래그 및 위험 차량 갱신
    this.updateSectorYellowFlags(dt);

    // 2. 주변 차량 스냅샷 생성 + 슬립스트림/DRS 갱신
    const neighbors: AiNeighborInfo[] = this.racers.map((r) => ({
      x: r.physics.state.x,
      z: r.physics.state.z,
      splineIndex: r.physics.state.splineIndex,
      lateralOffset: r.physics.state.lateralOffset,
      lateralSpeed: r.physics.state.lateralSpeed,
      speedMps: r.physics.state.speedMps,
      cumulativeDistance: r.physics.state.cumulativeDistance,
      trackProgressT: r.physics.state.trackProgressT,
      isHazard: this.racerIsHazard.get(r.id) ?? false,
    }));

    this.updateSlipstreamAndDrs();

    // 3. 22대 차량 물리 및 AI 입력 스텝 실행
    for (let i = 0; i < this.racers.length; i++) {
      const r = this.racers[i];
      const st = r.physics.state;
      const sectorIdx = this.getSectorIndex(st.trackProgressT);
      const yellowInSector = this.sectorYellowFlags[sectorIdx];

      let input: ControlInput;
      if (r.isPlayer) {
        input = playerInput;
      } else {
        // 옐로우 플래그 시 먼 구간 마비를 막기 위해 전방 위험 차량 접근 거리 이내일 때만 감속 적용
        let hazardAheadSlowdown = false;
        for (let hIdx = 0; hIdx < this.activeHazardT.length; hIdx++) {
          const h = this.activeHazardT[hIdx];
          if (h.id === r.id) continue;
          const dsAhead = ((h.t - st.trackProgressT + 1) % 1) * this.track.totalLength;
          if (dsAhead > 5 && dsAhead <= this.yellowPolicy.hazardApproachDistM) {
            hazardAheadSlowdown = true;
            break;
          }
        }
        input = r.ai!.computeInput(
          dt,
          st,
          neighbors,
          this.difficulty,
          yellowInSector,
          hazardAheadSlowdown
        );
      }

      // Cancel DRS immediately on braking
      const drsNow = st.drsActive && input.brake < 0.08;
      const slowRem = this.racerSlowdownTimers.get(r.id) ?? 0;

      const ev = r.physics.step(dt, input, {
        slipstream: st.slipstream,
        drsActive: drsNow,
        drsArmed: st.drsArmed,
        enableTireWear: true,
        enableDamage: true,
        trackLimitsEnabled: true,
        speedCapMps: slowRem > 0 ? this.racerSlowdownCaps.get(r.id) : undefined,
        raceElapsedSec: this.raceElapsedSec,
        drivingAssist: r.isPlayer ? this.drivingAssist : 'off',
      });

      if (
        ev?.type === 'sector_complete' &&
        ev.sectorIndex !== undefined &&
        ev.sectorTime !== undefined
      ) {
        this.recordSector(r, ev.sectorIndex, ev.sectorTime);
      } else if (ev?.type === 'lap_complete') {
        const s3 = ev.sectorTimes?.[2];
        if (s3 !== null && s3 !== undefined) {
          this.recordSector(r, 2, s3);
        }
        if (r.isPlayer && ev.lapTime !== undefined) {
          this.commitLapToReference(ev.lapTime, true);
        }
      }

      if (r.isPlayer) {
        const pSt = r.physics.state;
        this.recordCurrentLapTrace(pSt.trackProgressT, pSt.currentLapTime, pSt.cumulativeDistance);
        this.updateLiveDelta(dt, pSt.trackProgressT, pSt.currentLapTime, pSt.cumulativeDistance);
        if (drsNow !== this.prevPlayerDrsOpen) {
          this.sfxEvents.push({ type: 'drs_chime', open: drsNow });
          this.prevPlayerDrsOpen = drsNow;
        }
        if (ev?.type === 'track_limit_warning') {
          this.pushAlert(
            ev.warnings === 3
              ? 'FINAL WARNING (3/3) · 흑백기! 다음 이탈 시 +5.0s'
              : `TRACK LIMITS WARNING (${ev.warnings}/3)`,
            'warn',
            2.4
          );
        } else if (ev?.type === 'track_limit_penalty') {
          this.pushAlert(
            `TRACK LIMITS PENALTY! +${ev.addedPenaltySec ?? 5}.0s (총 +${ev.penaltySeconds}s)`,
            'penalty',
            3.2
          );
        } else if (ev?.type === 'corner_cut_penalty') {
          this.applyRacerSlowdown(r.id, 2.5, 36.1);
          this.pushAlert(
            `CORNER CUTTING! +${ev.addedPenaltySec ?? 5}.0s · 2.5초 출력 제한 (총 +${ev.penaltySeconds}s)`,
            'penalty',
            3.4
          );
        }
      } else {
        // AI 차량도 동일하게 트랙 리밋 및 코너 컷팅 페널티·출력 제한을 받는다.
        if (ev?.type === 'corner_cut_penalty') {
          this.applyRacerSlowdown(r.id, 2.5, 36.1);
          if (
            this.aiPenaltyAlertCooldown <= 0 &&
            (!this.alert || this.alert.tone !== 'penalty')
          ) {
            this.pushAlert(
              `FIA · ${r.driver.code} 코너 컷팅 +${ev.addedPenaltySec ?? 5}.0s · 출력 제한`,
              'warn',
              2.4
            );
            this.aiPenaltyAlertCooldown = 3.5;
          }
        } else if (ev?.type === 'track_limit_penalty') {
          if (
            this.aiPenaltyAlertCooldown <= 0 &&
            (!this.alert || this.alert.tone !== 'penalty')
          ) {
            this.pushAlert(
              `FIA · ${r.driver.code} 트랙 리밋 +${ev.addedPenaltySec ?? 5}.0s (총 +${ev.penaltySeconds}s)`,
              'warn',
              2.2
            );
            this.aiPenaltyAlertCooldown = 3.5;
          }
        }
      }

      if (!r.physics.state.finished && r.physics.state.lap > this.raceLaps) {
        r.physics.state.finished = true;
        r.physics.state.finishTime = this.raceElapsedSec;
      }
    }

    // 4. Car-to-car collisions (Quick Race: 시간 페널티 대신 무리한 추돌 시 일정 시간 출력 제한)
    this.resolveCarCollisions();

    // 4.5. 옐로우 플래그 구간 내 정상 AI 차량 추월 금지 체크
    this.checkYellowFlagOvertakes();

    // 5. Update live 22-car standings
    this.updateStandings();

    // 6. Check if player finished the race
    if (this.player.physics.state.finished) {
      this.finalizeRaceStandings();
      this.phase = 'RACE_RESULTS';
    }
  }

  private getSectorIndex(t: number): 0 | 1 | 2 {
    const [, s2, s3] = this.track.definition.sectors;
    if (t < s2) return 0;
    if (t < s3) return 1;
    return 2;
  }

  private updateSectorYellowFlags(dt: number): void {
    if (this.raceElapsedSec < this.yellowPolicy.startGraceSec) {
      this.resetYellowFlagState();
      return;
    }

    const activeInSector: [boolean, boolean, boolean] = [false, false, false];
    this.activeHazardT = [];
    const cosSpinLimit = Math.cos((this.yellowPolicy.spinHeadingDeg * Math.PI) / 180);

    for (const r of this.racers) {
      const s = r.physics.state;
      if (s.finished) {
        this.racerIsHazard.set(r.id, false);
        continue;
      }

      // 1) 역주행 또는 스핀 상태 판정 (트랙 진행 방향 대비 각도 차 > spinHeadingDeg)
      const sample = this.track.samples[s.splineIndex];
      const alignDot = Math.sin(s.yaw) * sample.tangent.x + Math.cos(s.yaw) * sample.tangent.z;
      const isSpunOrReverse = s.forwardSpeed < -1.0 || alignDot < cosSpinLimit;

      // 2) 극저속·정지 상태 지속 타이머 판정 (단순 코너 서행과 실제 사고/정지 구분)
      let slowT = this.slowHazardTimers.get(r.id) ?? 0;
      if (s.speedMps < this.yellowPolicy.slowSpeedThresholdMps) {
        slowT += dt;
      } else {
        slowT = Math.max(0, slowT - dt * 2.5);
      }
      this.slowHazardTimers.set(r.id, slowT);
      const isStoppedHazard = slowT >= this.yellowPolicy.slowPersistSec;

      // 3) 오프트랙 위험 판정 (퀵 레이스에서는 미적용, 향후 풀 레이스 정책에서만 활성)
      let offT = this.offTrackHazardTimers.get(r.id) ?? 0;
      const onRunoff = !s.inTrackLimits && (s.surface === 'grass' || s.surface === 'gravel');
      if (onRunoff) {
        offT += dt;
      } else {
        offT = 0;
      }
      this.offTrackHazardTimers.set(r.id, offT);
      const isOffTrackHazard =
        this.yellowPolicy.includeOffTrackHazard &&
        onRunoff &&
        (s.speedMps < this.yellowPolicy.offTrackSpeedThresholdMps ||
          offT >= this.yellowPolicy.offTrackPersistSec);

      const isHazard = isSpunOrReverse || isStoppedHazard || isOffTrackHazard;
      this.racerIsHazard.set(r.id, isHazard);

      if (isHazard) {
        const sec = this.getSectorIndex(s.trackProgressT);
        activeInSector[sec] = true;
        this.activeHazardT.push({ id: r.id, t: s.trackProgressT });
      }
    }

    // 위험 해소 후에도 sectorClearHoldSec 동안 유지해 HUD 깜빡임을 방지
    for (let sec = 0; sec < 3; sec++) {
      if (activeInSector[sec]) {
        this.sectorYellowHoldTimers[sec] = this.yellowPolicy.sectorClearHoldSec;
      } else {
        this.sectorYellowHoldTimers[sec] = Math.max(0, this.sectorYellowHoldTimers[sec] - dt);
      }
      this.sectorYellowFlags[sec] = this.sectorYellowHoldTimers[sec] > 0;
    }
  }

  /** 이전 프레임과 현재 프레임 사이에 목표 진행도(targetT)를 정방향 통과했는지 판정한다(래핑 포함). */
  private crossedTargetT(prevT: number, newT: number, targetT: number): boolean {
    if (prevT <= newT) {
      return prevT < targetT && newT >= targetT;
    }
    return targetT > prevT || targetT <= newT;
  }

  /** 현재 진행도(t)가 DRS 활성화 구간(startAt ~ endAt) 내부인지 판정한다(S/F 래핑 포함). */
  private isInDrsRange(t: number, startAt: number, endAt: number): boolean {
    if (startAt <= endAt) {
      return t >= startAt && t <= endAt;
    }
    return t >= startAt || t <= endAt;
  }

  private updateSlipstreamAndDrs(): void {
    const total = this.track.totalLength;
    const drsZones = this.track.definition.drsZones;

    for (let i = 0; i < this.racers.length; i++) {
      const r = this.racers[i];
      const st = r.physics.state;
      const myS = (st.splineIndex / this.track.samples.length) * total;

      let bestTow = 0;
      let nearestCarAheadDist = Infinity;

      for (let j = 0; j < this.racers.length; j++) {
        if (i === j) continue;
        const other = this.racers[j].physics.state;
        const otherS = (other.splineIndex / this.track.samples.length) * total;
        const dsWrap = (otherS - myS + total) % total;

        if (dsWrap > 3.5 && dsWrap < 36 && Math.abs(other.lateralOffset - st.lateralOffset) < 2.8) {
          const tow = Math.max(0, Math.min(1, 1 - (dsWrap - 3.5) / 32.5));
          if (tow > bestTow) bestTow = tow;
        }
        if (dsWrap > 1.0 && dsWrap < nearestCarAheadDist) {
          nearestCarAheadDist = dsWrap;
        }
      }

      st.slipstream = bestTow;

      // 2랩부터 서킷의 모든 DRS 존(1개 이상)에 대해 독립적으로 감지·개방·해제 처리
      if (st.lap >= 2 && drsZones.length > 0) {
        const prevT = r.prevTrackT;
        const newT = st.trackProgressT;
        let armedZoneIdx = this.racerArmedDrsZone.get(r.id) ?? -1;

        for (let zIdx = 0; zIdx < drsZones.length; zIdx++) {
          const zone = drsZones[zIdx];
          if (this.crossedTargetT(prevT, newT, zone.detectAt)) {
            // 시속 ~280km/h 기준 1.0초 격차(약 78m) 이내일 때 해당 DRS 존 무장
            armedZoneIdx = nearestCarAheadDist < 78 ? zIdx : -1;
          }
        }

        if (armedZoneIdx >= 0 && armedZoneIdx < drsZones.length) {
          const zone = drsZones[armedZoneIdx];
          const yellowInDrsSector = this.sectorYellowFlags[this.getSectorIndex(newT)];
          const inDrsZone = this.isInDrsRange(newT, zone.startAt, zone.endAt);

          if (inDrsZone) {
            st.drsArmed = true;
            // 옐로우 플래그가 켜진 섹터에서는 안전상 DRS 개방을 일시 차단
            st.drsActive = !yellowInDrsSector;
          } else {
            st.drsActive = false;
            if (this.crossedTargetT(prevT, newT, zone.endAt)) {
              armedZoneIdx = -1;
              st.drsArmed = false;
            } else {
              // 감지선 통과 후 DRS 개방선 도달 전까지 무장 상태 유지
              st.drsArmed = true;
            }
          }
        } else {
          armedZoneIdx = -1;
          st.drsArmed = false;
          st.drsActive = false;
        }

        this.racerArmedDrsZone.set(r.id, armedZoneIdx);
      } else {
        this.racerArmedDrsZone.set(r.id, -1);
        st.drsArmed = false;
        st.drsActive = false;
      }
      r.prevTrackT = st.trackProgressT;
    }
  }

  private resolveCarCollisions(): void {
    const HALF_W = 1.16;
    const HALF_L = 2.68;
    const FWD_OFFSET = 0.25;
    const BROADPHASE_R_SQ = 6.2 * 6.2;

    const count = this.racers.length;
    for (let i = 0; i < count; i++) {
      const a = this.racers[i].physics;
      const sa = a.state;
      const fax = Math.sin(sa.yaw);
      const faz = Math.cos(sa.yaw);
      const rax = -faz;
      const raz = fax;
      const cax = sa.x + fax * FWD_OFFSET;
      const caz = sa.z + faz * FWD_OFFSET;

      for (let j = i + 1; j < count; j++) {
        const b = this.racers[j].physics;
        const sb = b.state;
        const fbx = Math.sin(sb.yaw);
        const fbz = Math.cos(sb.yaw);
        const rbx = -fbz;
        const rbz = fbx;
        const cbx = sb.x + fbx * FWD_OFFSET;
        const cbz = sb.z + fbz * FWD_OFFSET;

        const dx = cbx - cax;
        const dz = cbz - caz;
        const distSq = dx * dx + dz * dz;
        if (distSq >= BROADPHASE_R_SQ) continue;

        let minOverlap = Infinity;
        let minNx = 0;
        let minNz = 0;
        let separated = false;

        // SAT 4축 분리축 검사: A 전방/우측, B 전방/우측
        for (let axisIdx = 0; axisIdx < 4; axisIdx++) {
          let ax: number;
          let az: number;
          if (axisIdx === 0) {
            ax = fax;
            az = faz;
          } else if (axisIdx === 1) {
            ax = rax;
            az = raz;
          } else if (axisIdx === 2) {
            ax = fbx;
            az = fbz;
          } else {
            ax = rbx;
            az = rbz;
          }

          const centerProj = dx * ax + dz * az;
          const extA =
            HALF_L * Math.abs(fax * ax + faz * az) +
            HALF_W * Math.abs(rax * ax + raz * az);
          const extB =
            HALF_L * Math.abs(fbx * ax + fbz * az) +
            HALF_W * Math.abs(rbx * ax + rbz * az);

          const overlap = extA + extB - Math.abs(centerProj);
          if (overlap <= 0) {
            separated = true;
            break;
          }

          if (overlap < minOverlap) {
            minOverlap = overlap;
            const sign = centerProj >= 0 ? 1 : -1;
            minNx = ax * sign;
            minNz = az * sign;
          }
        }

        if (separated || minOverlap === Infinity) continue;

        const push = minOverlap * 0.52;
        sa.x -= minNx * push;
        sa.z -= minNz * push;
        sb.x += minNx * push;
        sb.z += minNz * push;

        const preVax = sa.vx;
        const preVaz = sa.vz;
        const preVbx = sb.vx;
        const preVbz = sb.vz;
        const rvx = preVbx - preVax;
        const rvz = preVbz - preVaz;
        const velAlongNormal = rvx * minNx + rvz * minNz;
        if (velAlongNormal < 0) {
          const impulse = -velAlongNormal * 0.45;
          sa.vx -= minNx * impulse;
          sa.vz -= minNz * impulse;
          sb.vx += minNx * impulse;
          sb.vz += minNz * impulse;
          sa.speedMps = Math.hypot(sa.vx, sa.vz);
          sb.speedMps = Math.hypot(sb.vx, sb.vz);

          // 바퀴·모서리 스침 충돌 시 미세 요(Yaw) 편향 보정
          const contactFwdA = Math.max(-HALF_L, Math.min(HALF_L, dx * fax + dz * faz));
          const contactRightA = Math.max(-HALF_W, Math.min(HALF_W, dx * rax + dz * raz));
          const rAx = fax * contactFwdA + rax * contactRightA;
          const rAz = faz * contactFwdA + raz * contactRightA;
          const torqueA = rAx * minNz - rAz * minNx;
          const yawKickA = Math.max(-0.05, Math.min(0.05, torqueA * impulse * 0.008));

          const contactFwdB = Math.max(-HALF_L, Math.min(HALF_L, -dx * fbx - dz * fbz));
          const contactRightB = Math.max(-HALF_W, Math.min(HALF_W, -dx * rbx - dz * rbz));
          const rBx = fbx * contactFwdB + rbx * contactRightB;
          const rBz = fbz * contactFwdB + rbz * contactRightB;
          const torqueB = -(rBx * minNz - rBz * minNx);
          const yawKickB = Math.max(-0.05, Math.min(0.05, torqueB * impulse * 0.008));

          sa.yaw += yawKickA;
          sb.yaw += yawKickB;

          const impactSpeed = -velAlongNormal;
          if (impactSpeed > 4.0) {
            const normImpact = (impactSpeed - 4.0) / 22;
            a.applyImpactDamage(normImpact);
            b.applyImpactDamage(normImpact);
            if (
              (this.racers[i].isPlayer || this.racers[j].isPlayer) &&
              this.collisionSoundCooldown <= 0
            ) {
              this.sfxEvents.push({ type: 'collision', intensity: normImpact });
              this.collisionSoundCooldown = 0.25;
            }

            // 퀵 레이스 중 충돌 직전 속도와 전방 방향을 기준으로 가해 차량(플레이어·AI 공통)에게만 일정 시간 출력 제한 적용
            if (
              this.mode === 'QUICK_RACE' &&
              this.phase === 'RACING' &&
              impactSpeed > 7.0
            ) {
              const ra = this.racers[i];
              const rb = this.racers[j];
              const sepDist = Math.hypot(dx, dz) || 1;
              const dirABx = dx / sepDist;
              const dirABz = dz / sepDist;

              const noseDotA = fax * dirABx + faz * dirABz;
              const noseDotB = -(fbx * dirABx + fbz * dirABz);
              const approachA = preVax * dirABx + preVaz * dirABz;
              const approachB = -(preVbx * dirABx + preVbz * dirABz);

              const clearRearEndByA = noseDotA > 0.45 && noseDotB < -0.2;
              const clearRearEndByB = noseDotB > 0.45 && noseDotA < -0.2;

              let faultA = false;
              let faultB = false;
              if (clearRearEndByA) {
                faultA = true;
              } else if (clearRearEndByB) {
                faultB = true;
              } else {
                const aggA = noseDotA > 0.3 && approachA > approachB + 2.5;
                const aggB = noseDotB > 0.3 && approachB > approachA + 2.5;
                if (aggA && !aggB) {
                  faultA = true;
                } else if (aggB && !aggA) {
                  faultB = true;
                } else if (noseDotA > 0.3 && noseDotB > 0.3 && impactSpeed > 10.5) {
                  faultA = true;
                  faultB = true;
                }
              }

              const heavy = impactSpeed > 11.5;
              const dur = heavy ? 3.0 : 2.0;
              const cap = heavy ? 33.3 : 38.9;

              const applyFault = (culprit: RaceRacer, victim: RaceRacer): void => {
                if ((this.racerCollisionCooldowns.get(culprit.id) ?? 0) > 0) return;
                this.applyRacerSlowdown(culprit.id, dur, cap);
                this.racerCollisionCooldowns.set(culprit.id, 3.5);
                if (culprit.isPlayer) {
                  this.pushAlert(
                    heavy
                      ? 'HEAVY COLLISION · 3.0초 출력 제한 적용'
                      : 'COLLISION PENALTY · 2.0초 출력 제한 적용',
                    'penalty',
                    heavy ? 3.4 : 3.0
                  );
                } else if (victim.isPlayer) {
                  this.pushAlert(
                    `FIA · ${culprit.driver.code} 추돌 유발 · ${dur.toFixed(1)}초 출력 제한`,
                    'info',
                    2.6
                  );
                }
              };

              if (faultA) applyFault(ra, rb);
              if (faultB) applyFault(rb, ra);
            }
          }
        }
      }
    }
  }

  /** 옐로우 플래그가 발동된 섹터에서 정지/위험 차량이 아닌 정상 AI 차량을 추월하면 페널티를 부과한다. */
  private checkYellowFlagOvertakes(): void {
    if (this.mode !== 'QUICK_RACE' || this.phase !== 'RACING') return;
    const pSt = this.player.physics.state;
    const yellowHere = this.sectorYellowFlags[this.getSectorIndex(pSt.trackProgressT)];
    const checkActive = this.raceElapsedSec > 8.0 && yellowHere;

    for (const r of this.racers) {
      if (r.isPlayer) continue;
      const aiSt = r.physics.state;
      const isAiAhead = aiSt.cumulativeDistance > pSt.cumulativeDistance;
      const wasAiAhead = this.prevAiAheadOfPlayer.get(r.id);

      if (
        checkActive &&
        wasAiAhead === true &&
        !isAiAhead &&
        this.yellowOvertakeCooldown <= 0
      ) {
        const isHazard = this.racerIsHazard.get(r.id) ?? false;
        const passGap = pSt.cumulativeDistance - aiSt.cumulativeDistance;
        if (!isHazard && aiSt.speedMps > 12 && passGap < 25) {
          pSt.penaltySeconds += 5;
          this.yellowOvertakeCooldown = 5.0;
          this.pushAlert(
            `YELLOW FLAG OVERTAKE! +5.0s 페널티 (총 +${pSt.penaltySeconds}s)`,
            'penalty',
            3.4
          );
        }
      }

      this.prevAiAheadOfPlayer.set(r.id, isAiAhead);
    }
  }

  private updateStandings(): void {
    const sorted = [...this.racers].sort((a, b) => {
      const sa = a.physics.state;
      const sb = b.physics.state;
      if (sa.finished && sb.finished) {
        return (sa.finishTime ?? 0) + sa.penaltySeconds - ((sb.finishTime ?? 0) + sb.penaltySeconds);
      }
      if (sa.finished) return -1;
      if (sb.finished) return 1;
      return sb.cumulativeDistance - sa.cumulativeDistance;
    });

    const leader = sorted[0];
    const leaderDist = leader.physics.state.cumulativeDistance;
    const refSpeed = Math.max(28, leader.physics.state.speedMps, 58);

    sorted.forEach((r, idx) => {
      r.position = idx + 1;
      if (idx === 0) {
        r.gapToLeaderSec = 0;
        r.intervalSec = 0;
      } else {
        const prev = sorted[idx - 1];
        if (r.physics.state.finished && leader.physics.state.finished) {
          r.gapToLeaderSec =
            (r.physics.state.finishTime ?? 0) +
            r.physics.state.penaltySeconds -
            ((leader.physics.state.finishTime ?? 0) + leader.physics.state.penaltySeconds);
          r.intervalSec =
            (r.physics.state.finishTime ?? 0) +
            r.physics.state.penaltySeconds -
            ((prev.physics.state.finishTime ?? 0) + prev.physics.state.penaltySeconds);
        } else {
          const distGap = Math.max(0, leaderDist - r.physics.state.cumulativeDistance);
          const intervalDist = Math.max(
            0,
            prev.physics.state.cumulativeDistance - r.physics.state.cumulativeDistance
          );
          r.gapToLeaderSec = distGap / refSpeed + r.physics.state.penaltySeconds;
          r.intervalSec = intervalDist / refSpeed;
        }
      }
    });

    this.racers = sorted;
  }

  private finalizeRaceStandings(): void {
    const totalRaceDist = this.raceLaps * this.track.totalLength;
    for (const r of this.racers) {
      const st = r.physics.state;
      if (st.finished && st.finishTime !== null) {
        r.estimatedFinishSec = st.finishTime + st.penaltySeconds;
      } else {
        const remDist = Math.max(0, totalRaceDist - st.cumulativeDistance);
        const avgSpeed = Math.max(48, (st.cumulativeDistance / Math.max(1, this.raceElapsedSec)));
        r.estimatedFinishSec = this.raceElapsedSec + remDist / avgSpeed + st.penaltySeconds;
      }
    }

    this.racers.sort((a, b) => (a.estimatedFinishSec ?? 0) - (b.estimatedFinishSec ?? 0));
    const leaderTime = this.racers[0].estimatedFinishSec ?? this.raceElapsedSec;
    this.racers.forEach((r, idx) => {
      r.position = idx + 1;
      r.gapToLeaderSec = Math.max(0, (r.estimatedFinishSec ?? leaderTime) - leaderTime);
    });
  }

  public consumeSnapshot(): SessionSnapshot {
    const events = this.sfxEvents;
    this.sfxEvents = [];
    const ps = this.player.physics.state;
    const holdLastLap = ps.lapSummaryHoldTimer > 0 && ps.sectorTimes[0] === null;
    return {
      mode: this.mode,
      phase: this.phase,
      difficulty: this.difficulty,
      raceLaps: this.raceLaps,
      lightsCount: this.lightsCount,
      jumpStartTriggered: this.jumpStartTriggered,
      jumpStartPenaltySec: this.jumpStartPenaltySec,
      penaltySlowdownRemainingSec: this.racerSlowdownTimers.get(this.player.id) ?? 0,
      raceElapsedSec: this.raceElapsedSec,
      sectorYellowFlags: [...this.sectorYellowFlags] as [boolean, boolean, boolean],
      alert: this.alert ? { ...this.alert } : null,
      racers: this.racers,
      player: this.player,
      practiceLaps: this.practiceLaps,
      playerSectorTimes: holdLastLap
        ? ([...ps.lastCompletedSectors] as [number | null, number | null, number | null])
        : ([...ps.sectorTimes] as [number | null, number | null, number | null]),
      playerSectorStatuses: holdLastLap
        ? ([...this.playerLastLapSectorStatuses] as [SectorStatus, SectorStatus, SectorStatus])
        : ([...this.playerCurrentSectorStatuses] as [SectorStatus, SectorStatus, SectorStatus]),
      playerLiveDeltaSec: this.smoothedLiveDeltaSec,
      playerPredictedLapSec: this.livePredictedLapSec,
      sfxEvents: events,
    };
  }
}
