import { AI_DIFFICULTY_PACE, AiDriver, type AiDifficulty, type AiNeighborInfo } from '../ai/AiDriver';
import { DEFAULT_DRIVING_ASSIST, type DrivingAssistLevel } from '../input/DrivingAssistConfig';
import type { ControlInput } from '../input/InputManager';
import { CarPhysics, type TireCompound } from '../physics/CarPhysics';
import { TrackSpline } from '../track/TrackSpline';
import type { TeamDef, TeamDriverDef } from '../track/types';

export type GameMode = 'TIME_TRIAL' | 'QUICK_RACE' | 'FULL_RACE';

export type PitStopStage = 'NONE' | 'ENTERING' | 'STOPPING' | 'SERVICING' | 'EXITING';
export type PitTrafficHoldReason = 'NONE' | 'AHEAD_CAR' | 'DOUBLE_STACK' | 'RELEASE_TRAFFIC';
export const MANDATORY_PIT_PENALTY_SEC = 25;

/** 각 차량의 피트스톱 예약·진행·팀 피트박스·트래픽 대기·3D 애니메이션 상태 */
export interface RacerPitState {
  stage: PitStopStage;
  requested: boolean;
  nextCompound: TireCompound;
  teamIndex: number;
  pitBoxS: number;
  entryStartS: number;
  entryStartLat: number;
  sPos: number;
  lateral: number;
  speedMps: number;
  serviceTimer: number;
  serviceDuration: number;
  releaseHoldTimer: number;
  trafficHoldReason: PitTrafficHoldReason;
  repairWing: boolean;
  wheelGunFired1: boolean;
  wheelGunFired2: boolean;
  tiresSwapped: boolean;
  pitStopsCompleted: number;
  mandatoryPitLap: number;
  mandatoryPitPenaltyApplied: boolean;
  usedCompounds: TireCompound[];
  jackLiftM: number;
  wheelDetachM: number;
  crewApproach01: number;
  greenLight: boolean;
}

function getTeamPitBoxS(teamIndex: number): number {
  return -165 + Math.max(0, Math.min(10, teamIndex)) * 15;
}

function createInitialPitState(
  startCompound: TireCompound = 'medium',
  teamIndex = 0
): RacerPitState {
  return {
    stage: 'NONE',
    requested: false,
    nextCompound: startCompound === 'hard' ? 'medium' : 'hard',
    teamIndex,
    pitBoxS: getTeamPitBoxS(teamIndex),
    entryStartS: -252,
    entryStartLat: 0,
    sPos: 0,
    lateral: 0,
    speedMps: 0,
    serviceTimer: 0,
    serviceDuration: 2.4,
    releaseHoldTimer: 0,
    trafficHoldReason: 'NONE',
    repairWing: false,
    wheelGunFired1: false,
    wheelGunFired2: false,
    tiresSwapped: false,
    pitStopsCompleted: 0,
    mandatoryPitLap: 0,
    mandatoryPitPenaltyApplied: false,
    usedCompounds: [startCompound],
    jackLiftM: 0,
    wheelDetachM: 0,
    crewApproach01: 0,
    greenLight: false,
  };
}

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
  qualiEliminatedRound: 0 | 1 | 2;
  gridPosition: number; // 1..22
  position: number; // 1..22
  gapToLeaderSec: number;
  intervalSec: number;
  estimatedFinishSec: number | null;
  prevTrackT: number;
  pit: RacerPitState;
}

export interface RaceControlAlert {
  text: string;
  tone: 'info' | 'warn' | 'penalty' | 'drs';
  ttl: number;
}

export interface TeamRadioMessage {
  speaker: string;
  text: string;
  tone: 'info' | 'warn' | 'urgent';
  ttl: number;
}

export type RaceSfxEvent =
  | { type: 'light_beep'; isGo: boolean }
  | { type: 'drs_chime'; open: boolean }
  | { type: 'collision'; intensity: number }
  | { type: 'wheel_gun' }
  | { type: 'radio_beep' };

export type SectorStatus = 'none' | 'yellow' | 'green' | 'purple';

export interface ProximityBlip {
  id: string;
  /** 플레이어 차체 기준 좌우 거리 (m, + = 우측, - = 좌측) */
  rightM: number;
  /** 플레이어 차체 기준 전후 거리 (m, + = 전방, - = 후방) */
  aheadM: number;
  /** 플레이어 기준 상대 요 각도 (rad, + = 좌회전 방향) */
  relYaw: number;
  teamColor: string;
  /** 종방향으로 차체 길이가 겹쳐 사이드바이사이드 상태인지 여부 */
  isOverlap: boolean;
  /** 좌/우/후방 근접 위험도 (0..1) */
  closeness: number;
}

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
  qualiRound: 0 | 1 | 2 | 3;
  playerCanAdvanceQuali: boolean;
  lightsCount: number;
  jumpStartTriggered: boolean;
  jumpStartPenaltySec: number;
  penaltySlowdownRemainingSec: number;
  raceElapsedSec: number;
  sectorYellowFlags: [boolean, boolean, boolean];
  playerBlueFlag: boolean;
  alert: RaceControlAlert | null;
  teamRadio: TeamRadioMessage | null;
  racers: RaceRacer[];
  player: RaceRacer;
  practiceLaps: PracticeLapRecord[];
  playerSectorTimes: [number | null, number | null, number | null];
  playerSectorStatuses: [SectorStatus, SectorStatus, SectorStatus];
  playerLiveDeltaSec: number | null;
  playerPredictedLapSec: number | null;
  proximityBlips: ProximityBlip[];
  pitCrewApproach01: number;
  pitCrewGreenLight: boolean;
  teamPitCrewStates: Array<{ approach01: number; greenLight: boolean }>;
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
  /** 풀 레이스 녹아웃 퀄리파잉 라운드 (0 = 원샷, 1 = Q1, 2 = Q2, 3 = Q3) */
  public qualiRound: 0 | 1 | 2 | 3 = 0;
  private playerCanAdvanceQuali = false;
  private playerStartCompound: TireCompound = 'medium';
  private playerBlueFlag = false;
  private playerDnfFinishTimer = 0;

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
  private teamRadio: TeamRadioMessage | null = null;
  private radioWingWarned = false;
  private radioCliffWarned = false;
  private radioDirtCooldown = 0;
  private radioDirtyAirCooldown = 0;
  private radioDirtyAirHoldTimer = 0;
  private radioMandatoryPitReminded = false;
  private radioMandatoryPitUrgent = false;
  private radioMandatoryPitDone = false;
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
  private aiPenaltyAlertCooldown = 0;
  private yellowOvertakeCooldown = 0;
  private prevAiAheadOfPlayer = new Map<string, boolean>();
  // AI 스탠딩 스타트 고유 반응 지연(s) 및 초기 론치 가속 편차
  private aiStartReactionDelay = new Map<string, number>();
  private aiLaunchThrottleScale = new Map<string, number>();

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
    this.aiPenaltyAlertCooldown = 0;
    this.yellowOvertakeCooldown = 0;
    this.prevAiAheadOfPlayer.clear();
    this.aiStartReactionDelay.clear();
    this.aiLaunchThrottleScale.clear();
    this.teamRadio = null;
    this.radioWingWarned = false;
    this.radioCliffWarned = false;
    this.radioDirtCooldown = 0;
    this.radioDirtyAirCooldown = 0;
    this.radioDirtyAirHoldTimer = 0;
    this.radioMandatoryPitReminded = false;
    this.radioMandatoryPitUrgent = false;
    this.radioMandatoryPitDone = false;
  }

  /** 레이스 엔지니어 팀 라디오 무전 메시지를 발행하고 수신 비프음을 큐에 추가한다. */
  private pushTeamRadio(
    text: string,
    tone: TeamRadioMessage['tone'] = 'info',
    ttl = 4.5
  ): void {
    const speaker = `${this.player?.team?.shortName ?? 'RACE'} ENGINEER`;
    this.teamRadio = { speaker, text, tone, ttl };
    this.sfxEvents.push({ type: 'radio_beep' });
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

  /** 현재 모드가 22대 멀티카 레이스(퀵 레이스 또는 풀 레이스)인지 반환한다. */
  public isMultiCarRace(): boolean {
    return this.mode === 'QUICK_RACE' || this.mode === 'FULL_RACE';
  }

  /** 퀵·풀 레이스 중 플레이어의 피트인 예약(BOX THIS LAP)을 토글한다. */
  public togglePlayerPitRequest(): boolean {
    if (!this.isMultiCarRace() || this.phase !== 'RACING') return false;
    if (this.player.pit.stage !== 'NONE' || this.player.physics.state.retired) return false;
    this.player.pit.requested = !this.player.pit.requested;
    this.pushAlert(
      this.player.pit.requested
        ? `BOX THIS LAP · 피트인 예약 완료 (교체 타이어: ${this.player.pit.nextCompound.toUpperCase()})`
        : 'STAY OUT · 피트인 예약 취소',
      'info',
      2.6
    );
    this.pushTeamRadio(
      this.player.pit.requested
        ? `카피, 박스 디스 랩! 피트 크루가 ${this.player.pit.nextCompound.toUpperCase()} 타이어를 준비합니다.`
        : '카피, 스테이 아웃. 트랙 위에서 페이스 유지하세요.',
      'info',
      3.8
    );
    return this.player.pit.requested;
  }

  /** 퀵·풀 레이스 다음 피트스톱에서 장착할 타이어 컴파운드를 변경한다. */
  public setPlayerNextCompound(compound: TireCompound): void {
    if (!this.player) return;
    this.player.pit.nextCompound = compound;
    if (this.isMultiCarRace() && this.phase === 'RACING') {
      this.pushAlert(`다음 피트 교체 타이어 선택: ${compound.toUpperCase()}`, 'info', 2.0);
    }
  }

  /** 풀 레이스 다음 피트스톱 타이어 컴파운드를 S -> M -> H 순으로 순환 선택한다. */
  public cyclePlayerNextCompound(): TireCompound {
    const order: TireCompound[] = ['soft', 'medium', 'hard'];
    const cur = this.player?.pit.nextCompound ?? 'medium';
    const next = order[(order.indexOf(cur) + 1) % order.length];
    this.setPlayerNextCompound(next);
    return next;
  }

  /** HUD RESET 버튼 클릭 시 플레이어 차량을 트랙에 복귀시키고 세션 규칙에 따라 무효·페널티를 적용한다. */
  public resetPlayerToTrack(): void {
    if (this.player.pit.stage !== 'NONE' || this.player.physics.state.retired) return;
    this.player.physics.resetToNearestTrackPoint();
    if (this.mode === 'TIME_TRIAL' && !this.player.physics.state.currentLapInvalid) {
      this.player.physics.state.currentLapInvalid = true;
      this.pushAlert('LAP INVALIDATED · 트랙 복귀 사용으로 현재 랩 무효', 'penalty', 3.4);
    } else if (
      this.isMultiCarRace() &&
      (this.phase === 'QUALIFYING' || this.phase === 'RACING')
    ) {
      this.player.physics.state.penaltySeconds += 3;
      this.pushAlert(
        `TRACK RESET PENALTY · 트랙 복귀 사용 +3.0s (총 +${this.player.physics.state.penaltySeconds}s)`,
        'penalty',
        3.0
      );
    }
  }

  public setupTimeTrial(playerTeam: TeamDef, playerDriver: TeamDriverDef): void {
    this.mode = 'TIME_TRIAL';
    this.phase = 'RACING';
    this.qualiRound = 0;
    this.playerCanAdvanceQuali = false;
    this.playerBlueFlag = false;
    this.playerDnfFinishTimer = 0;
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
    physics.setTireCompound('medium');
    physics.resetToGrid();

    const teamIdx = Math.max(
      0,
      this.teams.findIndex((t) => t.id === playerTeam.id)
    );
    this.player = {
      id: 'player',
      isPlayer: true,
      team: playerTeam,
      driver: playerDriver,
      physics,
      ai: null,
      qualiTimeSec: null,
      qualiEliminatedRound: 0,
      gridPosition: 1,
      position: 1,
      gapToLeaderSec: 0,
      intervalSec: 0,
      estimatedFinishSec: null,
      prevTrackT: physics.state.trackProgressT,
      pit: createInitialPitState('medium', teamIdx),
    };
    this.racers = [this.player];
  }

  public setupQuickRace(
    playerTeam: TeamDef,
    playerDriver: TeamDriverDef,
    difficulty: AiDifficulty,
    raceLaps: number
  ): void {
    this.setupMultiCarSession('QUICK_RACE', playerTeam, playerDriver, difficulty, raceLaps, 'medium');
  }

  /** Q1/Q2/Q3 녹아웃 퀄리파잉, S/M/H 전략, 피트스톱 애니메이션, 풀 플래그·DNF가 적용된 AI 풀 레이스를 초기화한다. */
  public setupFullRace(
    playerTeam: TeamDef,
    playerDriver: TeamDriverDef,
    difficulty: AiDifficulty,
    raceLaps: number,
    startCompound: TireCompound
  ): void {
    this.setupMultiCarSession('FULL_RACE', playerTeam, playerDriver, difficulty, raceLaps, startCompound);
  }

  private setupMultiCarSession(
    mode: 'QUICK_RACE' | 'FULL_RACE',
    playerTeam: TeamDef,
    playerDriver: TeamDriverDef,
    difficulty: AiDifficulty,
    raceLaps: number,
    startCompound: TireCompound
  ): void {
    this.mode = mode;
    this.difficulty = difficulty;
    this.raceLaps = raceLaps;
    this.qualiRound = mode === 'FULL_RACE' ? 1 : 0;
    this.playerCanAdvanceQuali = false;
    this.playerStartCompound = startCompound;
    this.playerBlueFlag = false;
    this.playerDnfFinishTimer = 0;
    this.lightsCount = 0;
    this.playerInitialGridCum = 0;
    this.raceElapsedSec = 0;
    this.yellowPolicy =
      mode === 'FULL_RACE' ? { ...FULL_RACE_YELLOW_POLICY } : { ...QUICK_RACE_YELLOW_POLICY };
    this.resetYellowFlagState();
    this.resetPenaltyState();
    this.sfxEvents = [];
    this.practiceLaps = [];
    this.resetSectorTracking();
    this.resetDeltaTracking(true);
    this.prevPlayerDrsOpen = false;
    this.racerArmedDrsZone.clear();

    // 22대 그리드 생성 (플레이어 + 21대 AI)
    const playerPhysics = new CarPhysics(this.track);
    playerPhysics.setCarStats(playerTeam.carStats);
    playerPhysics.setTireCompound(mode === 'FULL_RACE' ? 'soft' : 'medium');

    const playerTeamIdx = Math.max(
      0,
      this.teams.findIndex((t) => t.id === playerTeam.id)
    );
    this.player = {
      id: 'player',
      isPlayer: true,
      team: playerTeam,
      driver: playerDriver,
      physics: playerPhysics,
      ai: null,
      qualiTimeSec: null,
      qualiEliminatedRound: 0,
      gridPosition: 1,
      position: 1,
      gapToLeaderSec: 0,
      intervalSec: 0,
      estimatedFinishSec: null,
      prevTrackT: 0,
      pit: createInitialPitState(startCompound, playerTeamIdx),
    };

    const list: RaceRacer[] = [this.player];
    const aiCompounds: TireCompound[] = ['soft', 'medium', 'medium', 'hard'];
    let aiIdx = 0;
    for (let tIdx = 0; tIdx < this.teams.length; tIdx++) {
      const team = this.teams[tIdx];
      for (const drv of team.drivers) {
        if (team.id === playerTeam.id && drv.code === playerDriver.code) {
          continue;
        }
        const phys = new CarPhysics(this.track);
        phys.setCarStats(team.carStats);
        const aiStartTire: TireCompound =
          mode === 'FULL_RACE' ? aiCompounds[aiIdx % aiCompounds.length] : 'medium';
        phys.setTireCompound(aiStartTire);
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
          qualiEliminatedRound: 0,
          gridPosition: list.length + 1,
          position: list.length + 1,
          gapToLeaderSec: 0,
          intervalSec: 0,
          estimatedFinishSec: null,
          prevTrackT: 0,
          pit: createInitialPitState(aiStartTire, tIdx),
        });
        aiIdx++;
      }
    }

    this.racers = list;
    this.startQualifyingRound();
  }

  private startQualifyingRound(): void {
    this.phase = 'QUALIFYING';
    this.lightsCount = 0;
    this.resetYellowFlagState();
    this.resetPenaltyState();
    this.player.physics.setTireCompound(this.mode === 'FULL_RACE' ? 'soft' : 'medium');
    // 퀄리파잉은 마지막 구간 직선 진입 전 정지 상태(0 km/h)에서 출발
    const startS = this.track.totalLength * 0.94;
    const initCum = -(this.track.totalLength * 0.06);
    this.player.physics.placeAtTrackS(startS, 0, 0, initCum);
    this.player.prevTrackT = this.player.physics.state.trackProgressT;
    this.player.qualiTimeSec = null;
    if (this.mode === 'FULL_RACE') {
      const targetMsg =
        this.qualiRound === 1
          ? 'Q1 시작! 상위 16위 이내 진입 시 Q2 진출 (SOFT 타이어)'
          : this.qualiRound === 2
            ? 'Q2 시작! 상위 10위 이내 진입 시 Q3 진출 (SOFT 타이어)'
            : 'Q3 파이널 슛아웃! 폴 포지션(1~10위)을 노리세요';
      this.pushAlert(targetMsg, 'info', 4.5);
    } else {
      this.pushAlert('원샷 퀄리파잉 시작! 정지 상태에서 출발해 1랩 최고 기록을 세우세요', 'info', 4.5);
    }
  }

  public skipQualifying(): void {
    if (this.phase !== 'QUALIFYING') return;
    const refLap = this.getReferenceLapSec();
    const basePace = (refLap + 0.1) / AI_DIFFICULTY_PACE[this.difficulty];
    // 스킵 시 풀 레이스는 라운드 진출이 가능한 경쟁 기록, 퀵 레이스는 중위권 기록을 부여
    const offset = this.mode === 'FULL_RACE' ? 0.55 : 1.15;
    this.player.qualiTimeSec = basePace + offset * (refLap / 81.1);
    this.finalizeQualifyingGrid();
  }

  /** Q1/Q2 통과 후 다음 라운드로 진출하거나, Q3·탈락·원샷 종료 후 본 레이스 그리드로 진입한다. */
  public proceedFromQualiResults(): void {
    if (this.phase !== 'QUALI_RESULTS') return;
    if (this.mode === 'FULL_RACE' && this.playerCanAdvanceQuali && this.qualiRound < 3) {
      this.qualiRound = (this.qualiRound + 1) as 2 | 3;
      this.startQualifyingRound();
      return;
    }
    this.startMainRace();
  }

  private generateAiQualiTime(r: RaceRacer, roundBonusSec = 0): number {
    const basePace = AI_DIFFICULTY_PACE[this.difficulty];
    const refLap = this.getReferenceLapSec();
    const timeScale = refLap / 81.1;
    const st = r.team.carStats;
    const weightedScore =
      st.cornering * 0.34 + st.acceleration * 0.3 + st.topSpeed * 0.22 + st.braking * 0.14;
    const teamDelta = (90 - weightedScore) * 0.18;
    const driverDelta = -r.driver.skillDelta * 0.28;
    const variance = (Math.random() - 0.5) * 0.42;
    return (refLap + (teamDelta + driverDelta + variance - roundBonusSec) * timeScale) / basePace;
  }

  private finalizeQualifyingGrid(): void {
    const basePace = AI_DIFFICULTY_PACE[this.difficulty];
    const refLap = this.getReferenceLapSec();

    if (this.mode !== 'FULL_RACE' || this.qualiRound === 0) {
      for (const r of this.racers) {
        if (r.isPlayer) {
          if (r.qualiTimeSec === null) r.qualiTimeSec = (refLap + 0.9) / basePace;
          continue;
        }
        r.qualiTimeSec = this.generateAiQualiTime(r, 0);
      }
      const sorted = [...this.racers].sort(
        (a, b) => (a.qualiTimeSec ?? 999) - (b.qualiTimeSec ?? 999)
      );
      sorted.forEach((r, idx) => {
        r.gridPosition = idx + 1;
        r.position = idx + 1;
      });
      this.racers = sorted;
      this.playerCanAdvanceQuali = false;
      this.phase = 'QUALI_RESULTS';
      this.alert = null;
      return;
    }

    // 풀 레이스 Q1 / Q2 / Q3 녹아웃 처리
    const roundBonus = (this.qualiRound - 1) * 0.25;
    const activeRacers = this.racers.filter((r) => r.qualiEliminatedRound === 0);
    const lockedRacers = this.racers
      .filter((r) => r.qualiEliminatedRound > 0)
      .sort((a, b) => a.gridPosition - b.gridPosition);

    for (const r of activeRacers) {
      if (r.isPlayer) {
        if (r.qualiTimeSec === null) r.qualiTimeSec = (refLap + 0.8) / basePace;
      } else {
        r.qualiTimeSec = this.generateAiQualiTime(r, roundBonus);
      }
    }

    activeRacers.sort((a, b) => (a.qualiTimeSec ?? 999) - (b.qualiTimeSec ?? 999));

    const cutoff = this.qualiRound === 1 ? 16 : this.qualiRound === 2 ? 10 : 10;
    if (this.qualiRound === 1 || this.qualiRound === 2) {
      for (let i = cutoff; i < activeRacers.length; i++) {
        activeRacers[i].qualiEliminatedRound = this.qualiRound;
      }
    }

    const combined = [...activeRacers, ...lockedRacers];
    combined.forEach((r, idx) => {
      r.gridPosition = idx + 1;
      r.position = idx + 1;
    });
    this.racers = combined;

    const playerPos = this.player.position;
    if (this.qualiRound === 1 && playerPos <= 16) {
      this.playerCanAdvanceQuali = true;
    } else if (this.qualiRound === 2 && playerPos <= 10) {
      this.playerCanAdvanceQuali = true;
    } else {
      // 탈락했거나 Q3 종료 -> 상위권 잔여 라운드 시뮬레이션 후 최종 그리드 확정
      this.playerCanAdvanceQuali = false;
      if (this.qualiRound < 3) {
        const survivors = this.racers.filter((r) => r.qualiEliminatedRound === 0);
        for (const s of survivors) {
          s.qualiTimeSec = this.generateAiQualiTime(s, 0.5);
        }
        survivors.sort((a, b) => (a.qualiTimeSec ?? 999) - (b.qualiTimeSec ?? 999));
        const finalLocked = this.racers
          .filter((r) => r.qualiEliminatedRound > 0)
          .sort((a, b) => a.gridPosition - b.gridPosition);
        const finalGrid = [...survivors, ...finalLocked];
        finalGrid.forEach((r, idx) => {
          r.gridPosition = idx + 1;
          r.position = idx + 1;
        });
        this.racers = finalGrid;
      }
    }

    this.phase = 'QUALI_RESULTS';
    this.alert = null;
  }

  public startMainRace(): void {
    if (!this.isMultiCarRace()) return;
    const total = this.track.totalLength;

    // 22대 차량을 2x2 F1 스탠딩 그리드 위치에 정렬하고 본선 타이어 장착
    const sortedByGrid = [...this.racers].sort((a, b) => a.gridPosition - b.gridPosition);
    const aiCompounds: TireCompound[] = ['soft', 'medium', 'medium', 'hard'];
    let aiStratIdx = 0;
    sortedByGrid.forEach((r, idx) => {
      const slotDistBehind = 14 + idx * 8.5;
      const lateral = idx % 2 === 0 ? -2.7 : 2.7;
      r.physics.placeAtTrackS(total - slotDistBehind, lateral, 0, -slotDistBehind);
      const startTire: TireCompound =
        this.mode === 'FULL_RACE'
          ? r.isPlayer
            ? this.playerStartCompound
            : aiCompounds[idx % aiCompounds.length]
          : 'medium';
      r.physics.setTireCompound(startTire);
      const tIdx = Math.max(
        0,
        this.teams.findIndex((t) => t.id === r.team.id)
      );
      r.pit = createInitialPitState(startTire, tIdx);
      if (!r.isPlayer && this.raceLaps >= 2) {
        if (this.raceLaps === 2) {
          r.pit.mandatoryPitLap = 1;
        } else if (this.raceLaps === 3) {
          r.pit.mandatoryPitLap = 1 + (aiStratIdx % 2);
        } else {
          const minLap = Math.max(2, Math.floor(this.raceLaps * 0.4));
          const maxLap = Math.min(this.raceLaps - 1, Math.ceil(this.raceLaps * 0.78));
          const span = Math.max(1, maxLap - minLap + 1);
          r.pit.mandatoryPitLap = minLap + (aiStratIdx % span);
        }
        aiStratIdx++;
      }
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
    this.playerBlueFlag = false;
    this.playerDnfFinishTimer = 0;
    this.resetYellowFlagState();
    this.resetPenaltyState();
    const [reactMin, reactMax] =
      this.difficulty === 'hard'
        ? [0.15, 0.34]
        : this.difficulty === 'normal'
          ? [0.18, 0.4]
          : [0.22, 0.46];
    for (const r of this.racers) {
      if (!r.isPlayer) {
        this.prevAiAheadOfPlayer.set(r.id, r.gridPosition < this.player.gridPosition);
        // 드라이버 기량과 난이도에 따른 스탠딩 스타트 반응 지연 및 초반 론치 편차 부여
        const rawDelay = reactMin + Math.random() * (reactMax - reactMin);
        const delay = Math.max(0.12, Math.min(0.5, rawDelay - r.driver.skillDelta * 0.015));
        this.aiStartReactionDelay.set(r.id, delay);
        const wheelSpin = Math.random() < 0.12;
        const launchScale = wheelSpin
          ? 0.78 + Math.random() * 0.07
          : 0.86 + Math.random() * 0.14;
        this.aiLaunchThrottleScale.set(r.id, launchScale);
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
    this.radioDirtCooldown = Math.max(0, this.radioDirtCooldown - dt);
    this.radioDirtyAirCooldown = Math.max(0, this.radioDirtyAirCooldown - dt);
    if (this.teamRadio) {
      this.teamRadio.ttl -= dt;
      if (this.teamRadio.ttl <= 0) this.teamRadio = null;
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
        this.applyRacerSlowdown(this.player.id, 1.5, 44.4);
        this.pushAlert(
          `CORNER CUTTING! +${ev.addedPenaltySec ?? 3}.0s · 1.5초 출력 제한 (총 +${ev.penaltySeconds}s)`,
          'penalty',
          3.0
        );
      } else if (ev?.type === 'track_limit_penalty') {
        this.pushAlert(
          `QUALI TRACK LIMITS! +${ev.addedPenaltySec ?? 2}.0s (총 +${ev.penaltySeconds}s)`,
          'penalty',
          2.8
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

      // 플레이어는 신호 전 부정 출발 가능(미입력 시 그리드 경사 밀림 방지, 부정 출발 시 소등 전 54km/h 상한)
      this.player.physics.step(dt, playerInput, {
        holdOnGrid: false,
        gridStandingAssist: true,
        trackLimitsEnabled: false,
        speedCapMps: this.jumpStartTriggered ? 15.0 : undefined,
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
        this.jumpStartPenaltySec = severe ? 20 : 15;
        pGridSt.penaltySeconds += this.jumpStartPenaltySec;
        this.pushAlert(
          severe
            ? 'SEVERE JUMP START! +20.0s · 출발 후 6.0초 출력 제한'
            : 'JUMP START! +15.0s · 출발 후 4.5초 출력 제한',
          'penalty',
          4.5
        );
      } else if (
        this.jumpStartTriggered &&
        !this.jumpStartSevere &&
        pGridSt.cumulativeDistance >= 0
      ) {
        // 경미한 점프 스타트 후에도 소등 전 스타트 라인을 먼저 넘으면 중대 위반(+20s)으로 승격
        this.jumpStartSevere = true;
        this.jumpStartPenaltySec = 20;
        pGridSt.penaltySeconds += 5;
        this.pushAlert('SEVERE JUMP START! +20.0s · 출발 후 6.0초 출력 제한', 'penalty', 4.5);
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
            this.jumpStartSevere ? 6.0 : 4.5,
            this.jumpStartSevere ? 22.2 : 27.8
          );
          this.pushAlert(
            `LIGHTS OUT · 점프 스타트 출력 제한 작동 (${this.jumpStartSevere ? '6.0' : '4.5'}s)`,
            'penalty',
            3.8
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

    // 3. 22대 차량 물리 및 AI 입력 스텝 실행 (퀵 레이스·풀 레이스 공통 피트스톱 지원)
    const isFullRace = this.mode === 'FULL_RACE';
    const pitStopsEnabled = this.isMultiCarRace();
    const pitEntryWindowStart = this.track.totalLength - 252;
    const pitEntryWindowEnd = this.track.totalLength - 185;

    for (let i = 0; i < this.racers.length; i++) {
      const r = this.racers[i];
      const st = r.physics.state;

      // 풀 레이스 치명 손상으로 리타이어(DNF)한 차량은 정지 상태 유지
      if (st.retired) {
        st.vx *= Math.max(0, 1 - dt * 4);
        st.vz *= Math.max(0, 1 - dt * 4);
        st.speedMps = Math.hypot(st.vx, st.vz);
        st.forwardSpeed = st.speedMps;
        st.rpm = 4000;
        continue;
      }

      // 퀵·풀 레이스 AI 자동 피트 전략 판단 (타이어 저하·윙 파손 또는 최소 1회 의무 피트스톱 도래 시 예약)
      const mandatoryPitDue =
        this.raceLaps >= 2 &&
        r.pit.pitStopsCompleted === 0 &&
        r.pit.mandatoryPitLap > 0 &&
        st.lap >= r.pit.mandatoryPitLap;
      if (
        pitStopsEnabled &&
        !r.isPlayer &&
        r.pit.stage === 'NONE' &&
        !r.pit.requested &&
        st.lap < this.raceLaps &&
        (st.tireLife <= 0.34 || st.frontWingDamage >= 0.24 || mandatoryPitDue)
      ) {
        r.pit.requested = true;
        const cur = st.tireCompound;
        const remLaps = this.raceLaps - st.lap;
        r.pit.nextCompound =
          cur === 'soft'
            ? remLaps > 14
              ? 'hard'
              : 'medium'
            : cur === 'medium'
              ? remLaps > 16
                ? 'hard'
                : 'soft'
              : remLaps > 12
                ? 'medium'
                : 'soft';
      }

      // 피트인 예약 차량이 피트 진입 구간에 도달하면 현재 주행 라인·속도 그대로 자연스럽게 4단계 피트스톱 개시
      if (pitStopsEnabled && r.pit.stage === 'NONE' && r.pit.requested) {
        const curS = st.trackProgressT * this.track.totalLength;
        if (curS >= pitEntryWindowStart && curS <= pitEntryWindowEnd && st.cumulativeDistance > 400) {
          r.pit.stage = 'ENTERING';
          const entryS = curS - this.track.totalLength;
          r.pit.sPos = entryS;
          r.pit.entryStartS = entryS;
          r.pit.entryStartLat = st.lateralOffset;
          r.pit.lateral = st.lateralOffset;
          // 급격한 속도 끊김 없이 현재 실제 주행 속도에서 리미터 라인까지 부드럽게 감속
          r.pit.speedMps = Math.max(12, st.speedMps);
          if (r.isPlayer) {
            this.pushAlert('PIT ENTRY · 피트레인 진입 감속 중 (목표 80 km/h)', 'info', 2.4);
          }
        }
      }

      // 4단계 피트스톱 진행 중인 차량은 전용 자동 주행·애니메이션 스텝 실행
      if (r.pit.stage !== 'NONE') {
        const pitEv = this.stepRacerPitStop(r, dt);
        if (pitEv?.type === 'lap_complete' && r.isPlayer && pitEv.lapTime !== undefined) {
          this.commitLapToReference(pitEv.lapTime, true);
        }
        if (!st.finished && st.lap > this.raceLaps) {
          this.markRacerFinished(r);
        }
        continue;
      }

      const sectorIdx = this.getSectorIndex(st.trackProgressT);
      const yellowInSector = this.sectorYellowFlags[sectorIdx];

      let input: ControlInput;
      if (r.isPlayer) {
        input = playerInput;
      } else {
        const reactionDelay = this.aiStartReactionDelay.get(r.id) ?? 0;
        if (this.raceElapsedSec < reactionDelay) {
          // 소등 직후 드라이버별 반응 지연 구간에는 클러치 대기 상태 유지
          r.physics.step(
            dt,
            {
              steer: 0,
              throttle: 0.72,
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
          continue;
        }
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
        const launchElapsed = this.raceElapsedSec - reactionDelay;
        if (launchElapsed < 1.8) {
          const launchScale = this.aiLaunchThrottleScale.get(r.id) ?? 1.0;
          const blend = launchElapsed / 1.8;
          const mult = launchScale + (1 - launchScale) * blend;
          input = { ...input, throttle: input.throttle * mult };
        }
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
        autoHealDamage: !isFullRace,
        allowRetirement: isFullRace,
        allowTireCliff: true,
        tireWearScale: isFullRace ? 0.65 : 1.0,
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
            ev.warnings === 4
              ? 'FINAL WARNING (4/4) · 흑백기! 다음 이탈 시 +3.0s'
              : `TRACK LIMITS WARNING (${ev.warnings}/4)`,
            'warn',
            2.4
          );
        } else if (ev?.type === 'track_limit_penalty') {
          this.pushAlert(
            `TRACK LIMITS PENALTY! +${ev.addedPenaltySec ?? 3}.0s (총 +${ev.penaltySeconds}s)`,
            'penalty',
            3.0
          );
        } else if (ev?.type === 'corner_cut_penalty') {
          this.applyRacerSlowdown(r.id, 1.5, 44.4);
          this.pushAlert(
            `CORNER CUTTING! +${ev.addedPenaltySec ?? 3}.0s · 1.5초 출력 제한 (총 +${ev.penaltySeconds}s)`,
            'penalty',
            3.0
          );
        }
      } else {
        // AI 차량도 동일하게 트랙 리밋 및 코너 컷팅 페널티·출력 제한을 받는다.
        if (ev?.type === 'corner_cut_penalty') {
          this.applyRacerSlowdown(r.id, 1.5, 44.4);
          if (
            this.aiPenaltyAlertCooldown <= 0 &&
            (!this.alert || this.alert.tone !== 'penalty')
          ) {
            this.pushAlert(
              `FIA · ${r.driver.code} 코너 컷팅 +${ev.addedPenaltySec ?? 3}.0s · 출력 제한`,
              'warn',
              2.2
            );
            this.aiPenaltyAlertCooldown = 3.5;
          }
        } else if (ev?.type === 'track_limit_penalty') {
          if (
            this.aiPenaltyAlertCooldown <= 0 &&
            (!this.alert || this.alert.tone !== 'penalty')
          ) {
            this.pushAlert(
              `FIA · ${r.driver.code} 트랙 리밋 +${ev.addedPenaltySec ?? 3}.0s (총 +${ev.penaltySeconds}s)`,
              'warn',
              2.2
            );
            this.aiPenaltyAlertCooldown = 3.5;
          }
        }
      }

      if (!r.physics.state.finished && r.physics.state.lap > this.raceLaps) {
        this.markRacerFinished(r);
      }
    }

    // 4. Car-to-car collisions (Quick Race: 시간 페널티 대신 무리한 추돌 시 일정 시간 출력 제한)
    this.resolveCarCollisions();

    // 4.5. 옐로우 플래그 추월 금지, 블루 플래그/DNF, 엔지니어 무전(윙 파손·절벽·오염·더티 에어) 체크
    this.checkYellowFlagOvertakes();
    this.updateBlueFlagAndDnf(dt);
    this.updateEngineerRadio(dt);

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
      if (this.racers[i].pit.stage !== 'NONE' || this.racers[i].physics.state.retired) continue;
      const a = this.racers[i].physics;
      const sa = a.state;
      const fax = Math.sin(sa.yaw);
      const faz = Math.cos(sa.yaw);
      const rax = -faz;
      const raz = fax;
      const cax = sa.x + fax * FWD_OFFSET;
      const caz = sa.z + faz * FWD_OFFSET;

      for (let j = i + 1; j < count; j++) {
        if (this.racers[j].pit.stage !== 'NONE' || this.racers[j].physics.state.retired) continue;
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

        const rvx = sb.vx - sa.vx;
        const rvz = sb.vz - sa.vz;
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
            const allowRetire = this.mode === 'FULL_RACE';
            a.applyImpactDamage(normImpact, allowRetire);
            b.applyImpactDamage(normImpact, allowRetire);
            if (
              (this.racers[i].isPlayer || this.racers[j].isPlayer) &&
              this.collisionSoundCooldown <= 0
            ) {
              this.sfxEvents.push({ type: 'collision', intensity: normImpact });
              this.collisionSoundCooldown = 0.25;
            }
          }
        }
      }
    }
  }

  /** 풀 레이스 확장형 2차선 피트레인(패스트/워킹 레인) 4단계 피트스톱 및 차량 간 상호작용(트래픽·더블스택·안전 릴리즈)을 갱신한다. */
  private stepRacerPitStop(r: RaceRacer, dt: number): ReturnType<CarPhysics['stepPitPose']> {
    const pit = r.pit;
    const total = this.track.totalLength;
    const sampleAt = (sSigned: number) => {
      const sNorm = ((total + sSigned) % total + total) % total;
      const n = this.track.samples.length;
      const fIdx = (sNorm / total) * n;
      const i0 = Math.floor(fIdx) % n;
      const i1 = (i0 + 1) % n;
      const a = fIdx - Math.floor(fIdx);
      const s0 = this.track.samples[i0];
      const s1 = this.track.samples[i1];
      const ds = total / n;
      return {
        x: s0.position.x + (s1.position.x - s0.position.x) * a,
        y: s0.position.y + (s1.position.y - s0.position.y) * a,
        z: s0.position.z + (s1.position.z - s0.position.z) * a,
        tx: s0.tangent.x + (s1.tangent.x - s0.tangent.x) * a,
        tz: s0.tangent.z + (s1.tangent.z - s0.tangent.z) * a,
        rx: s0.right.x + (s1.right.x - s0.right.x) * a,
        rz: s0.right.z + (s1.right.z - s0.right.z) * a,
        widthRight: s0.widthRight + (s1.widthRight - s0.widthRight) * a,
        pitch: Math.atan((s1.position.y - s0.position.y) / ds),
      };
    };

    const PIT_LIMIT_MPS = 22.2; // 80 km/h
    const FAST_LANE_EXTRA = 5.8;
    const BOX_LANE_EXTRA = 11.6;
    const PIT_WALL_START_S = -185;
    const PIT_WALL_END_S = 25;
    const PIT_EXIT_END_S = 95;
    const boxS = pit.pitBoxS;
    let steerVisual = 0;
    pit.trafficHoldReason = 'NONE';

    // 내 실제 경로(현재·목표 레인)를 가로막는 전방 차량에 대해서만 감속·간격 조절
    const applyAheadTrafficCap = (
      desiredSpeed: number,
      myTargetLat: number,
      widthRight: number
    ): number => {
      let capped = desiredSpeed;
      for (let i = 0; i < this.racers.length; i++) {
        const o = this.racers[i];
        if (o.id === r.id || o.pit.stage === 'NONE' || o.pit.stage === 'SERVICING') continue;
        // 이미 자기 팀 워킹 레인(피트박스)으로 빠진 차량은 패스트 레인 주행 시 무시
        if (o.pit.lateral > widthRight + 9.2 && myTargetLat < widthRight + 8.5) continue;
        const gap = o.pit.sPos - pit.sPos;
        if (
          gap > 0 &&
          gap < 13.5 &&
          (Math.abs(o.pit.lateral - pit.lateral) < 2.7 ||
            Math.abs(o.pit.lateral - myTargetLat) < 2.5)
        ) {
          const safeV = Math.max(0, (gap - 6.6) * 2.5);
          if (safeV < capped) {
            capped = safeV;
            pit.trafficHoldReason = 'AHEAD_CAR';
          }
        }
      }
      return capped;
    };

    // 같은 팀 동료 차량이 자기 팀 피트박스를 점유 중인지 확인(더블 스택 대기)
    const isTeamBoxOccupied = (): boolean => {
      for (let i = 0; i < this.racers.length; i++) {
        const o = this.racers[i];
        if (o.id === r.id || o.team.id !== r.team.id || o.pit.stage === 'NONE') continue;
        if (o.pit.stage === 'SERVICING') return true;
        if (o.pit.stage === 'STOPPING' && o.pit.sPos > pit.sPos) return true;
        if (o.pit.stage === 'EXITING' && o.pit.sPos < boxS + 6.5) return true;
      }
      return false;
    };

    // 타이어 교체 후 출발 시 내 합류 경로를 실제로 지나가는 패스트 레인 차량만 확인(불필요한 대기 방지)
    const isFastLaneBlockedForRelease = (widthRight: number): boolean => {
      for (let i = 0; i < this.racers.length; i++) {
        const o = this.racers[i];
        if (o.id === r.id || o.pit.stage === 'NONE' || o.pit.stage === 'SERVICING') continue;
        const inFastLane = o.pit.lateral < widthRight + 9.2;
        if (!inFastLane) continue;
        // 내 피트박스보다 앞쪽 박스로 이미 꺾어 들어갈 차량은 내 출발 경로를 막지 않으므로 무시
        const willPassMyBox = o.pit.stage === 'EXITING' || o.pit.pitBoxS >= boxS - 2;
        if (!willPassMyBox) continue;
        const inConflictZone = o.pit.sPos >= boxS - 18 && o.pit.sPos <= boxS + 7;
        const isMovingOrBeside = o.pit.speedMps > 2.5 || o.pit.sPos >= boxS - 7;
        if (inConflictZone && isMovingOrBeside) {
          return true;
        }
      }
      return false;
    };

    if (pit.stage === 'ENTERING') {
      const prePose = sampleAt(pit.sPos);
      const fastLaneLat = prePose.widthRight + FAST_LANE_EXTRA;
      const remToLimit = Math.max(2.0, PIT_WALL_START_S - pit.sPos);

      // 현재 실제 주행 속도에서 피트 리미터 라인(-185m)까지 부드럽게 물리 감속
      let desiredV = PIT_LIMIT_MPS;
      if (pit.speedMps > PIT_LIMIT_MPS) {
        const reqDecel = Math.max(
          7.0,
          Math.min(34.0, (pit.speedMps * pit.speedMps - PIT_LIMIT_MPS * PIT_LIMIT_MPS) / (2 * remToLimit))
        );
        desiredV = Math.max(PIT_LIMIT_MPS, pit.speedMps - reqDecel * dt);
      } else {
        desiredV = pit.speedMps + (PIT_LIMIT_MPS - pit.speedMps) * Math.min(1, dt * 3.5);
      }
      const cappedV = applyAheadTrafficCap(desiredV, fastLaneLat, prePose.widthRight);
      if (cappedV < pit.speedMps) {
        pit.speedMps += (cappedV - pit.speedMps) * Math.min(1, dt * 7.5);
      } else {
        pit.speedMps = cappedV;
      }

      pit.sPos += pit.speedMps * dt;
      const pose = sampleAt(pit.sPos);

      // 직접 조종하던 진입 라인(entryStartLat)에서 패스트 레인까지 3차 Smoothstep(3u²-2u³) 곡선으로 매끄럽게 합류
      const span = Math.max(12, PIT_WALL_START_S - pit.entryStartS);
      const uRaw = Math.max(0, Math.min(1, (pit.sPos - pit.entryStartS) / span));
      const smoothU = uRaw * uRaw * (3 - 2 * uRaw);
      const targetLat =
        pit.entryStartLat + (pose.widthRight + FAST_LANE_EXTRA - pit.entryStartLat) * smoothU;
      const latDiff = targetLat - pit.lateral;
      pit.lateral = targetLat;
      steerVisual = Math.max(-0.26, Math.min(0.26, latDiff * 0.25));
      pit.jackLiftM = 0;
      pit.wheelDetachM = 0;
      pit.crewApproach01 = 0;
      pit.greenLight = false;

      if (pit.sPos >= PIT_WALL_START_S) {
        pit.stage = 'STOPPING';
      }
    } else if (pit.stage === 'STOPPING') {
      const prePose = sampleAt(pit.sPos);
      const boxBusy = isTeamBoxOccupied();
      const targetStopS = boxBusy ? boxS - 9.2 : boxS;
      const distToStop = Math.max(0, targetStopS - pit.sPos);
      const distToBox = Math.max(0, boxS - pit.sPos);
      const turnInPreview = boxBusy ? 0 : Math.max(0, Math.min(1, (22 - distToBox) / 18));
      const previewLat =
        prePose.widthRight + FAST_LANE_EXTRA + (BOX_LANE_EXTRA - FAST_LANE_EXTRA) * turnInPreview;

      let desiredSpeed = Math.min(PIT_LIMIT_MPS, Math.sqrt(2 * 6.8 * distToStop));
      desiredSpeed = applyAheadTrafficCap(desiredSpeed, previewLat, prePose.widthRight);
      if (boxBusy && distToStop < 12) {
        pit.trafficHoldReason = 'DOUBLE_STACK';
      }

      pit.speedMps += (desiredSpeed - pit.speedMps) * Math.min(1, dt * 6.5);
      pit.sPos = Math.min(targetStopS, pit.sPos + pit.speedMps * dt);
      const pose = sampleAt(pit.sPos);

      // 자기 팀 피트박스 22m 전방부터 패스트 레인 -> 워킹 레인(피트박스)으로 3차 Smoothstep 턴인
      const turnInRaw = boxBusy ? 0 : Math.max(0, Math.min(1, (22 - distToBox) / 18));
      const turnIn = turnInRaw * turnInRaw * (3 - 2 * turnInRaw);
      const targetLat = pose.widthRight + FAST_LANE_EXTRA + (BOX_LANE_EXTRA - FAST_LANE_EXTRA) * turnIn;
      const latDiff = targetLat - pit.lateral;
      pit.lateral += latDiff * Math.min(1, dt * 6.0);
      steerVisual = Math.max(-0.26, Math.min(0.26, latDiff * 0.05));
      pit.crewApproach01 = boxBusy ? 0 : Math.max(0, Math.min(0.45, ((15 - distToBox) / 15) * 0.45));
      pit.greenLight = false;

      if (!boxBusy && (distToBox <= 0.35 || (distToBox < 1.2 && pit.speedMps < 0.35))) {
        pit.sPos = boxS;
        pit.lateral = pose.widthRight + BOX_LANE_EXTRA;
        pit.speedMps = 0;
        pit.stage = 'SERVICING';
        pit.repairWing = r.physics.state.frontWingDamage > 0.04;
        pit.serviceDuration = 2.4 + (pit.repairWing ? 2.8 : 0);
        pit.serviceTimer = 0;
        pit.releaseHoldTimer = 0;
        pit.wheelGunFired1 = false;
        pit.wheelGunFired2 = false;
        pit.tiresSwapped = false;
        pit.greenLight = false;
        if (r.isPlayer) {
          this.pushAlert(
            pit.repairWing
              ? `PIT STOP · 타이어 교체(${pit.nextCompound.toUpperCase()}) + 프론트윙 수리 (${pit.serviceDuration.toFixed(1)}s)`
              : `PIT STOP · 타이어 교체 중 (${pit.nextCompound.toUpperCase()} · ${pit.serviceDuration.toFixed(1)}s)`,
            'info',
            pit.serviceDuration
          );
        }
      }
    } else if (pit.stage === 'SERVICING') {
      pit.speedMps = 0;
      pit.serviceTimer += dt;
      const p = Math.min(1, pit.serviceTimer / Math.max(0.5, pit.serviceDuration));
      const pose = sampleAt(pit.sPos);

      if (p < 0.16) {
        const u = p / 0.16;
        pit.jackLiftM = 0.16 * u;
        pit.crewApproach01 = 0.45 + 0.55 * u;
        pit.wheelDetachM = 0;
      } else if (p < 0.5) {
        pit.jackLiftM = 0.16;
        pit.crewApproach01 = 1.0;
        if (!pit.wheelGunFired1) {
          pit.wheelGunFired1 = true;
          if (r.isPlayer) this.sfxEvents.push({ type: 'wheel_gun' });
        }
        const u = (p - 0.16) / 0.34;
        pit.wheelDetachM = 0.55 * Math.sin(u * Math.PI * 0.5);
      } else if (p < 0.82) {
        pit.jackLiftM = 0.16;
        pit.crewApproach01 = 1.0;
        if (!pit.tiresSwapped) {
          pit.tiresSwapped = true;
          r.physics.servicePitStop(pit.nextCompound, pit.repairWing);
          pit.pitStopsCompleted += 1;
          if (!pit.usedCompounds.includes(pit.nextCompound)) {
            pit.usedCompounds.push(pit.nextCompound);
          }
        }
        if (p >= 0.72 && !pit.wheelGunFired2) {
          pit.wheelGunFired2 = true;
          if (r.isPlayer) this.sfxEvents.push({ type: 'wheel_gun' });
        }
        const u = (p - 0.5) / 0.32;
        pit.wheelDetachM = 0.55 * (1 - u);
      } else {
        const u = (p - 0.82) / 0.18;
        pit.jackLiftM = 0.16 * (1 - u);
        pit.wheelDetachM = 0;
        pit.crewApproach01 = 1.0 - u;
      }

      // 타이어 교체 완료 시 내 출발 경로의 패스트 레인 트래픽만 확인 -> 막혀 있으면 짧게 대기(최대 2.8초)
      if (pit.serviceTimer >= pit.serviceDuration) {
        const blocked = isFastLaneBlockedForRelease(pose.widthRight);
        if (blocked && pit.releaseHoldTimer < 2.8) {
          pit.releaseHoldTimer += dt;
          pit.trafficHoldReason = 'RELEASE_TRAFFIC';
          pit.greenLight = false;
          pit.jackLiftM = 0;
          pit.wheelDetachM = 0;
          pit.crewApproach01 = 0;
        } else {
          pit.stage = 'EXITING';
          pit.jackLiftM = 0;
          pit.wheelDetachM = 0;
          pit.crewApproach01 = 0;
          pit.greenLight = true;
          if (r.isPlayer) {
            this.sfxEvents.push({ type: 'light_beep', isGo: true });
            this.pushAlert('GO! GO! GO! · 피트 탈출 중 (80 km/h 리미터)', 'drs', 2.2);
          }
        }
      }
    } else if (pit.stage === 'EXITING') {
      const prePose = sampleAt(pit.sPos);
      const merging = pit.sPos >= PIT_WALL_END_S;
      const rawTargetSpeed = merging ? 44 : PIT_LIMIT_MPS;
      const previewTargetLat = merging
        ? prePose.widthRight - 2.0
        : prePose.widthRight + FAST_LANE_EXTRA;
      const targetSpeed = applyAheadTrafficCap(rawTargetSpeed, previewTargetLat, prePose.widthRight);
      if (targetSpeed < pit.speedMps) {
        pit.speedMps += (targetSpeed - pit.speedMps) * Math.min(1, dt * 6.5);
      } else {
        pit.speedMps = Math.min(targetSpeed, pit.speedMps + 13.5 * dt);
      }
      pit.sPos += pit.speedMps * dt;
      const pose = sampleAt(pit.sPos);

      // 박스 출발 직후 16m에 걸쳐 패스트 레인으로 합류, 피트 출구(+25m) 이후 본선 우측으로 부드럽게 합류
      let targetLat: number;
      if (merging) {
        const mergeU = Math.max(0, Math.min(1, (pit.sPos - PIT_WALL_END_S) / (PIT_EXIT_END_S - PIT_WALL_END_S)));
        targetLat = pose.widthRight + FAST_LANE_EXTRA + (-2.0 - FAST_LANE_EXTRA) * mergeU;
      } else {
        const pullOutU = Math.max(0, Math.min(1, (pit.sPos - boxS) / 16));
        targetLat = pose.widthRight + BOX_LANE_EXTRA + (FAST_LANE_EXTRA - BOX_LANE_EXTRA) * pullOutU;
      }
      const latDiff = targetLat - pit.lateral;
      pit.lateral += latDiff * Math.min(1, dt * 4.5);
      steerVisual = Math.max(-0.24, Math.min(0.24, latDiff * 0.045));

      if (pit.sPos >= PIT_EXIT_END_S) {
        pit.stage = 'NONE';
        pit.requested = false;
        pit.greenLight = false;
        pit.trafficHoldReason = 'NONE';
        pit.jackLiftM = 0;
        pit.wheelDetachM = 0;
        pit.crewApproach01 = 0;
        if (r.isPlayer) {
          this.pushAlert('PIT EXIT 완료 · 정상 레이스 복귀!', 'info', 2.0);
        }
      }
    }

    const pose = sampleAt(pit.sPos);
    const wx = pose.x + pose.rx * pit.lateral;
    const wz = pose.z + pose.rz * pit.lateral;
    const baseYaw = Math.atan2(pose.tx, pose.tz);

    // 옆으로 미끄러지지 않고 실제 2D 이동 벡터에 맞춰 차체 헤딩(Yaw)과 앞바퀴 조향각을 자연스럽게 회전시킨다.
    const prevX = r.physics.state.x;
    const prevZ = r.physics.state.z;
    const prevYaw = r.physics.state.yaw;
    const moveDx = wx - prevX;
    const moveDz = wz - prevZ;
    const moveDist = Math.hypot(moveDx, moveDz);

    let targetYaw = baseYaw;
    if (pit.stage !== 'SERVICING' && moveDist > 0.015) {
      const travelYaw = Math.atan2(moveDx, moveDz);
      const travelDiff = Math.atan2(
        Math.sin(travelYaw - baseYaw),
        Math.cos(travelYaw - baseYaw)
      );
      // 피트박스 정차 직전(4m 이내)에는 차체를 박스와 평행하게 부드럽게 정렬
      const alignWeight =
        pit.stage === 'STOPPING'
          ? Math.max(0, Math.min(1, (boxS - pit.sPos) / 4.5))
          : 1.0;
      const clampedDiff = Math.max(-0.46, Math.min(0.46, travelDiff * alignWeight));
      targetYaw = baseYaw + clampedDiff;
    }

    const yawDiff = Math.atan2(Math.sin(targetYaw - prevYaw), Math.cos(targetYaw - prevYaw));
    const yawRateAlpha = pit.stage === 'SERVICING' ? Math.min(1, dt * 10) : Math.min(1, dt * 8.5);
    const smoothYaw = prevYaw + yawDiff * yawRateAlpha;
    const relTurnFromTrack = Math.atan2(
      Math.sin(smoothYaw - baseYaw),
      Math.cos(smoothYaw - baseYaw)
    );
    const visualSteer =
      pit.stage === 'SERVICING'
        ? 0
        : Math.max(-0.34, Math.min(0.34, -relTurnFromTrack * 0.9 + steerVisual * 0.5));

    return r.physics.stepPitPose(
      wx,
      pose.y,
      wz,
      smoothYaw,
      pose.pitch,
      pit.speedMps,
      visualSteer,
      dt,
      total + pit.sPos
    );
  }

  /** 풀 레이스 블루 플래그(선두권 랩다운 접근) 및 플레이어 치명 손상 DNF 종료를 판정한다. */
  private updateBlueFlagAndDnf(dt: number): void {
    if (this.mode !== 'FULL_RACE' || this.phase !== 'RACING') {
      this.playerBlueFlag = false;
      return;
    }
    const pSt = this.player.physics.state;

    // 플레이어 리타이어(DNF) 발생 시 2.2초 후 결과 화면으로 전환
    if (pSt.retired) {
      if (this.playerDnfFinishTimer === 0) {
        this.pushAlert('CRITICAL DAMAGE · 차량 파손으로 리타이어(DNF)', 'penalty', 4.0);
      }
      this.playerDnfFinishTimer += dt;
      if (this.playerDnfFinishTimer >= 2.2) {
        this.finalizeRaceStandings();
        this.phase = 'RACE_RESULTS';
      }
      return;
    }

    // 백마커 블루 플래그: 플레이어보다 1랩 이상 앞선 차량이 후방 55m 이내로 접근하면 발령
    let blue = false;
    const total = this.track.totalLength;
    if (this.player.pit.stage === 'NONE') {
      for (const r of this.racers) {
        if (r.isPlayer || r.physics.state.retired || r.pit.stage !== 'NONE') continue;
        const aiSt = r.physics.state;
        if (aiSt.cumulativeDistance - pSt.cumulativeDistance > total * 0.6) {
          const dsBehind = ((pSt.trackProgressT - aiSt.trackProgressT + 1) % 1) * total;
          if (dsBehind > 2 && dsBehind <= 55) {
            blue = true;
            break;
          }
        }
      }
    }
    this.playerBlueFlag = blue;
  }

  /** 차량 완주를 처리하고 2랩 이상 멀티카 레이스 최소 1회 의무 피트스톱 미준수 시 페널티를 부과한다. */
  private markRacerFinished(r: RaceRacer): void {
    const st = r.physics.state;
    if (st.finished) return;
    st.finished = true;
    st.finishTime = this.raceElapsedSec;
    if (
      this.isMultiCarRace() &&
      this.raceLaps >= 2 &&
      !st.retired &&
      r.pit.pitStopsCompleted < 1 &&
      !r.pit.mandatoryPitPenaltyApplied
    ) {
      r.pit.mandatoryPitPenaltyApplied = true;
      st.penaltySeconds += MANDATORY_PIT_PENALTY_SEC;
      if (r.isPlayer) {
        this.pushAlert(
          `MANDATORY PIT PENALTY! 최소 1회 피트스톱 미준수 +${MANDATORY_PIT_PENALTY_SEC}.0s (총 +${st.penaltySeconds}s)`,
          'penalty',
          5.0
        );
      }
    }
  }

  /** 주행 중 물리 상호작용(윙 파손 마모·타이어 절벽·그래블 오염·더티 에어) 및 의무 피트 상태를 감지해 엔지니어 팀 라디오로 알린다. */
  private updateEngineerRadio(dt: number): void {
    if (!this.isMultiCarRace() || this.phase !== 'RACING') return;
    const pSt = this.player.physics.state;
    if (pSt.retired || this.player.pit.stage !== 'NONE') return;

    if (pSt.frontWingDamage < 0.05) this.radioWingWarned = false;
    if (pSt.tireLife > 0.35) this.radioCliffWarned = false;

    const pit = this.player.pit;
    if (this.raceLaps >= 2) {
      if (pit.pitStopsCompleted >= 1 && !this.radioMandatoryPitDone) {
        this.radioMandatoryPitDone = true;
        this.pushTeamRadio(
          '피트스톱 완료! 최소 1회 의무 피트 규정을 충족했습니다. 목표 페이스를 유지하세요.',
          'info',
          4.0
        );
        return;
      }
      if (pit.pitStopsCompleted === 0 && !pit.requested) {
        const isFinalPitChance =
          pSt.lap >= this.raceLaps || (pSt.lap === this.raceLaps - 1 && pSt.trackProgressT >= 0.72);
        if (isFinalPitChance && !this.radioMandatoryPitUrgent) {
          this.radioMandatoryPitUrgent = true;
          this.pushTeamRadio(
            `의무 피트스톱 미완료! 이번 랩 피트인(H)하지 않으면 완주 시 +${MANDATORY_PIT_PENALTY_SEC}초 페널티가 부과됩니다!`,
            'urgent',
            5.2
          );
          return;
        }
        const remLaps = this.raceLaps - pSt.lap;
        if (
          !this.radioMandatoryPitReminded &&
          this.raceElapsedSec > 18 &&
          remLaps <= Math.max(2, Math.ceil(this.raceLaps * 0.35))
        ) {
          this.radioMandatoryPitReminded = true;
          this.pushTeamRadio(
            `의무 피트스톱 1회가 남아 있습니다. 곧 피트 윈도우 진입하니 피트인(H) 전략을 준비하세요.`,
            'warn',
            4.5
          );
          return;
        }
      }
    }

    // 1. 프론트윙 파손 + 타이어 마모 가속 경고 (우선순위 최고)
    if (!this.radioWingWarned && pSt.frontWingDamage >= 0.16) {
      this.radioWingWarned = true;
      this.pushTeamRadio(
        '프론트윙 파손 확인! 언더스티어와 타이어 마모가 빨라집니다 — 피트 수리를 권장합니다.',
        'urgent',
        5.0
      );
      return;
    }

    // 2. 타이어 절벽(<= 30%) 진입 경고
    if (!this.radioCliffWarned && pSt.tireLife <= 0.3) {
      this.radioCliffWarned = true;
      this.pushTeamRadio(
        '타이어 절벽(Tire Cliff) 진입! 그립이 급격히 떨어집니다 — 이번 랩 피트인을 권장합니다.',
        'urgent',
        5.0
      );
      return;
    }

    // 3. 그래블·잔디 이탈 직후 타이어 오염 경고
    if (
      pSt.tireDirt >= 0.45 &&
      (pSt.surface === 'asphalt' || pSt.surface === 'kerb') &&
      this.radioDirtCooldown <= 0
    ) {
      this.radioDirtCooldown = 18.0;
      this.pushTeamRadio(
        '타이어에 이물질이 묻었습니다. 2~3초간 그립이 떨어지니 코너 진입을 조심하세요.',
        'warn',
        3.8
      );
      return;
    }

    // 4. 고속 코너 더티 에어 지속 경고
    if (pSt.dirtyAir >= 0.35) {
      this.radioDirtyAirHoldTimer += dt;
      if (this.radioDirtyAirHoldTimer >= 3.2 && this.radioDirtyAirCooldown <= 0) {
        this.radioDirtyAirCooldown = 26.0;
        this.radioDirtyAirHoldTimer = 0;
        this.pushTeamRadio(
          '앞차 더티 에어가 강합니다. 코너에서 라인을 살짝 비켜 다운포스와 타이어를 관리하세요.',
          'info',
          4.2
        );
      }
    } else {
      this.radioDirtyAirHoldTimer = Math.max(0, this.radioDirtyAirHoldTimer - dt * 1.5);
    }
  }

  /** 옐로우 플래그가 발동된 섹터에서 정지/위험 차량이 아닌 정상 AI 차량을 추월하면 페널티를 부과한다. */
  private checkYellowFlagOvertakes(): void {
    if (!this.isMultiCarRace() || this.phase !== 'RACING') return;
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
          pSt.penaltySeconds += 3;
          this.yellowOvertakeCooldown = 7.0;
          this.pushAlert(
            `YELLOW FLAG OVERTAKE! +3.0s 페널티 (총 +${pSt.penaltySeconds}s)`,
            'penalty',
            3.0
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
      if (sa.retired && !sb.retired) return 1;
      if (!sa.retired && sb.retired) return -1;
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
    const pitRuleActive = this.isMultiCarRace() && this.raceLaps >= 2;
    const total = this.track.totalLength;
    const pitEntryWindowStart = total - 252;
    const totalRaceDist = this.raceLaps * total;
    for (const r of this.racers) {
      const st = r.physics.state;
      if (st.finished && st.finishTime !== null) {
        r.estimatedFinishSec = st.finishTime + st.penaltySeconds;
      } else {
        let extraPitSec = 0;
        if (pitRuleActive && !st.retired && r.pit.pitStopsCompleted < 1) {
          if (r.pit.stage !== 'NONE') {
            extraPitSec = r.pit.stage === 'EXITING' ? 4 : 11;
          } else {
            const curS = st.trackProgressT * total;
            if (st.lap >= this.raceLaps && curS > pitEntryWindowStart) {
              if (!r.pit.mandatoryPitPenaltyApplied) {
                r.pit.mandatoryPitPenaltyApplied = true;
                st.penaltySeconds += MANDATORY_PIT_PENALTY_SEC;
              }
            } else {
              // 잔여 랩에서 최소 1회 의무 피트스톱 수행 시 예상 손실 시간 반영
              extraPitSec = 21;
            }
          }
        }
        const remDist = Math.max(0, totalRaceDist - st.cumulativeDistance);
        const avgSpeed = Math.max(48, (st.cumulativeDistance / Math.max(1, this.raceElapsedSec)));
        r.estimatedFinishSec =
          this.raceElapsedSec + remDist / avgSpeed + extraPitSec + st.penaltySeconds;
      }
    }

    this.racers.sort((a, b) => {
      if (a.physics.state.retired && !b.physics.state.retired) return 1;
      if (!a.physics.state.retired && b.physics.state.retired) return -1;
      return (a.estimatedFinishSec ?? 0) - (b.estimatedFinishSec ?? 0);
    });
    const leaderTime = this.racers[0].estimatedFinishSec ?? this.raceElapsedSec;
    this.racers.forEach((r, idx) => {
      r.position = idx + 1;
      r.gapToLeaderSec = Math.max(0, (r.estimatedFinishSec ?? leaderTime) - leaderTime);
    });
  }

  /** 플레이어 차량 기준 좌우 ±7.5m, 전후 ±11.5m 이내 주변 차량의 상대 레이더 좌표를 산출한다. */
  private computeProximityBlips(): ProximityBlip[] {
    if (
      !this.isMultiCarRace() ||
      (this.phase !== 'RACING' && this.phase !== 'GRID_LIGHTS') ||
      this.player.pit.stage !== 'NONE'
    ) {
      return [];
    }
    const ps = this.player.physics.state;
    const fwdX = Math.sin(ps.yaw);
    const fwdZ = Math.cos(ps.yaw);
    const rightX = -Math.cos(ps.yaw);
    const rightZ = Math.sin(ps.yaw);

    const blips: ProximityBlip[] = [];
    for (let i = 0; i < this.racers.length; i++) {
      const r = this.racers[i];
      if (r.isPlayer) continue;
      const st = r.physics.state;
      const dx = st.x - ps.x;
      const dz = st.z - ps.z;
      if (Math.abs(dx) > 27 || Math.abs(dz) > 27) continue;

      const rightM = dx * rightX + dz * rightZ;
      const aheadM = dx * fwdX + dz * fwdZ;
      if (Math.abs(rightM) > 14.0 || aheadM > 20.0 || aheadM < -24.0) continue;

      const relYaw = Math.atan2(Math.sin(st.yaw - ps.yaw), Math.cos(st.yaw - ps.yaw));
      const isOverlap = Math.abs(aheadM) <= 5.4 && Math.abs(rightM) <= 4.2;
      const closeness = Math.max(0, Math.min(1, 1 - Math.hypot(rightM / 12.0, aheadM / 20.0)));

      blips.push({
        id: r.id,
        rightM,
        aheadM,
        relYaw,
        teamColor: r.team.colors.primary,
        isOverlap,
        closeness,
      });
    }

    blips.sort((a, b) => b.closeness - a.closeness);
    return blips;
  }

  public consumeSnapshot(): SessionSnapshot {
    const events = this.sfxEvents;
    this.sfxEvents = [];
    const ps = this.player.physics.state;
    const holdLastLap = ps.lapSummaryHoldTimer > 0 && ps.sectorTimes[0] === null;
    const teamPitCrewStates = this.teams.map(() => ({ approach01: 0, greenLight: false }));
    let pitCrewApproach01 = this.player.pit.crewApproach01;
    let pitCrewGreenLight = this.player.pit.greenLight;
    for (const r of this.racers) {
      const tIdx = r.pit.teamIndex;
      if (tIdx >= 0 && tIdx < teamPitCrewStates.length) {
        teamPitCrewStates[tIdx].approach01 = Math.max(
          teamPitCrewStates[tIdx].approach01,
          r.pit.crewApproach01
        );
        if (r.pit.greenLight) {
          teamPitCrewStates[tIdx].greenLight = true;
        }
      }
      if (r.pit.crewApproach01 > pitCrewApproach01) {
        pitCrewApproach01 = r.pit.crewApproach01;
      }
      if (r.pit.greenLight) {
        pitCrewGreenLight = true;
      }
    }

    return {
      mode: this.mode,
      phase: this.phase,
      difficulty: this.difficulty,
      raceLaps: this.raceLaps,
      qualiRound: this.qualiRound,
      playerCanAdvanceQuali: this.playerCanAdvanceQuali,
      lightsCount: this.lightsCount,
      jumpStartTriggered: this.jumpStartTriggered,
      jumpStartPenaltySec: this.jumpStartPenaltySec,
      penaltySlowdownRemainingSec: this.racerSlowdownTimers.get(this.player.id) ?? 0,
      raceElapsedSec: this.raceElapsedSec,
      sectorYellowFlags: [...this.sectorYellowFlags] as [boolean, boolean, boolean],
      playerBlueFlag: this.playerBlueFlag,
      alert: this.alert ? { ...this.alert } : null,
      teamRadio: this.teamRadio ? { ...this.teamRadio } : null,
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
      proximityBlips: this.computeProximityBlips(),
      pitCrewApproach01,
      pitCrewGreenLight,
      teamPitCrewStates,
      sfxEvents: events,
    };
  }
}
