import { AI_DIFFICULTY_PACE, AiDriver, type AiDifficulty, type AiNeighborInfo } from '../ai/AiDriver';
import { DEFAULT_DRIVING_ASSIST, type DrivingAssistLevel } from '../input/DrivingAssistConfig';
import type { ControlInput, QteDirection } from '../input/InputManager';
import { GuestInterpolator } from '../net/GuestInterpolator';
import type {
  DecodedCarPose,
  GuestStatePacket,
  HostBroadcastExtras,
  RaceMetaSnapshot,
  RaceStartPacket,
} from '../net/Protocol';
import { CarPhysics, type MachineTroubleKind, type TireCompound } from '../physics/CarPhysics';
import type { PodiumEntry } from '../render/PodiumCeremony';
import { TrackSpline } from '../track/TrackSpline';
import type { TeamDef, TeamDriverDef } from '../track/types';
import {
  computeAdaptivePitStrategy,
  type StrategyRacerInfo,
  type StrategyRivalPitEvent,
  type StrategyTriggerReason,
} from './PitStrategyAdvisor';
import {
  WEATHER_DRS_DISABLE_WETNESS,
  WeatherManager,
  type WeatherCondition,
  type WeatherEvent,
  type WeatherForecastSegment,
  type WeatherOutlook,
  type WeatherOutlookPhase,
  type WeatherPreset,
  type WeatherState,
} from './WeatherManager';
import {
  QUICK_RACE_TIRE_ALLOCATION,
  TireInventory,
  WEEKEND_TIRE_ALLOCATION,
  type CompoundStockSummary,
  type TireSetItem,
} from './TireInventory';

export type {
  CompoundStockSummary,
  PodiumEntry,
  StrategyTriggerReason,
  TireSetItem,
  WeatherCondition,
  WeatherForecastSegment,
  WeatherOutlook,
  WeatherOutlookPhase,
  WeatherPreset,
  WeatherState,
};
export { WEATHER_DRS_DISABLE_WETNESS };

export type GameMode = 'TIME_TRIAL' | 'QUICK_RACE' | 'FULL_RACE';

export type PitStopStage = 'NONE' | 'ENTERING' | 'STOPPING' | 'SERVICING' | 'EXITING';
export type PitTrafficHoldReason = 'NONE' | 'AHEAD_CAR' | 'DOUBLE_STACK' | 'RELEASE_TRAFFIC';
export type PitQteStage = 'NONE' | 'SEQUENCE' | 'TIMING' | 'DONE';
export type PitQteTimingResult = 'NONE' | 'PERFECT' | 'GOOD' | 'EARLY' | 'MISS';
export const MANDATORY_PIT_PENALTY_SEC = 25;

/** 각도를 [-PI, +PI] 범위로 정규화한다. */
function normalizeAngle(rad: number): number {
  let a = rad;
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

/** 2차원 3차 베지어 곡선의 위치 (s, lat)와 매개변수 t에 대한 도함수 (ds/dt, dlat/dt)를 계산한다. */
function evalCubicBezier2D(
  p0s: number,
  p0l: number,
  p1s: number,
  p1l: number,
  p2s: number,
  p2l: number,
  p3s: number,
  p3l: number,
  t: number
): { s: number; lat: number; dsDt: number; dLatDt: number } {
  const u = 1 - t;
  const u2 = u * u;
  const t2 = t * t;
  const s = u2 * u * p0s + 3 * u2 * t * p1s + 3 * u * t2 * p2s + t2 * t * p3s;
  const lat = u2 * u * p0l + 3 * u2 * t * p1l + 3 * u * t2 * p2l + t2 * t * p3l;
  const dsDt =
    3 * u2 * (p1s - p0s) + 6 * u * t * (p2s - p1s) + 3 * t2 * (p3s - p2s);
  const dLatDt =
    3 * u2 * (p1l - p0l) + 6 * u * t * (p2l - p1l) + 3 * t2 * (p3l - p2l);
  return { s, lat, dsDt, dLatDt };
}

/** 1차원 3차 에르미트(Cubic Hermite) 보간값과 매개변수 u(0..1)에 대한 도함수를 계산한다. */
function evalCubicHermite1D(
  p0: number,
  m0: number,
  p1: number,
  m1: number,
  u: number
): { value: number; deriv: number } {
  const t = Math.max(0, Math.min(1, u));
  const t2 = t * t;
  const t3 = t2 * t;
  const h00 = 2 * t3 - 3 * t2 + 1;
  const h10 = t3 - 2 * t2 + t;
  const h01 = -2 * t3 + 3 * t2;
  const h11 = t3 - t2;
  const dh00 = 6 * t2 - 6 * t;
  const dh10 = 3 * t2 - 4 * t + 1;
  const dh01 = -6 * t2 + 6 * t;
  const dh11 = 3 * t2 - 2 * t;
  return {
    value: h00 * p0 + h10 * m0 + h01 * p1 + h11 * m1,
    deriv: dh00 * p0 + dh10 * m0 + dh01 * p1 + dh11 * m1,
  };
}

/** C² 연속 5차 Smootherstep 보간 (6u⁵ - 15u⁴ + 10u³) */
function smootherstep01(u: number): number {
  const t = Math.max(0, Math.min(1, u));
  return t * t * t * (t * (t * 6 - 15) + 10);
}

/** C² Smootherstep의 1차 도함수 (30u²(1 - u)²) */
function smootherstepDeriv01(u: number): number {
  const t = Math.max(0, Math.min(1, u));
  const omt = 1 - t;
  return 30 * t * t * omt * omt;
}

/** 미예약 피트 진입 및 페널티 정차 소화 시 발동하는 2단계 QTE 상태 */
export interface PitQteState {
  active: boolean;
  stage: PitQteStage;
  reason: 'NONE' | 'UNSCHEDULED' | 'PENALTY' | 'BOTH';
  difficultyTier: 1 | 2 | 3;
  sequence: QteDirection[];
  seqIndex: number;
  seqCompleted: boolean;
  seqMistakes: number;
  seqLockoutTimer: number;
  timingCursor01: number;
  timingSpeed: number;
  greenStart01: number;
  greenEnd01: number;
  perfectStart01: number;
  perfectEnd01: number;
  timingResult: PitQteTimingResult;
  feedbackText: string;
  feedbackTone: 'neutral' | 'good' | 'perfect' | 'bad';
  feedbackTimer: number;
  workTimeDeltaSec: number;
}

function createInitialPitQteState(): PitQteState {
  return {
    active: false,
    stage: 'NONE',
    reason: 'NONE',
    difficultyTier: 1,
    sequence: [],
    seqIndex: 0,
    seqCompleted: false,
    seqMistakes: 0,
    seqLockoutTimer: 0,
    timingCursor01: 0,
    timingSpeed: 0.78,
    greenStart01: 0.59,
    greenEnd01: 0.85,
    perfectStart01: 0.67,
    perfectEnd01: 0.77,
    timingResult: 'NONE',
    feedbackText: '',
    feedbackTone: 'neutral',
    feedbackTimer: 0,
    workTimeDeltaSec: 0,
  };
}

/** 각 차량의 피트스톱 예약·진행·팀 피트박스·트래픽 대기·3D 애니메이션 상태 */
export interface RacerPitState {
  stage: PitStopStage;
  requested: boolean;
  nextCompound: TireCompound;
  teamIndex: number;
  pitBoxS: number;
  entryStartS: number;
  entryStartLat: number;
  /** 피트 진입 순간 캡처한 차량의 트랙 대비 횡방향 진입 기울기 (dLat/ds) */
  entryStartSlope: number;
  /** 피트박스 턴인 시작 시점의 횡위치 및 개시 여부 */
  turnInStartLat: number;
  turnInStarted: boolean;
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
  /** 피트 예약 없이 진입한 미예약(Unscheduled) 피트 여부 */
  unscheduled: boolean;
  /** 미예약 피트 진입 시 팀원 지각 출동 추가 지연 시간(초) */
  crewDelaySec: number;
  /** 개러지 -> 피트박스 대기 위치로 달려나오는 진행도 (0=개러지 내부, 1=출동 완료) */
  crewScramble01: number;
  /** 이번 피트 정차로 소화 중인 누적 시간 페널티(초) */
  servedPenaltySec: number;
  /** 페널티 소화 완료 후 state.penaltySeconds 차감 적용 여부 */
  penaltyApplied: boolean;
  /** 타이어 교체 개시 전 사전 대기(페널티 소화 + 미예약 지각) 총 시간(초) */
  preWorkDuration: number;
  /** 2단계 피트 QTE 상태 */
  qte: PitQteState;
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
    entryStartSlope: 0,
    turnInStartLat: 0,
    turnInStarted: false,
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
    unscheduled: false,
    crewDelaySec: 0,
    crewScramble01: 1,
    servedPenaltySec: 0,
    penaltyApplied: false,
    preWorkDuration: 0,
    qte: createInitialPitQteState(),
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
  | 'POST_RACE_SPECTATE'
  | 'PODIUM'
  | 'RACE_RESULTS';

export interface RaceRacer {
  id: string;
  isPlayer: boolean;
  /** 방장 권위 멀티플레이에서 원격 게스트가 조종하는 차량 여부 */
  isRemotePlayer?: boolean;
  /** 원격 게스트의 WebRTC Peer ID / Client ID */
  remotePeerId?: string;
  /** 멀티플레이 대기실에서 참가자가 선택한 시작 타이어 컴파운드 */
  preferredStartCompound?: TireCompound;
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
  garageBaySlot: 0 | 1;
  qualiOnTrack?: boolean;
  qualiRunStage?: QualiRunStage;
  /** 시간제 퀄리파잉 중 실제 CarPhysics+AiDriver 물리로 전환되어 주행 중인지 여부 */
  qualiPhysicsActive?: boolean;
  /** 시간제 퀄리파잉 중 개러지·피트레인 출입차 구간 주행 여부 (트랙 본선 충돌 제외 및 맵 피트 표시) */
  qualiInPitExit?: boolean;
  /** DNF(리타이어) 후 마샬 철수 완료 여부 (true 시 트랙·미니맵·옐로우 플래그에서 제외) */
  retiredCleared?: boolean;
}

export type QualiMode = 'ONESHOT' | 'TIMED';
export type QualiSubPhase = 'GARAGE' | 'PIT_OUT' | 'ON_TRACK' | 'PIT_IN' | 'CHECKERED';
export type QualiRunStage = 'GARAGE' | 'OUT_LAP' | 'FLYING_LAP' | 'IN_LAP';

/** 풀 레이스 시간제 퀄리파잉 진행 상태 */
export interface QualiSessionState {
  mode: QualiMode;
  round: 0 | 1 | 2 | 3;
  subPhase: QualiSubPhase;
  runStage: QualiRunStage;
  timeRemainingSec: number;
  totalDurationSec: number;
  timeScale: 1 | 5 | 15;
  trackEvolution01: number;
  carsOnTrackCount: number;
  bestLapSec: number | null;
  lastLapSec: number | null;
  fittedTireSetId: string | null;
  /** 개러지 출차 원테이크 진행도 (0=개러지 대기, 0~1=개러지->패스트레인 진출, 1=패스트레인 합류 완료) */
  garageExitProgress: number;
  /** 개러지 복귀 역방향 원테이크 진행도 (0=일반 주행/진입, 0~1=피트박스 정차->개러지 푸시백 입차) */
  garageReturnProgress: number;
}

type AiQualiStage =
  | 'GARAGE'
  | 'PIT_OUT_GARAGE'
  | 'PIT_OUT_LANE'
  | 'OUT_LAP'
  | 'FLYING_LAP'
  | 'IN_LAP'
  | 'PIT_IN_LANE'
  | 'PIT_IN_BOX_HOLD'
  | 'PIT_IN_GARAGE';

interface AiQualiState {
  stage: AiQualiStage;
  launchTimes: number[];
  nextLaunchIdx: number;
  compound: TireCompound;
  pitTimer: number;
  pitSPos: number;
  pitLat: number;
  pitSpeed: number;
  pitEntryStartS: number;
  pitEntryStartLat: number;
  pitEntrySlope: number;
  turnInStarted: boolean;
  turnInStartLat: number;
  /** S/F 통과 직후부터 실제 FLYING_LAP 주행을 시작했는지 여부 (부분 랩 오기록 차단) */
  lapStartedFromSF: boolean;
  flyingLapStartCum: number;
}

export interface RaceControlAlert {
  text: string;
  tone: 'info' | 'warn' | 'penalty' | 'drs';
  ttl: number;
}

export type RadioPriority = 1 | 2 | 3 | 4;
export type RadioCategory =
  | 'user_ack'
  | 'strategy'
  | 'mandatory_pit'
  | 'weather'
  | 'damage'
  | 'tire'
  | 'telemetry';

export interface TeamRadioMessage {
  speaker: string;
  text: string;
  tone: 'info' | 'warn' | 'urgent';
  ttl: number;
  priority: RadioPriority;
}

interface QueuedRadioMessage {
  text: string;
  tone: TeamRadioMessage['tone'];
  ttl: number;
  priority: RadioPriority;
  category: RadioCategory;
  maxWaitSec: number;
}

export interface PitStrategyOption {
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

export interface PitStrategyState {
  options: [PitStrategyOption, PitStrategyOption] | null;
  selectedId: 1 | 2 | null;
  manualOverride: boolean;
  customTireOverride: boolean;
  triggerReason: StrategyTriggerReason;
  contextSummary: string;
  /** 현재 장착 타이어의 예상 절벽(30%) 도달 랩 */
  predictedCliffLap: number | null;
}

export type RaceSfxEvent =
  | { type: 'light_beep'; isGo: boolean }
  | { type: 'drs_chime'; open: boolean }
  | { type: 'collision'; intensity: number }
  | { type: 'wheel_gun' }
  | { type: 'radio_beep'; text?: string; tone?: TeamRadioMessage['tone'] }
  | { type: 'qte_feedback'; result: 'hit' | 'perfect' | 'good' | 'bad' }
  | { type: 'podium_fanfare' };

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
  pitStrategy: PitStrategyState;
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
  teamPitCrewStates: Array<{ approach01: number; greenLight: boolean; scrambling01: number }>;
  weather: WeatherState;
  spectateRacerId: string | null;
  finishedCount: number;
  activeRacersCount: number;
  podiumEntries: PodiumEntry[];
  qualiState: QualiSessionState;
  weekendTires: TireSetItem[];
  weekendTireSummary: Record<TireCompound, CompoundStockSummary> | null;
  /** 멀티플레이 퀄리파잉 전원 동의 스킵 투표 현황 */
  qualiSkipVoteCount: number;
  qualiSkipRequired: number;
  playerVotedQualiSkip: boolean;
  /** 고스트 모드 활성 여부 (true면 차량 간 충돌 OFF 및 AI 반투명 표시) */
  ghostMode: boolean;
  sfxEvents: RaceSfxEvent[];
}

function isWetTire(c: TireCompound): boolean {
  return c === 'intermediate' || c === 'wet';
}

function getTireCategory(c: TireCompound): 'slick' | 'inter' | 'wet' {
  if (c === 'wet') return 'wet';
  if (c === 'intermediate') return 'inter';
  return 'slick';
}

function getOptimalTireCategory(wetness: number): 'slick' | 'inter' | 'wet' {
  if (wetness >= 0.66) return 'wet';
  if (wetness >= 0.22) return 'inter';
  return 'slick';
}

const DELTA_BINS = 200;

export class RaceSessionManager {
  private track: TrackSpline;
  private readonly teams: TeamDef[];

  public mode: GameMode = 'TIME_TRIAL';
  public phase: SessionPhase = 'IDLE';
  public difficulty: AiDifficulty = 'normal';
  public raceLaps = 21;
  public weatherPreset: WeatherPreset = 'dry';
  public ghostMode = false;
  private weatherManager = new WeatherManager();
  /** 풀 레이스 녹아웃 퀄리파잉 라운드 (0 = 원샷, 1 = Q1, 2 = Q2, 3 = Q3) */
  public qualiRound: 0 | 1 | 2 | 3 = 0;
  private playerCanAdvanceQuali = false;
  private playerStartCompound: TireCompound = 'medium';
  private tireInventory = new TireInventory();
  private qualiState: QualiSessionState = {
    mode: 'ONESHOT',
    round: 0,
    subPhase: 'ON_TRACK',
    runStage: 'FLYING_LAP',
    timeRemainingSec: 0,
    totalDurationSec: 0,
    timeScale: 1,
    trackEvolution01: 0,
    carsOnTrackCount: 0,
    bestLapSec: null,
    lastLapSec: null,
    fittedTireSetId: null,
    garageExitProgress: 0,
    garageReturnProgress: 0,
  };
  private qualiElapsedSec = 0;
  private qualiPostCheckeredTimer = 0;
  private qualiPitSubStage:
    | 'GARAGE_EXIT'
    | 'EXITING'
    | 'ENTERING'
    | 'TO_BOX_STOP'
    | 'BOX_STOP_HOLD'
    | 'PUSH_TO_GARAGE' = 'GARAGE_EXIT';
  private qualiPitTimer = 0;
  private qualiPitSPos = 0;
  private qualiPitLat = 0;
  private qualiPitEntryStartS = -252;
  private qualiPitEntryStartLat = 0;
  private qualiPitEntrySlope = 0;
  private qualiPitSpeed = 0;
  private aiQualiStates = new Map<string, AiQualiState>();
  private playerBlueFlag = false;
  private playerDnfFinishTimer = 0;

  public racers: RaceRacer[] = [];
  public player!: RaceRacer;
  private isMultiplayerSession = false;
  /** 멀티플레이 고정 슬롯 순서 (순위 정렬 시에도 포즈 패킷 1:1 매핑을 유지) */
  private netSlotOrder: string[] = [];
  private netRacerById = new Map<string, RaceRacer>();
  /** 하이브리드 멀티플레이 시 방장↔게스트 세션 구분 시퀀스 및 원격 상태 추적 */
  private isGuestClient = false;
  private netSessionSeq = 0;
  private appliedGuestSessionSeq = -1;
  private guestSimTimeMs = 0;
  private remoteInterpolators = new Map<string, GuestInterpolator>();
  private lastAppliedRemoteSeq = new Map<string, number>();
  private qualiSkipVoteIds = new Set<string>();
  /** 멀티플레이 게스트 모드에서 방장 메타 스냅샷으로 덮어쓰는 전역 세션 상태 */
  private netGuestWeatherOverride: WeatherState | null = null;
  private netGuestTeamPitCrewStates: Array<{
    approach01: number;
    greenLight: boolean;
    scrambling01: number;
  }> | null = null;
  private netGuestPodiumEntries: PodiumEntry[] | null = null;
  private netGuestQualiSkipVoteIds: string[] = [];
  private netGuestQualiSkipRequired = 1;

  private resetMultiplayerState(): void {
    this.isMultiplayerSession = false;
    this.isGuestClient = false;
    this.netSessionSeq = 0;
    this.appliedGuestSessionSeq = -1;
    this.guestSimTimeMs = 0;
    this.remoteInterpolators.clear();
    this.netSlotOrder = [];
    this.netRacerById.clear();
    this.lastAppliedRemoteSeq.clear();
    this.qualiSkipVoteIds.clear();
    this.netGuestWeatherOverride = null;
    this.netGuestTeamPitCrewStates = null;
    this.netGuestPodiumEntries = null;
    this.netGuestQualiSkipVoteIds = [];
    this.netGuestQualiSkipRequired = 1;
  }

  /** 게스트 환경에서는 방장 메타의 날씨/예보 스냅샷을 우선 반환한다. */
  private getActiveWeatherState(): WeatherState {
    return this.netGuestWeatherOverride ?? this.weatherManager.getState();
  }

  /** 현재 멀티플레이 세션 전환 시퀀스를 반환한다 (이전 페이즈/재시작 지연 패킷 필터링용). */
  public getNetSessionSeq(): number {
    return this.netSessionSeq;
  }

  /** 현재 퀄리파잉 로컬 서브 페이즈(GARAGE/PIT_OUT/ON_TRACK 등)를 반환한다. */
  public getQualiSubPhase(): QualiSubPhase {
    return this.qualiState.subPhase;
  }

  /** 게스트 전용: 방장으로부터 전달받은 개인/투표 알림을 즉시 표시한다. */
  public pushExternalAlert(alert: RaceControlAlert): void {
    this.alert = { ...alert };
  }

  private lightsTimer = 0;
  private lightsHoldDuration = 1.0;
  public lightsCount = 0;
  public jumpStartTriggered = false;
  public raceElapsedSec = 0;
  public sectorYellowFlags: [boolean, boolean, boolean] = [false, false, false];
  private yellowPolicy: YellowFlagPolicy = { ...QUICK_RACE_YELLOW_POLICY };
  private slowHazardTimers = new Map<string, number>();
  private offTrackHazardTimers = new Map<string, number>();
  private retiredClearTimers = new Map<string, number>();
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
  private prevPlayerTroubleKind: MachineTroubleKind = 'none';
  private pitStrategy: PitStrategyState = {
    options: null,
    selectedId: null,
    manualOverride: false,
    customTireOverride: false,
    triggerReason: 'initial',
    contextSummary: '',
    predictedCliffLap: null,
  };
  private strategyInitialProposed = false;
  private strategyUrgentProposed = false;
  private strategyAutoRequestedLap = -1;
  private strategyWeatherBucket: 'dry' | 'inter' | 'wet' = 'dry';
  private strategyReevalCooldown = 0;
  private lastStrategyPosTier: 'front' | 'mid' | 'back' = 'mid';
  private lastForecastAlertedKey = '';
  /** 실측 타이어 마모율 추적을 위한 주행 거리·수명 기준점 및 쿨다운 */
  private playerWearAnchorDist = 0;
  private playerWearAnchorLife = 1.0;
  private playerObservedWearPerLap: number | null = null;
  private rivalPitReactCooldown = 0;
  private radioAquaCooldown = 0;
  private radioWetOverheatCooldown = 0;
  private radioQueue: QueuedRadioMessage[] = [];
  private radioGapTimer = 0;
  private aiWetCrossoverBias = new Map<string, number>();
  private playerCooldownAi: AiDriver | null = null;
  private spectateRacerId: string | null = null;
  private postRaceAllFinishedTimer = 0;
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
  private prevFocusDrsOpen = false;
  private testUnscheduledDelaySec: number | null = null;
  private testQteSequenceOverride: QteDirection[] | null = null;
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
    for (const interp of this.remoteInterpolators.values()) {
      interp.setTrack(track);
    }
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

  /** 테스트용 미예약 피트 진입 시 팀원 출동 지연 시간(초)을 고정한다(null 시 랜덤 2.5~6.0초). */
  public setUnscheduledPitDelayOverrideForTest(delaySec: number | null): void {
    this.testUnscheduledDelaySec = delaySec;
  }

  /** 테스트용 피트 QTE 1단계 방향키 시퀀스를 고정한다(null 시 랜덤 생성). */
  public setPitQteSequenceOverrideForTest(seq: QteDirection[] | null): void {
    this.testQteSequenceOverride = seq ? [...seq] : null;
  }

  /** 현재 오디오(엔진/노면/충돌/휠건/DRS) 포커스를 맞출 차량 ID를 반환한다(관전 중에는 관전 대상). */
  private getAudioFocusRacerId(): string {
    if (this.phase === 'POST_RACE_SPECTATE' && this.spectateRacerId) {
      return this.spectateRacerId;
    }
    return this.player.id;
  }

  /** 옐로우 플래그 상태 및 위험 차량·리타이어 철수 누적 타이머를 초기화한다. */
  private resetYellowFlagState(): void {
    this.sectorYellowFlags = [false, false, false];
    this.sectorYellowHoldTimers = [0, 0, 0];
    this.slowHazardTimers.clear();
    this.offTrackHazardTimers.clear();
    this.retiredClearTimers.clear();
    this.racerIsHazard.clear();
    this.activeHazardT = [];
    for (const r of this.racers) {
      r.retiredCleared = false;
    }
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
    this.prevPlayerTroubleKind = 'none';
    this.pitStrategy = {
      options: null,
      selectedId: null,
      manualOverride: false,
      customTireOverride: false,
      triggerReason: 'initial',
      contextSummary: '',
      predictedCliffLap: null,
    };
    this.strategyInitialProposed = false;
    this.strategyUrgentProposed = false;
    this.strategyAutoRequestedLap = -1;
    this.strategyReevalCooldown = 0;
    this.lastStrategyPosTier = 'mid';
    this.lastForecastAlertedKey = '';
    this.playerWearAnchorDist = 0;
    this.playerWearAnchorLife = 1.0;
    this.playerObservedWearPerLap = null;
    this.rivalPitReactCooldown = 0;
    this.radioAquaCooldown = 0;
    this.radioWetOverheatCooldown = 0;
    this.radioQueue = [];
    this.radioGapTimer = 0;
    this.spectateRacerId = null;
    this.postRaceAllFinishedTimer = 0;
  }

  /** 현재 송출 중인 라디오 상태에 팀 라디오 메시지를 즉시 반영하고 오디오 이벤트를 발행한다. */
  private emitTeamRadioNow(
    text: string,
    tone: TeamRadioMessage['tone'],
    ttl: number,
    priority: RadioPriority
  ): void {
    const speaker = `${this.player?.team?.shortName ?? 'RACE'} ENGINEER`;
    this.teamRadio = { speaker, text, tone, ttl, priority };
    this.sfxEvents.push({ type: 'radio_beep', text, tone });
  }

  /**
   * 우선순위(1=LOW, 2=NORMAL, 3=HIGH, 4=CRITICAL)에 따라 팀 라디오를 송출·대기·폐기한다.
   * - LOW(1) 메시지는 다른 무전 송출/대기 중이면 즉시 폐기한다.
   * - CRITICAL(4) 메시지는 더 낮은 우선순위 무전이나 사용자 응답을 즉시 인터럽트한다.
   * - 동일 카테고리 대기 메시지는 최신 내용으로 교체해 중복 무전을 방지한다.
   */
  private pushTeamRadio(
    text: string,
    tone: TeamRadioMessage['tone'] = 'info',
    ttl = 4.5,
    priority: RadioPriority = 2,
    category: RadioCategory = 'telemetry'
  ): void {
    if (this.teamRadio === null && this.radioGapTimer <= 0) {
      this.emitTeamRadioNow(text, tone, ttl, priority);
      return;
    }

    if (priority === 1) {
      return;
    }

    if (
      this.teamRadio !== null &&
      (priority > this.teamRadio.priority || (priority === 4 && category === 'user_ack'))
    ) {
      this.radioGapTimer = 0;
      this.emitTeamRadioNow(text, tone, ttl, priority);
      return;
    }

    const maxWaitSec = priority === 4 ? 18 : priority === 3 ? 14 : 8;
    const existingIdx = this.radioQueue.findIndex((item) => item.category === category);
    if (existingIdx >= 0) {
      if (this.radioQueue[existingIdx].priority <= priority) {
        this.radioQueue[existingIdx] = {
          text,
          tone,
          ttl,
          priority,
          category,
          maxWaitSec,
        };
      }
    } else {
      this.radioQueue.push({
        text,
        tone,
        ttl,
        priority,
        category,
        maxWaitSec,
      });
    }

    this.radioQueue.sort((a, b) => b.priority - a.priority);
    if (this.radioQueue.length > 3) {
      this.radioQueue.length = 3;
    }
  }

  /** 회귀 테스트용으로 지정한 우선순위·카테고리의 팀 라디오 메시지를 주입한다. */
  public pushRadioForTest(
    text: string,
    tone: TeamRadioMessage['tone'],
    ttl: number,
    priority: RadioPriority,
    category: RadioCategory = 'telemetry'
  ): void {
    this.pushTeamRadio(text, tone, ttl, priority, category);
  }

  /** 서킷 풀 레이스 랩 수 대비 현재 랩 수 비율과 모드(퀵/풀)에 맞춘 타이어 마모 배율을 산출한다. */
  public getSessionTireWearScale(): number {
    const baseFullLaps = Math.max(10, this.track.definition.fullLaps);
    const lapRatio = baseFullLaps / Math.max(2, this.raceLaps);
    const modeMult = this.mode === 'FULL_RACE' ? 1.0 : 1.25;
    return Math.max(0.65, Math.min(7.5, 0.65 * lapRatio * modeMult));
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

  /** 퀵·풀 레이스 중 플레이어의 피트인 예약(BOX THIS LAP)을 수동으로 토글한다. */
  public togglePlayerPitRequest(): boolean {
    if (!this.isMultiCarRace() || this.phase !== 'RACING') return false;
    if (this.player.pit.stage !== 'NONE' || this.player.physics.state.retired) return false;
    this.player.pit.requested = !this.player.pit.requested;
    if (this.pitStrategy.options) {
      this.pitStrategy.manualOverride = true;
    }
    this.pushAlert(
      this.player.pit.requested
        ? `BOX THIS LAP · 수동 피트인 예약 완료 (교체 타이어: ${this.player.pit.nextCompound.toUpperCase()})`
        : 'STAY OUT · 피트인 예약 취소',
      'info',
      2.6
    );
    this.pushTeamRadio(
      this.player.pit.requested
        ? `카피, 박스 디스 랩! 피트 크루가 ${this.player.pit.nextCompound.toUpperCase()} 타이어를 준비합니다.`
        : '카피, 스테이 아웃. 트랙 위에서 페이스 유지하세요.',
      'info',
      3.8,
      4,
      'user_ack'
    );
    return this.player.pit.requested;
  }

  /** 팀에서 제안한 두 가지 피트 전략(Plan A: 1번 / Plan B: 2번) 중 하나를 선택한다. */
  public selectPlayerStrategy(choice: 1 | 2): boolean {
    if (!this.isMultiCarRace() || this.phase !== 'RACING') return false;
    if (!this.pitStrategy.options || this.player.physics.state.retired) return false;
    if (this.player.pit.stage !== 'NONE') return false;

    const opt = this.pitStrategy.options[choice - 1];
    if (!opt) return false;

    this.pitStrategy.selectedId = choice;
    this.pitStrategy.manualOverride = false;
    this.pitStrategy.customTireOverride = false;
    let targetCompound = opt.compound;
    if (
      this.isMultiCarRace() &&
      this.tireInventory.hasAnyAvailableForPit() &&
      !this.tireInventory.hasAvailableForPit(targetCompound)
    ) {
      const order: TireCompound[] = ['medium', 'hard', 'soft', 'intermediate', 'wet'];
      const avail = order.find((c) => this.tireInventory.hasAvailableForPit(c));
      if (avail) targetCompound = avail;
    }
    this.player.pit.nextCompound = targetCompound;

    const curLap = this.player.physics.state.lap;
    if (curLap >= opt.targetLap) {
      this.player.pit.requested = true;
      this.strategyAutoRequestedLap = curLap;
      this.pushAlert(
        `${opt.code} 선택 · 이번 랩(${curLap}L) 피트인 (${targetCompound.toUpperCase()})`,
        'info',
        3.0
      );
      this.pushTeamRadio(
        `카피, ${opt.code} 확정! 이번 랩 박스! ${targetCompound.toUpperCase()} 타이어로 교체합니다.`,
        'info',
        4.2,
        4,
        'user_ack'
      );
    } else {
      this.player.pit.requested = false;
      this.strategyAutoRequestedLap = -1;
      this.pushAlert(
        `${opt.code} 선택 · ${opt.targetLap}랩 피트 예정 (${targetCompound.toUpperCase()})`,
        'info',
        2.8
      );
      this.pushTeamRadio(
        `카피, ${opt.code} 확정! ${opt.targetLap}랩에 ${targetCompound.toUpperCase()} 타이어로 피트인합니다.`,
        'info',
        4.2,
        4,
        'user_ack'
      );
    }
    return true;
  }

  /** 퀵·풀 레이스 다음 피트스톱에서 장착할 타이어 컴파운드를 변경한다. */
  public setPlayerNextCompound(compound: TireCompound): void {
    if (!this.player) return;
    if (
      this.isMultiCarRace() &&
      this.phase === 'RACING' &&
      this.tireInventory.hasAnyAvailableForPit() &&
      !this.tireInventory.hasAvailableForPit(compound)
    ) {
      this.pushAlert(
        `${compound.toUpperCase()} 타이어 잔여 세트가 없습니다! 보유 중인 컴파운드를 선택하세요.`,
        'warn',
        2.4
      );
      return;
    }
    this.player.pit.nextCompound = compound;
    if (this.pitStrategy.selectedId !== null) {
      this.pitStrategy.customTireOverride = true;
    }
    if (this.isMultiCarRace() && this.phase === 'RACING') {
      this.pushAlert(`다음 피트 교체 타이어 선택: ${compound.toUpperCase()}`, 'info', 2.0);
    }
  }

  /** 다음 피트스톱 타이어 컴파운드를 S -> M -> H -> I -> W 순으로 순환 선택한다(소진 컴파운드 자동 건너뛰기). */
  public cyclePlayerNextCompound(): TireCompound {
    const order: TireCompound[] = ['soft', 'medium', 'hard', 'intermediate', 'wet'];
    const cur = this.player?.pit.nextCompound ?? 'medium';
    const curIdx = order.indexOf(cur);
    let chosen = order[(curIdx + 1) % order.length];
    if (
      this.isMultiCarRace() &&
      this.phase === 'RACING' &&
      this.tireInventory.hasAnyAvailableForPit()
    ) {
      for (let step = 1; step <= order.length; step++) {
        const cand = order[(curIdx + step) % order.length];
        if (this.tireInventory.hasAvailableForPit(cand)) {
          chosen = cand;
          break;
        }
      }
    }
    this.setPlayerNextCompound(chosen);
    return chosen;
  }

  /** 풀 레이스 시간제 퀄리파잉 개러지 대기 중 주말 타이어 세트(새/중고)를 선택·장착한다. */
  public selectPlayerQualiTireSet(setId: string): boolean {
    if (
      this.mode !== 'FULL_RACE' ||
      this.phase !== 'QUALIFYING' ||
      this.qualiState.mode !== 'TIMED' ||
      this.qualiState.subPhase !== 'GARAGE'
    ) {
      return false;
    }
    const equipped = this.tireInventory.equipSet(setId, false);
    if (!equipped) return false;
    this.player.physics.setTireSet(equipped.compound, equipped.life);
    this.qualiState.fittedTireSetId = equipped.id;
    const lifePct = Math.round(equipped.life * 100);
    this.pushAlert(
      `타이어 장착: ${equipped.label} ${equipped.compound.toUpperCase()} (${equipped.used ? `중고 ${lifePct}%` : '새 타이어 100%'})`,
      'info',
      2.2
    );
    return true;
  }

  /** 풀 레이스 시간제 퀄리파잉 개러지 대기 중 시뮬레이션 배속(x1 / x5 / x15)을 설정한다(멀티플레이는 x1 고정). */
  public setQualiTimeScale(scale: 1 | 5 | 15): void {
    if (this.isMultiplayerSession) {
      this.qualiState.timeScale = 1;
      return;
    }
    if (
      this.mode !== 'FULL_RACE' ||
      this.phase !== 'QUALIFYING' ||
      this.qualiState.mode !== 'TIMED' ||
      this.qualiState.subPhase !== 'GARAGE'
    ) {
      return;
    }
    this.qualiState.timeScale = scale;
  }

  /** 멀티플레이 퀄리파잉 중 생존 인간 참가자의 스킵 동의 투표를 토글하고 전원 동의 시 즉시 스킵한다. */
  public toggleQualiSkipVote(racerId: string): { agreed: number; required: number; triggered: boolean } {
    if (this.phase !== 'QUALIFYING') {
      return { agreed: 0, required: 1, triggered: false };
    }
    if (!this.isMultiplayerSession) {
      this.skipQualifying();
      return { agreed: 1, required: 1, triggered: true };
    }
    const activeHumans = this.racers.filter(
      (r) => (r.isPlayer || r.isRemotePlayer) && r.qualiEliminatedRound === 0
    );
    const required = Math.max(1, activeHumans.length);
    const voter = activeHumans.find((r) => r.id === racerId);
    if (!voter) {
      return { agreed: this.qualiSkipVoteIds.size, required, triggered: false };
    }
    if (this.qualiSkipVoteIds.has(racerId)) {
      this.qualiSkipVoteIds.delete(racerId);
    } else {
      this.qualiSkipVoteIds.add(racerId);
    }

    const activeIds = new Set(activeHumans.map((r) => r.id));
    for (const id of [...this.qualiSkipVoteIds]) {
      if (!activeIds.has(id)) this.qualiSkipVoteIds.delete(id);
    }

    const agreed = this.qualiSkipVoteIds.size;
    if (agreed >= required) {
      this.qualiSkipVoteIds.clear();
      this.skipQualifying();
      return { agreed, required, triggered: true };
    }

    this.pushAlert(
      `${voter.driver.code} 퀄리 스킵 동의 (${agreed}/${required}) · 전원 동의 시 즉시 스킵`,
      'info',
      2.6
    );
    return { agreed, required, triggered: false };
  }

  /** 멀티플레이 ESC 전원 동의 재시작 시 현재 퀄리파잉 라운드를 처음부터 다시 시작한다. */
  public restartCurrentQualifying(): void {
    if (!this.isMultiCarRace()) return;
    this.startQualifyingRound();
  }

  /** 방장 브로드캐스트용 세션 시퀀스 및 퀄리 스킵 투표 현황을 수집한다. */
  public getHostBroadcastExtras(): HostBroadcastExtras {
    const activeHumans = this.racers.filter(
      (r) => (r.isPlayer || r.isRemotePlayer) && r.qualiEliminatedRound === 0
    );
    return {
      sessionSeq: this.netSessionSeq,
      qualiSkipVoteIds: Array.from(this.qualiSkipVoteIds),
      qualiSkipRequired: Math.max(1, activeHumans.length),
    };
  }

  /** 풀 레이스 시간제 퀄리파잉 중 개러지 내부에서 피트레인을 거쳐 트랙으로 직접 출차한다. */
  public launchPlayerFromGarage(): boolean {
    if (
      this.player.qualiEliminatedRound > 0 ||
      this.mode !== 'FULL_RACE' ||
      this.phase !== 'QUALIFYING' ||
      this.qualiState.mode !== 'TIMED' ||
      this.qualiState.subPhase !== 'GARAGE' ||
      this.qualiState.timeRemainingSec <= 2
    ) {
      return false;
    }
    const fitted = this.tireInventory.getFittedSet();
    if (fitted) {
      this.tireInventory.equipSet(fitted.id, true);
      this.qualiState.fittedTireSetId = fitted.id;
    }
    const pitSign = this.track.getPitSideSign();
    const gPose = this.getTeamGaragePose(this.player.pit.teamIndex, this.player.garageBaySlot);
    this.qualiState.subPhase = 'PIT_OUT';
    this.qualiState.runStage = 'OUT_LAP';
    this.qualiState.timeScale = 1;
    this.qualiState.garageExitProgress = 0;
    this.qualiState.garageReturnProgress = 0;
    this.qualiPitSubStage = 'GARAGE_EXIT';
    this.qualiPitTimer = 0;
    this.qualiPitSPos = gPose.bayS;
    this.qualiPitLat = pitSign * (gPose.pitEdgeW + 19.4);
    this.qualiPitSpeed = 0;
    this.player.qualiOnTrack = false;
    this.player.qualiInPitExit = true;
    this.player.qualiRunStage = 'OUT_LAP';
    this.pushAlert('PIT EXIT · 개러지에서 피트레인으로 직접 출차합니다 (80 km/h 리미터)', 'info', 2.8);
    return true;
  }

  /** 회귀 테스트용으로 현재 세션의 날씨와 노면 젖음도를 수동 설정하고 전환 이벤트를 즉시 처리한다. */
  public setWeatherForTest(
    condition: WeatherCondition,
    trackWetness: number,
    rainIntensity?: number
  ): void {
    const events = this.weatherManager.setManualStateForTest(condition, trackWetness, rainIntensity);
    this.handleWeatherEvents(events);
  }

  /** 회귀 테스트용으로 현재 날씨와 후속 기상 타임라인(다단계 예보)을 수동 설정한다. */
  public setWeatherForecastForTest(
    condition: WeatherCondition,
    trackWetness: number,
    upcoming: Array<{ condition: WeatherCondition; afterSec: number; durationSec?: number }>,
    rainIntensity?: number
  ): void {
    const events = this.weatherManager.setManualForecastForTest(
      condition,
      trackWetness,
      upcoming,
      rainIntensity
    );
    this.handleWeatherEvents(events);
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

  public setupTimeTrial(
    playerTeam: TeamDef,
    playerDriver: TeamDriverDef,
    weatherPreset: WeatherPreset = 'dry',
    startCompound?: TireCompound
  ): void {
    this.mode = 'TIME_TRIAL';
    this.phase = 'RACING';
    this.ghostMode = false;
    this.qualiRound = 0;
    this.playerCanAdvanceQuali = false;
    this.playerBlueFlag = false;
    this.playerDnfFinishTimer = 0;
    this.lightsCount = 0;
    this.playerInitialGridCum = 0;
    this.raceElapsedSec = 0;
    this.weatherPreset = weatherPreset;
    this.weatherManager.reset(
      weatherPreset,
      Math.max(180, this.getReferenceLapSec() * 3),
      this.track.definition.environmentTheme
    );
    const initWet = this.weatherManager.getState().trackWetness;
    const initTtTire: TireCompound =
      startCompound ?? (initWet >= 0.65 ? 'wet' : initWet >= 0.22 ? 'intermediate' : 'medium');
    this.strategyWeatherBucket = getOptimalTireCategory(initWet) === 'slick' ? 'dry' : getOptimalTireCategory(initWet) as 'inter' | 'wet';
    this.yellowPolicy = { ...QUICK_RACE_YELLOW_POLICY };
    this.resetYellowFlagState();
    this.resetPenaltyState();
    this.alert = null;
    this.sfxEvents = [];
    this.practiceLaps = [];
    this.resetSectorTracking();
    this.resetDeltaTracking(true);
    this.prevFocusDrsOpen = false;
    this.racerArmedDrsZone.clear();
    this.resetMultiplayerState();

    const physics = new CarPhysics(this.track);
    physics.setCarStats(playerTeam.carStats);
    physics.setTireCompound(initTtTire);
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
      pit: createInitialPitState(initTtTire, teamIdx),
      garageBaySlot: 0,
    };
    this.racers = [this.player];
  }

  public setupQuickRace(
    playerTeam: TeamDef,
    playerDriver: TeamDriverDef,
    difficulty: AiDifficulty,
    raceLaps: number,
    weatherPreset: WeatherPreset = 'dry',
    ghostMode = false,
    startCompound: TireCompound = 'medium'
  ): void {
    this.setupMultiCarSession(
      'QUICK_RACE',
      playerTeam,
      playerDriver,
      difficulty,
      raceLaps,
      startCompound,
      weatherPreset,
      ghostMode
    );
  }

  /** Q1/Q2/Q3 녹아웃 퀄리파잉, S/M/H/I/W 타이어 전략, 피트스톱 애니메이션, 풀 플래그·DNF가 적용된 AI 풀 레이스를 초기화한다. */
  public setupFullRace(
    playerTeam: TeamDef,
    playerDriver: TeamDriverDef,
    difficulty: AiDifficulty,
    raceLaps: number,
    startCompound: TireCompound,
    weatherPreset: WeatherPreset = 'dry',
    ghostMode = false
  ): void {
    this.setupMultiCarSession(
      'FULL_RACE',
      playerTeam,
      playerDriver,
      difficulty,
      raceLaps,
      startCompound,
      weatherPreset,
      ghostMode
    );
  }

  private setupMultiCarSession(
    mode: 'QUICK_RACE' | 'FULL_RACE',
    playerTeam: TeamDef,
    playerDriver: TeamDriverDef,
    difficulty: AiDifficulty,
    raceLaps: number,
    startCompound: TireCompound,
    weatherPreset: WeatherPreset = 'dry',
    ghostMode = false
  ): void {
    this.mode = mode;
    this.resetMultiplayerState();
    this.difficulty = difficulty;
    this.raceLaps = raceLaps;
    this.ghostMode = ghostMode;
    this.qualiRound = mode === 'FULL_RACE' ? 1 : 0;
    this.playerCanAdvanceQuali = false;
    this.playerStartCompound = startCompound;
    this.tireInventory.reset(
      mode === 'FULL_RACE' ? WEEKEND_TIRE_ALLOCATION : QUICK_RACE_TIRE_ALLOCATION
    );
    this.weatherPreset = weatherPreset;
    this.weatherManager.reset(
      weatherPreset,
      Math.max(150, raceLaps * this.getReferenceLapSec()),
      this.track.definition.environmentTheme
    );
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
    this.prevFocusDrsOpen = false;
    this.racerArmedDrsZone.clear();

    // 22대 그리드 생성 (플레이어 + 21대 AI)
    const playerPhysics = new CarPhysics(this.track);
    playerPhysics.setCarStats(playerTeam.carStats);
    playerPhysics.setTireCompound(mode === 'FULL_RACE' ? 'soft' : startCompound);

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
      garageBaySlot: 0,
    };

    const list: RaceRacer[] = [this.player];
    const aiCompounds: TireCompound[] = ['soft', 'medium', 'medium', 'hard'];
    // 같은 팀 동료 AI와 개러지 내부 주차 베이가 겹치지 않도록 팀별 슬롯(0=전방/플레이어, 1=후방/동료)을 분리 할당
    const teamBayUsed = new Map<string, number>([[playerTeam.id, 1]]);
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
        const usedCount = teamBayUsed.get(team.id) ?? 0;
        const baySlot: 0 | 1 = usedCount % 2 === 0 ? 0 : 1;
        teamBayUsed.set(team.id, usedCount + 1);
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
          garageBaySlot: baySlot,
        });
        aiIdx++;
      }
    }

    this.racers = list;
    this.startQualifyingRound();
  }

  /**
   * 방 코드 기반 멀티플레이 22대 레이스를 시작한다.
   * 참가자 인원수를 제외한 나머지 슬롯은 AI로 자동 채워 총 22대 그리드를 구성하며,
   * 각 참가자가 로비에서 지정한 풀네임과 3자리 요약 코드를 드라이버 정보에 반영한다.
   */
  public startMultiplayerRace(
    packet: RaceStartPacket,
    localRacerId: string,
    isGuest: boolean
  ): void {
    const isFullMode = packet.settings.raceMode === 'FULL_RACE';
    this.mode = isFullMode ? 'FULL_RACE' : 'QUICK_RACE';
    this.difficulty = packet.settings.difficulty;
    this.raceLaps = Math.max(1, packet.settings.raceLaps);
    this.ghostMode = packet.settings.ghostMode;
    this.qualiRound = isFullMode ? 1 : 0;
    this.playerCanAdvanceQuali = false;
    this.tireInventory.reset(isFullMode ? WEEKEND_TIRE_ALLOCATION : QUICK_RACE_TIRE_ALLOCATION);
    this.weatherPreset = packet.settings.weather;
    this.weatherManager.reset(
      packet.settings.weather,
      Math.max(150, this.raceLaps * this.getReferenceLapSec()),
      this.track.definition.environmentTheme
    );
    this.playerBlueFlag = false;
    this.playerDnfFinishTimer = 0;
    this.lightsCount = 0;
    this.playerInitialGridCum = 0;
    this.raceElapsedSec = 0;
    this.yellowPolicy = isFullMode ? { ...FULL_RACE_YELLOW_POLICY } : { ...QUICK_RACE_YELLOW_POLICY };
    this.resetYellowFlagState();
    this.resetPenaltyState();
    this.sfxEvents = [];
    this.practiceLaps = [];
    this.resetSectorTracking();
    this.resetDeltaTracking(true);
    this.prevFocusDrsOpen = false;
    this.racerArmedDrsZone.clear();
    this.resetMultiplayerState();
    this.isMultiplayerSession = true;
    this.isGuestClient = isGuest;
    this.netSessionSeq = 0;

    const usedSlots = new Set<string>();
    const teamBayUsed = new Map<string, number>();
    const racerById = new Map<string, RaceRacer>();

    // 1. 멀티플레이 참가자(방장 + 게스트) 차량 생성 및 사용자 지정 닉네임(풀네임·3자리 코드) 적용
    for (const assign of packet.assignments) {
      const teamIdx = Math.max(
        0,
        this.teams.findIndex((t) => t.id === assign.teamId)
      );
      const team = this.teams[teamIdx] ?? this.teams[0];
      const baseDriver = team.drivers[assign.driverIndex] ?? team.drivers[0];
      const customDriver: TeamDriverDef = {
        ...baseDriver,
        name: assign.fullName,
        code: assign.shortCode,
      };
      usedSlots.add(`${team.id}_${assign.driverIndex}`);

      const phys = new CarPhysics(this.track);
      phys.setCarStats(team.carStats);
      phys.setTireCompound(assign.startCompound);

      const usedBay = teamBayUsed.get(team.id) ?? 0;
      const baySlot: 0 | 1 = usedBay % 2 === 0 ? 0 : 1;
      teamBayUsed.set(team.id, usedBay + 1);

      const isLocalPlayer = assign.racerId === localRacerId;
      if (isLocalPlayer) {
        this.playerStartCompound = assign.startCompound;
      }

      const racer: RaceRacer = {
        id: assign.racerId,
        isPlayer: isLocalPlayer,
        isRemotePlayer: !isGuest && !isLocalPlayer,
        remotePeerId: assign.clientId,
        preferredStartCompound: assign.startCompound,
        team,
        driver: customDriver,
        physics: phys,
        ai: null,
        qualiTimeSec: null,
        qualiEliminatedRound: 0,
        gridPosition: 1,
        position: 1,
        gapToLeaderSec: 0,
        intervalSec: 0,
        estimatedFinishSec: null,
        prevTrackT: 0,
        pit: createInitialPitState(assign.startCompound, teamIdx),
        garageBaySlot: baySlot,
      };
      racerById.set(racer.id, racer);
      if (isLocalPlayer) {
        this.player = racer;
      }
    }

    // 2. 참가자 인원수를 제외한 나머지 슬롯을 AI 드라이버로 채워 총 22대 구성
    let aiIdx = 0;
    for (let tIdx = 0; tIdx < this.teams.length; tIdx++) {
      const team = this.teams[tIdx];
      for (let dIdx = 0; dIdx < team.drivers.length; dIdx++) {
        if (usedSlots.has(`${team.id}_${dIdx}`)) continue;
        const drv = team.drivers[dIdx];
        const phys = new CarPhysics(this.track);
        phys.setCarStats(team.carStats);
        phys.setTireCompound('medium');
        const lanePref = ((aiIdx % 5) - 2) * 0.7;
        const ai = new AiDriver(this.track, team, drv, lanePref);
        const usedBay = teamBayUsed.get(team.id) ?? 0;
        const baySlot: 0 | 1 = usedBay % 2 === 0 ? 0 : 1;
        teamBayUsed.set(team.id, usedBay + 1);
        const id = `ai_${team.id}_${dIdx}`;
        racerById.set(id, {
          id,
          isPlayer: false,
          isRemotePlayer: false,
          team,
          driver: drv,
          physics: phys,
          ai,
          qualiTimeSec: null,
          qualiEliminatedRound: 0,
          gridPosition: 1,
          position: 1,
          gapToLeaderSec: 0,
          intervalSec: 0,
          estimatedFinishSec: null,
          prevTrackT: 0,
          pit: createInitialPitState('medium', tIdx),
          garageBaySlot: baySlot,
        });
        aiIdx++;
      }
    }

    // 3. 방장이 결정한 gridOrder 순서대로 22대 배열 정렬 (양측 인덱스 1:1 일치 보장)
    const ordered: RaceRacer[] = [];
    for (const id of packet.gridOrder) {
      const r = racerById.get(id);
      if (r) {
        ordered.push(r);
        racerById.delete(id);
      }
    }
    for (const r of racerById.values()) {
      ordered.push(r);
    }
    ordered.forEach((r, idx) => {
      r.gridPosition = idx + 1;
      r.position = idx + 1;
    });

    this.racers = ordered;
    this.netSlotOrder = ordered.map((r) => r.id);
    this.netRacerById = new Map(ordered.map((r) => [r.id, r]));
    if (!this.player && ordered.length > 0) {
      this.player = ordered[0];
      this.player.isPlayer = true;
    }

    // 퀄리파잉 포함 옵션에 따라 동시 퀄리파잉(원샷 또는 Q1~Q3) 또는 바로 그리드 스타트로 진입
    if (packet.settings.enableQualifying) {
      this.startQualifyingRound();
    } else {
      this.startMainRace();
    }
    if (isGuest) {
      this.appliedGuestSessionSeq = this.netSessionSeq;
    }
  }

  /** 순위 정렬 여부와 무관하게 고정 불변 슬롯 순서(netSlotOrder)의 차량 배열을 반환한다. */
  public getRacersInNetSlotOrder(): RaceRacer[] {
    if (this.netSlotOrder.length === 0) return this.racers;
    const out: RaceRacer[] = [];
    for (const id of this.netSlotOrder) {
      const r = this.netRacerById.get(id);
      if (r) out.push(r);
    }
    return out;
  }

  /** 게스트 이탈 시 해당 차량을 AI 주행으로 자동 전환해 레이스를 끊김 없이 유지한다. */
  public convertRemotePlayerToAi(racerId: string): void {
    const r = this.racers.find((item) => item.id === racerId);
    if (!r || !r.isRemotePlayer) return;
    r.isRemotePlayer = false;
    if (!r.ai) {
      r.ai = new AiDriver(this.track, r.team, r.driver, 0);
    }
    if (this.phase === 'QUALIFYING' && this.qualiState.mode === 'TIMED' && !this.aiQualiStates.has(r.id)) {
      const gPose = this.getTeamGaragePose(r.pit.teamIndex, r.garageBaySlot);
      this.aiQualiStates.set(r.id, {
        stage: r.qualiOnTrack ? 'OUT_LAP' : 'GARAGE',
        launchTimes: [this.qualiElapsedSec + 2.0],
        nextLaunchIdx: r.qualiOnTrack ? 1 : 0,
        compound: 'soft',
        pitTimer: 0,
        pitSPos: gPose.bayS,
        pitLat: this.track.getPitSideSign() * (gPose.pitEdgeW + 19.4),
        pitSpeed: 0,
        pitEntryStartS: -252,
        pitEntryStartLat: 0,
        pitEntrySlope: 0,
        turnInStarted: false,
        turnInStartLat: 0,
        lapStartedFromSF: false,
        flyingLapStartCum: r.physics.state.cumulativeDistance,
      });
    }
    this.pushAlert(`${r.driver.code} 연결 해제 · AI가 차량을 인계했습니다`, 'warn', 3.2);
  }

  /** 재연결된 게스트의 차량 제어권을 AI로부터 즉시 복구한다. */
  public restoreRemotePlayerFromAi(racerId: string): void {
    const r = this.racers.find((item) => item.id === racerId);
    if (!r || r.isPlayer) return;
    // 빠른 재연결(유예 시간 내)에서도 게스트 시퀀스·보간기 상태를 초기화해 seq=1 패킷을 즉시 수용한다.
    this.remoteInterpolators.delete(r.id);
    this.lastAppliedRemoteSeq.delete(r.id);
    if (!r.isRemotePlayer) {
      r.isRemotePlayer = true;
      r.ai = null;
      this.aiQualiStates.delete(r.id);
      this.pushAlert(`${r.driver.code} 재연결 · 플레이어 제어권 복구`, 'info', 2.8);
    }
  }

  /** 게스트 전용: 보간된 22대 바이너리 포즈를 반영한다(본인 차량은 로컬 60fps 물리를 유지). */
  public applyGuestPoseSnapshot(cars: readonly DecodedCarPose[]): void {
    const sampleCount = this.track.samples.length;
    const useFixedSlots = this.netSlotOrder.length > 0 && this.netRacerById.size > 0;
    const count = useFixedSlots
      ? Math.min(cars.length, this.netSlotOrder.length)
      : Math.min(cars.length, this.racers.length);

    for (let i = 0; i < count; i++) {
      const r = useFixedSlots
        ? this.netRacerById.get(this.netSlotOrder[i])
        : this.racers[i];
      if (!r || r.isPlayer) continue;
      const c = cars[i];
      const st = r.physics.state;
      st.prevX = c.x;
      st.prevY = c.y;
      st.prevZ = c.z;
      st.prevYaw = c.yaw;
      st.prevPitch = c.pitch;
      st.prevRoll = c.roll;
      st.prevBounceY = c.bounceY;
      st.prevSteerAngle = c.steerAngle;
      st.prevWheelSpinAngle = c.wheelSpinAngle;
      st.x = c.x;
      st.y = c.y;
      st.z = c.z;
      st.yaw = c.yaw;
      st.pitch = c.pitch;
      st.roll = c.roll;
      st.bounceY = c.bounceY;
      st.steerAngle = c.steerAngle;
      st.wheelSpinAngle = c.wheelSpinAngle;
      st.speedMps = c.speedMps;
      st.forwardSpeed = c.speedMps;
      // 게스트 로컬 충돌 판정·슬립스트림 계산이 타 차량 정지 상태로 오판하지 않도록 속도·횡위치 복원
      st.vx = Math.sin(c.yaw) * c.speedMps;
      st.vz = Math.cos(c.yaw) * c.speedMps;
      st.rpm = c.rpm;
      st.trackProgressT = Number.isFinite(c.trackProgressT) ? c.trackProgressT : 0;
      if (sampleCount > 0 && Number.isFinite(c.trackProgressT)) {
        const normT = (((c.trackProgressT % 1) + 1) % 1);
        st.splineIndex = Math.floor(normT * sampleCount) % sampleCount;
        const smp = this.track.samples[st.splineIndex];
        if (smp) {
          st.lateralOffset = (c.x - smp.position.x) * smp.right.x + (c.z - smp.position.z) * smp.right.z;
        }
      }
      st.gear = c.gear;
      st.drsActive = c.drsActive;
      st.retired = c.retired;
      st.finished = c.finished;
      st.throttle = c.throttle;
      st.brake = c.brake;
      st.frontWingDamage = c.frontWingDamage;
      st.tireCompound = c.tireCompound;
    }
  }

  /** 게스트 전용: 로컬 60fps 시뮬레이션 결과(포즈·기록·피트·퀄리)를 방장 전송 패킷으로 직렬화한다. */
  public buildGuestStatePacket(
    clientId: string,
    seq: number,
    qualiSkipVoteToggle = false,
    restartVote: 'propose' | 'yes' | 'no' | null = null
  ): GuestStatePacket {
    const r = this.player;
    const st = r.physics.state;
    const r2 = (n: number): number => Math.round(n * 100) / 100;
    const r3 = (n: number): number => Math.round(n * 1000) / 1000;
    return {
      clientId,
      seq,
      sessionSeq: this.netSessionSeq,
      clientTimeMs: Math.round(this.guestSimTimeMs * 100) / 100,
      x: r3(st.x),
      y: r3(st.y),
      z: r3(st.z),
      yaw: r3(st.yaw),
      pitch: r3(st.pitch),
      roll: r3(st.roll),
      bounceY: r3(st.bounceY),
      steerAngle: r3(st.steerAngle),
      wheelSpinAngle: r3(st.wheelSpinAngle),
      speedMps: r2(st.speedMps),
      vx: r2(st.vx),
      vz: r2(st.vz),
      rpm: Math.round(st.rpm),
      trackProgressT: r3(st.trackProgressT),
      cumDist: r2(st.cumulativeDistance),
      latOff: r3(st.lateralOffset),
      gear: st.gear,
      throttle: r2(st.throttle),
      brake: r2(st.brake),
      drsActive: st.drsActive,
      frontWingDamage: r3(st.frontWingDamage),
      chassisDamage: r3(st.chassisDamage),
      tireCompound: st.tireCompound,
      tireLife: r3(st.tireLife),
      lap: st.lap,
      penaltySeconds: r2(st.penaltySeconds),
      retired: st.retired,
      finished: st.finished,
      finishTime: st.finishTime !== null ? r3(st.finishTime) : null,
      bestLapTime: st.bestLapTime !== null ? r3(st.bestLapTime) : null,
      pitStage: r.pit.stage,
      pitStopsCompleted: r.pit.pitStopsCompleted,
      jackLiftM: r3(r.pit.jackLiftM),
      wheelDetachM: r3(r.pit.wheelDetachM),
      qualiSubPhase: this.qualiState.subPhase,
      qualiRunStage: this.qualiState.runStage,
      qualiOnTrack: Boolean(r.qualiOnTrack),
      qualiInPitExit: Boolean(r.qualiInPitExit),
      qualiTimeSec: r.qualiTimeSec !== null ? r3(r.qualiTimeSec) : null,
      qualiSkipVoteToggle,
      restartVote,
    };
  }

  /** 게스트 전용: 방장 메타 스냅샷에서 순위·세션·날씨 등 전역 정보만 반영(본인 차 로컬 물리는 유지)한다. */
  public applyGuestRaceMeta(meta: RaceMetaSnapshot, _preserveLocalPitRequest = false): void {
    if (meta.sessionSeq < this.appliedGuestSessionSeq) {
      // 이전 세대의 지연 패킷은 완전히 무시해 클릭 상태·페이즈 역행을 방지
      return;
    }
    const prevPhase = this.phase;
    const prevSessionSeq = this.appliedGuestSessionSeq;
    const prevQualiRound = this.qualiRound;
    const sessionChanged = meta.sessionSeq !== this.appliedGuestSessionSeq;

    this.qualiRound = meta.qualiRound;
    this.playerCanAdvanceQuali = meta.playerCanAdvanceQuali;
    this.lightsCount = meta.lightsCount;
    if (this.phase === 'RACING' || this.phase === 'POST_RACE_SPECTATE') {
      // 호스트와의 누적 시간 오차를 완만히 맞춤
      this.raceElapsedSec = this.raceElapsedSec * 0.8 + meta.raceElapsedSec * 0.2;
    } else {
      this.raceElapsedSec = meta.raceElapsedSec;
    }
    this.sectorYellowFlags = [...meta.sectorYellowFlags] as [boolean, boolean, boolean];
    this.netGuestWeatherOverride = { ...meta.weather };
    this.netGuestTeamPitCrewStates = meta.teamPitCrewStates
      ? meta.teamPitCrewStates.map((s) => ({ ...s }))
      : null;
    this.netGuestPodiumEntries =
      meta.podiumEntries && meta.podiumEntries.length > 0 ? meta.podiumEntries : null;
    this.netGuestQualiSkipVoteIds = meta.qualiSkipVoteIds ? [...meta.qualiSkipVoteIds] : [];
    this.netGuestQualiSkipRequired = Math.max(1, meta.qualiSkipRequired);

    const metaById = new Map(meta.racers.map((m) => [m.id, m]));
    for (const r of this.racers) {
      const m = metaById.get(r.id);
      if (!m) continue;
      r.position = m.position;
      r.gapToLeaderSec = m.gapToLeaderSec ?? 0;
      r.intervalSec = m.intervalSec ?? 0;
      r.qualiEliminatedRound = m.qualiEliminatedRound ?? 0;
      r.gridPosition = m.gridPosition ?? m.position;
      if (!r.isPlayer) {
        r.qualiTimeSec = m.qualiTimeSec ?? null;
        r.qualiOnTrack = m.qualiOnTrack ?? false;
        r.qualiInPitExit = m.qualiInPitExit ?? false;
        r.qualiRunStage =
          m.qualiRunStage ??
          (meta.phase === 'QUALIFYING' && meta.qualiMode === 'TIMED' ? 'GARAGE' : 'FLYING_LAP');
        r.physics.state.lap = m.lap;
        r.physics.state.tireLife = m.tireLife;
        r.physics.state.tireCompound = m.tireCompound;
        r.physics.state.frontWingDamage = m.frontWingDamage ?? 0;
        r.physics.state.chassisDamage = m.chassisDamage ?? 0;
        r.physics.state.penaltySeconds = m.penaltySeconds ?? 0;
        r.physics.state.retired = m.retired ?? false;
        r.physics.state.finished = m.finished ?? false;
        r.physics.state.bestLapTime = m.bestLapTime ?? null;
        r.pit.stage = m.pitStage ?? 'NONE';
        r.pit.jackLiftM = m.jackLiftM ?? 0;
        r.pit.wheelDetachM = m.wheelDetachM ?? 0;
        r.pit.pitStopsCompleted = m.pitStopsCompleted ?? 0;
      } else if (meta.phase === 'QUALI_RESULTS' && m.qualiTimeSec !== undefined && m.qualiTimeSec !== null) {
        // 스킵 시 호스트가 부여한 대리 기록 반영
        if (r.qualiTimeSec === null) {
          r.qualiTimeSec = m.qualiTimeSec;
        }
      }
    }

    // 타이밍 타워 및 결과표가 호스트 순위와 일치하도록 position 기준 정렬
    this.racers.sort((a, b) => a.position - b.position);

    if (meta.phase === 'QUALIFYING' && !sessionChanged) {
      // 호스트 퀄리파잉 남은 시간 및 트랙 진화·트랙 차량 대수 동기화 (체커기 전환 감지)
      const prevRem = this.qualiState.timeRemainingSec;
      this.qualiState.timeRemainingSec = meta.qualiTimeRemainingSec;
      this.qualiState.totalDurationSec = meta.qualiTotalDurationSec;
      this.qualiState.trackEvolution01 = meta.trackEvolution01;
      this.qualiState.carsOnTrackCount = meta.carsOnTrackCount;
      if (
        meta.qualiMode === 'TIMED' &&
        prevRem > 0 &&
        meta.qualiTimeRemainingSec <= 0 &&
        this.player.qualiEliminatedRound === 0 &&
        this.qualiState.subPhase === 'ON_TRACK'
      ) {
        this.qualiState.subPhase = 'CHECKERED';
        this.pushAlert(
          this.qualiState.runStage === 'FLYING_LAP'
            ? '체커기(CHECKERED)! 어택 랩 완주 또는 피트레인 진입 시 종료됩니다'
            : '체커기(CHECKERED)! 피트레인으로 진입하면 개러지 복귀 후 종료됩니다',
          'warn',
          4.0
        );
      }
    }

    if (sessionChanged) {
      this.appliedGuestSessionSeq = meta.sessionSeq;
      if (meta.phase === 'QUALIFYING') {
        // 같은 퀄리파잉 라운드를 이미 주행/출차 중이면 초기 메타 재수신 시 개러지로 되돌리지 않되,
        // 호스트 ESC 재시작 등으로 sessionSeq가 증가했거나 라운드가 바뀌었으면 새로 초기화한다.
        const sameRoundAlreadyActive =
          prevPhase === 'QUALIFYING' &&
          meta.qualiRound === prevQualiRound &&
          meta.sessionSeq <= prevSessionSeq &&
          this.qualiState.subPhase !== 'GARAGE';
        const shouldInitQuali =
          !sameRoundAlreadyActive &&
          (prevPhase !== 'QUALIFYING' ||
            prevSessionSeq === -1 ||
            meta.sessionSeq > prevSessionSeq ||
            meta.qualiRound !== prevQualiRound);
        if (shouldInitQuali) {
          this.startQualifyingRound();
          this.qualiState.timeRemainingSec = meta.qualiTimeRemainingSec;
          this.qualiState.totalDurationSec = meta.qualiTotalDurationSec;
          this.qualiState.trackEvolution01 = meta.trackEvolution01;
          this.qualiState.carsOnTrackCount = meta.carsOnTrackCount;
        }
        this.netSessionSeq = meta.sessionSeq;
      } else if (meta.phase === 'GRID_LIGHTS') {
        this.startMainRace();
        this.netSessionSeq = meta.sessionSeq;
      } else if (meta.phase === 'RACING') {
        if (prevPhase !== 'GRID_LIGHTS' && prevPhase !== 'RACING' && prevPhase !== 'POST_RACE_SPECTATE') {
          this.startMainRace();
        }
        if (prevPhase === 'GRID_LIGHTS') {
          this.onGuestLightsOutTransition();
        }
        this.phase = 'RACING';
        this.netSessionSeq = meta.sessionSeq;
      } else {
        this.netSessionSeq = meta.sessionSeq;
        this.phase = meta.phase;
        if (meta.phase === 'QUALI_RESULTS') {
          this.alert = null;
        } else if (meta.phase === 'PODIUM') {
          this.alert = null;
          this.teamRadio = null;
          this.radioQueue = [];
        }
      }
      return;
    }

    // 동일 sessionSeq 내 상태 정리 (완주 후 관전 등)
    const localDone = Boolean(
      this.player && (this.player.physics.state.finished || this.player.physics.state.retired)
    );
    if (meta.phase === 'POST_RACE_SPECTATE' || meta.phase === 'RACING') {
      if (localDone) {
        if (this.phase !== 'POST_RACE_SPECTATE') {
          this.phase = 'POST_RACE_SPECTATE';
          this.selectDefaultSpectateTarget();
        }
      } else if (this.phase === 'RACING') {
        this.phase = 'RACING';
      }
    } else if (
      meta.phase === 'QUALI_RESULTS' ||
      meta.phase === 'PODIUM' ||
      meta.phase === 'RACE_RESULTS'
    ) {
      this.phase = meta.phase;
    }
  }

  /** 게스트 전용: 방장으로부터 전달받은 이산 SFX 이벤트를 재생 큐에 추가한다. */
  public pushExternalSfxEvent(ev: RaceSfxEvent): void {
    this.sfxEvents.push(ev);
  }

  /** S/F 기준 부호 있는 거리(sSigned)에서의 트랙 포즈(위치·접선·우측벡터·피트폭·경사)를 보간한다. */
  private sampleTrackPoseAtS(sSigned: number) {
    const total = this.track.totalLength;
    const sNorm = ((total + sSigned) % total + total) % total;
    const n = this.track.samples.length;
    const fIdx = (sNorm / total) * n;
    const i0 = Math.floor(fIdx) % n;
    const i1 = (i0 + 1) % n;
    const a = fIdx - Math.floor(fIdx);
    const s0 = this.track.samples[i0];
    const s1 = this.track.samples[i1];
    const ds = total / n;
    const widthLeft = s0.widthLeft + (s1.widthLeft - s0.widthLeft) * a;
    const widthRight = s0.widthRight + (s1.widthRight - s0.widthRight) * a;
    const pitSign = this.track.getPitSideSign();
    return {
      x: s0.position.x + (s1.position.x - s0.position.x) * a,
      y: s0.position.y + (s1.position.y - s0.position.y) * a,
      z: s0.position.z + (s1.position.z - s0.position.z) * a,
      tx: s0.tangent.x + (s1.tangent.x - s0.tangent.x) * a,
      tz: s0.tangent.z + (s1.tangent.z - s0.tangent.z) * a,
      rx: s0.right.x + (s1.right.x - s0.right.x) * a,
      rz: s0.right.z + (s1.right.z - s0.right.z) * a,
      widthLeft,
      widthRight,
      pitEdgeW: pitSign > 0 ? widthRight : widthLeft,
      pitch: Math.atan((s1.position.y - s0.position.y) / ds),
    };
  }

  /** 팀 개러지 내부 주차 베이(0=전방 +2.2m, 1=후방 -2.2m)의 월드 좌표와 출입구 정면 헤딩을 반환한다. */
  private getTeamGaragePose(teamIndex: number, baySlot: 0 | 1 = 0) {
    const pitSign = this.track.getPitSideSign();
    const boxS = getTeamPitBoxS(teamIndex);
    const bayS = boxS + (baySlot === 0 ? 2.2 : -2.2);
    const pose = this.sampleTrackPoseAtS(bayS);
    const garageLat = pitSign * (pose.pitEdgeW + 19.4);
    const x = pose.x + pose.rx * garageLat;
    const z = pose.z + pose.rz * garageLat;
    const baseYaw = Math.atan2(pose.tx, pose.tz);
    // 개러지 출입구(-pitSign * right) 정면을 정확히 바라보도록 ±PI/2 회전
    const yaw = baseYaw + pitSign * Math.PI * 0.5;
    return {
      x,
      y: pose.y + 0.02,
      z,
      yaw,
      pitch: pose.pitch,
      boxS,
      bayS,
      widthRight: pose.widthRight,
      pitEdgeW: pose.pitEdgeW,
    };
  }

  /** 차량을 소속 팀 개러지 내 전용 베이 슬롯에 정차 배치하고 퀄리파잉 파손·피트 크루 애니메이션을 초기화한다. */
  private placeRacerInGarage(r: RaceRacer): void {
    const g = this.getTeamGaragePose(r.pit.teamIndex, r.garageBaySlot);
    r.physics.state.frontWingDamage = 0;
    r.physics.state.chassisDamage = 0;
    r.physics.state.retired = false;
    r.retiredCleared = false;
    r.pit.crewApproach01 = 0;
    r.pit.jackLiftM = 0;
    r.pit.wheelDetachM = 0;
    r.pit.turnInStarted = false;
    r.physics.setStaticPose(g.x, g.y, g.z, g.yaw, g.pitch, 0, 4200);
    r.qualiOnTrack = false;
    r.qualiInPitExit = false;
    r.qualiPhysicsActive = false;
    r.qualiRunStage = 'GARAGE';
  }

  /** 피트 진입 순간 차량 속도·헤딩 방향과 트랙 접선/우측 벡터에서 횡방향 진입 기울기(dLat/ds)를 산출한다. */
  private computePitEntrySlope(st: CarPhysics['state'], sSigned: number): number {
    const pose = this.sampleTrackPoseAtS(sSigned);
    const useVel = st.speedMps >= 1.5 && Math.hypot(st.vx, st.vz) >= 1.0;
    const dirX = useVel ? st.vx : Math.sin(st.yaw);
    const dirZ = useVel ? st.vz : Math.cos(st.yaw);
    const vAlong = Math.max(3.5, dirX * pose.tx + dirZ * pose.tz);
    const vRight = dirX * pose.rx + dirZ * pose.rz;
    return Math.max(-0.42, Math.min(0.42, vRight / vAlong));
  }

  /** 시간제 퀄리파잉 중 현재까지 기록된 베스트 랩타임 순서로 실시간 순위를 정렬한다. */
  private sortQualiLiveStandings(): void {
    const active = this.racers.filter((r) => r.qualiEliminatedRound === 0);
    const locked = this.racers
      .filter((r) => r.qualiEliminatedRound > 0)
      .sort((a, b) => a.gridPosition - b.gridPosition);
    active.sort((a, b) => {
      if (a.qualiTimeSec === null && b.qualiTimeSec === null) return a.gridPosition - b.gridPosition;
      if (a.qualiTimeSec === null) return 1;
      if (b.qualiTimeSec === null) return -1;
      return a.qualiTimeSec - b.qualiTimeSec;
    });
    const combined = [...active, ...locked];
    combined.forEach((r, idx) => {
      r.position = idx + 1;
    });
    this.racers = combined;
  }

  private startQualifyingRound(): void {
    this.phase = 'QUALIFYING';
    this.netSessionSeq++;
    this.guestSimTimeMs = 0;
    this.remoteInterpolators.clear();
    this.lightsCount = 0;
    this.qualiSkipVoteIds.clear();
    this.resetYellowFlagState();
    this.resetPenaltyState();
    const qWet = this.getActiveWeatherState().trackWetness;
    const qualiTire: TireCompound =
      qWet >= 0.65
        ? 'wet'
        : qWet >= 0.22
          ? 'intermediate'
          : this.mode === 'FULL_RACE'
            ? 'soft'
            : 'medium';

    if (this.isMultiplayerSession && (this.mode !== 'FULL_RACE' || this.qualiRound === 0)) {
      // 멀티플레이 퀵(원샷) 퀄리파잉: 참가자 전원 동시 1랩 슛아웃
      const startS = this.track.totalLength * 0.94;
      const initCum = -(this.track.totalLength * 0.06);
      let activeCount = 0;
      for (const r of this.racers) {
        const isHuman = r.isPlayer || r.isRemotePlayer || !r.id.startsWith('ai_');
        if (!isHuman) {
          r.qualiOnTrack = false;
          continue;
        }
        if (r.qualiEliminatedRound === 0) {
          r.physics.setTireCompound(qualiTire);
          r.physics.placeAtTrackS(startS, 0, 0, initCum);
          r.prevTrackT = r.physics.state.trackProgressT;
          r.qualiTimeSec = null;
          r.qualiOnTrack = true;
          r.qualiRunStage = 'FLYING_LAP';
          activeCount++;
        } else {
          r.qualiOnTrack = false;
        }
      }
      this.qualiState = {
        mode: 'ONESHOT',
        round: this.qualiRound,
        subPhase: 'ON_TRACK',
        runStage: 'FLYING_LAP',
        timeRemainingSec: 0,
        totalDurationSec: 0,
        timeScale: 1,
        trackEvolution01: 0,
        carsOnTrackCount: activeCount,
        bestLapSec: null,
        lastLapSec: null,
        fittedTireSetId: null,
        garageExitProgress: 0,
        garageReturnProgress: 0,
      };
      this.resetDeltaTracking(true);
      this.pushAlert(
        this.qualiRound > 0
          ? `멀티 Q${this.qualiRound} 슛아웃 시작! 참가자 동시 1랩 타임어택`
          : '멀티 원샷 퀄리파잉 시작! 참가자 동시 1랩 타임어택',
        'info',
        4.5
      );
      return;
    }

    if (this.mode !== 'FULL_RACE' || this.qualiRound === 0) {
      // 퀵 레이스: 기존 원샷 1랩 퀄리파잉 유지
      this.player.physics.setTireCompound(qualiTire);
      const startS = this.track.totalLength * 0.94;
      const initCum = -(this.track.totalLength * 0.06);
      this.player.physics.placeAtTrackS(startS, 0, 0, initCum);
      this.player.prevTrackT = this.player.physics.state.trackProgressT;
      this.player.qualiTimeSec = null;
      this.player.qualiOnTrack = true;
      this.player.qualiRunStage = 'FLYING_LAP';
      this.qualiState = {
        mode: 'ONESHOT',
        round: 0,
        subPhase: 'ON_TRACK',
        runStage: 'FLYING_LAP',
        timeRemainingSec: 0,
        totalDurationSec: 0,
        timeScale: 1,
        trackEvolution01: 0,
        carsOnTrackCount: 1,
        bestLapSec: null,
        lastLapSec: null,
        fittedTireSetId: null,
        garageExitProgress: 0,
        garageReturnProgress: 0,
      };
      this.pushAlert('원샷 퀄리파잉 시작! 정지 상태에서 출발해 1랩 최고 기록을 세우세요', 'info', 4.5);
      return;
    }

    // 풀 레이스: 시간제(Q1 10분 / Q2 8분 / Q3 6분) 개러지 대기 + 직접 피트 출차
    const roundDur = this.qualiRound === 1 ? 600 : this.qualiRound === 2 ? 480 : 360;
    const baseEvo = this.qualiRound === 1 ? 0.0 : this.qualiRound === 2 ? 0.45 : 0.7;
    const equipPref = this.tireInventory.equipBestAvailable(qualiTire, false) ??
      this.tireInventory.equipBestAvailable('soft', false) ??
      this.tireInventory.equipBestAvailable('medium', false);
    if (equipPref) {
      this.player.physics.setTireSet(equipPref.compound, equipPref.life);
    } else {
      this.player.physics.setTireCompound(qualiTire);
    }

    this.qualiElapsedSec = 0;
    this.qualiPostCheckeredTimer = 0;
    this.qualiState = {
      mode: 'TIMED',
      round: this.qualiRound,
      subPhase: 'GARAGE',
      runStage: 'GARAGE',
      timeRemainingSec: roundDur,
      totalDurationSec: roundDur,
      timeScale: 1,
      trackEvolution01: baseEvo,
      carsOnTrackCount: 0,
      bestLapSec: null,
      lastLapSec: null,
      fittedTireSetId: equipPref?.id ?? null,
      garageExitProgress: 0,
      garageReturnProgress: 0,
    };

    // 피트 출구(teamIndex 큰 순서)에 가까운 AI부터 순차 출차 스케줄을 배정해 피트 트래픽 겹침 없이 실물리 주행 개시
    this.aiQualiStates.clear();
    const activeAis = this.racers
      .filter((r) => !r.isPlayer && !r.isRemotePlayer && r.qualiEliminatedRound === 0)
      .sort((a, b) => b.pit.teamIndex - a.pit.teamIndex || a.garageBaySlot - b.garageBaySlot);

    for (const r of this.racers) {
      if (r.qualiEliminatedRound === 0) {
        r.qualiTimeSec = null;
      }
      this.placeRacerInGarage(r);
    }

    const refSec = this.getReferenceLapSec();
    if (!this.isGuestClient) {
      activeAis.forEach((r, aiSlot) => {
        const gPose = this.getTeamGaragePose(r.pit.teamIndex, r.garageBaySlot);
        const waveOffset = Math.floor(aiSlot / 6) * 10;
        const run1Start = 1.0 + (aiSlot % 6) * 2.4 + waveOffset + Math.random() * 1.2;
        const run2Start = Math.max(
          run1Start + refSec * 2.4 + 16,
          roundDur - refSec * 2.2 - 18 + (aiSlot % 5) * 2.5
        );
        const launchTimes = [run1Start];
        if (run2Start + 28 < roundDur) {
          launchTimes.push(run2Start);
        }
        this.aiQualiStates.set(r.id, {
          stage: 'GARAGE',
          launchTimes,
          nextLaunchIdx: 0,
          compound: this.qualiRound === 1 && aiSlot % 3 === 0 ? 'medium' : 'soft',
          pitTimer: 0,
          pitSPos: gPose.bayS,
          pitLat: this.track.getPitSideSign() * (gPose.pitEdgeW + 19.4),
          pitSpeed: 0,
          pitEntryStartS: -252,
          pitEntryStartLat: 0,
          pitEntrySlope: 0,
          turnInStarted: false,
          turnInStartLat: 0,
          lapStartedFromSF: false,
          flyingLapStartCum: 0,
        });
      });
    }

    this.sortQualiLiveStandings();
    const targetMsg =
      this.qualiRound === 1
        ? 'Q1 개러지 대기 (10분) · 타이어를 선택하고 원하는 타이밍에 피트 출차하세요!'
        : this.qualiRound === 2
          ? 'Q2 개러지 대기 (8분) · 상위 10위 이내 진출 시 Q3 진출!'
          : 'Q3 파이널 슛아웃 (6분) · 폴 포지션에 도전하세요!';
    if (this.player.qualiEliminatedRound > 0) {
      this.pushAlert(`Q${this.qualiRound} 관전 모드 · Q${this.player.qualiEliminatedRound}에서 탈락하여 개러지 대기`, 'info', 4.0);
    } else {
      this.pushAlert(targetMsg, 'info', 4.5);
    }
  }

  public skipQualifying(): void {
    if (this.phase !== 'QUALIFYING') return;
    const refLap = this.getReferenceLapSec();
    const basePace = (refLap + 0.1) / AI_DIFFICULTY_PACE[this.difficulty];
    // 스킵 시 풀 레이스는 라운드 진출이 가능한 경쟁 기록, 퀵 레이스는 중위권 기록을 부여
    const offset = this.mode === 'FULL_RACE' ? 0.55 : 1.15;
    if (this.isMultiplayerSession) {
      for (const r of this.racers) {
        if ((r.isPlayer || r.isRemotePlayer) && r.qualiEliminatedRound === 0 && r.qualiTimeSec === null) {
          r.qualiTimeSec = basePace + offset * (refLap / 81.1);
        }
      }
    } else {
      this.player.qualiTimeSec = basePace + offset * (refLap / 81.1);
    }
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
    this.netSessionSeq++;

    if (this.mode !== 'FULL_RACE' || this.qualiRound === 0) {
      for (const r of this.racers) {
        if (r.isPlayer || r.isRemotePlayer) {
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
      if (r.isPlayer || r.isRemotePlayer) {
        if (r.qualiTimeSec === null) r.qualiTimeSec = (refLap + 0.8) / basePace;
      } else if (r.qualiTimeSec === null) {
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
    const anyHumanAdvances = this.isMultiplayerSession
      ? this.racers.some((r) => (r.isPlayer || r.isRemotePlayer) && r.qualiEliminatedRound === 0)
      : false;
    if (this.qualiRound === 1 && (playerPos <= 16 || anyHumanAdvances)) {
      this.playerCanAdvanceQuali = true;
    } else if (this.qualiRound === 2 && (playerPos <= 10 || anyHumanAdvances)) {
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
    this.weatherManager.reset(
      this.weatherPreset,
      Math.max(150, this.raceLaps * this.getReferenceLapSec()),
      this.track.definition.environmentTheme
    );
    this.prevPlayerTroubleKind = 'none';
    const initWet = this.getActiveWeatherState().trackWetness;
    this.strategyWeatherBucket =
      initWet >= 0.65 ? 'wet' : initWet >= 0.22 ? 'inter' : 'dry';
    this.aiWetCrossoverBias.clear();
    this.netSessionSeq++;
    this.guestSimTimeMs = 0;
    this.remoteInterpolators.clear();

    // 22대 차량을 2x2 F1 스탠딩 그리드 위치에 정렬하고 날씨에 맞춘 본선 타이어 장착
    this.qualiSkipVoteIds.clear();

    const sortedByGrid = [...this.racers].sort((a, b) => a.gridPosition - b.gridPosition);
    const aiCompounds: TireCompound[] = ['soft', 'medium', 'medium', 'hard'];
    let aiStratIdx = 0;
    sortedByGrid.forEach((r, idx) => {
      const slotDistBehind = 14 + idx * 8.5;
      const lateral = idx % 2 === 0 ? -2.7 : 2.7;
      r.physics.placeAtTrackS(total - slotDistBehind, lateral, 0, -slotDistBehind);
      let startTire: TireCompound = r.isPlayer
        ? this.playerStartCompound
        : r.isRemotePlayer
          ? (r.preferredStartCompound ?? r.physics.state.tireCompound)
          : this.mode === 'FULL_RACE'
            ? aiCompounds[idx % aiCompounds.length]
            : 'medium';
      if (initWet >= 0.65) {
        if ((!r.isPlayer && !r.isRemotePlayer) || !isWetTire(startTire)) startTire = 'wet';
      } else if (initWet >= 0.22) {
        if ((!r.isPlayer && !r.isRemotePlayer) || !isWetTire(startTire)) startTire = 'intermediate';
      }
      if (this.isMultiCarRace() && r.isPlayer) {
        const equipped =
          this.tireInventory.equipBestAvailable(startTire, true) ??
          this.tireInventory.equipBestAvailable('medium', true) ??
          this.tireInventory.equipBestAvailable('soft', true) ??
          this.tireInventory.equipBestAvailable('hard', true);
        if (equipped) {
          startTire = equipped.compound;
          r.physics.setTireSet(equipped.compound, equipped.life);
        } else {
          r.physics.setTireCompound(startTire);
        }
        this.playerWearAnchorDist = r.physics.state.cumulativeDistance;
        this.playerWearAnchorLife = r.physics.state.tireLife;
        this.playerObservedWearPerLap = null;
      } else {
        r.physics.setTireCompound(startTire);
      }
      const tIdx = Math.max(
        0,
        this.teams.findIndex((t) => t.id === r.team.id)
      );
      r.pit = createInitialPitState(startTire, tIdx);
      if (r.isPlayer && this.isMultiCarRace() && this.tireInventory.hasAnyAvailableForPit()) {
        if (!this.tireInventory.hasAvailableForPit(r.pit.nextCompound)) {
          const order: TireCompound[] = ['hard', 'medium', 'soft', 'intermediate', 'wet'];
          const fallback = order.find((c) => this.tireInventory.hasAvailableForPit(c));
          if (fallback) r.pit.nextCompound = fallback;
        }
      }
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
        // 드라이버 기량과 난이도에 따른 스탠딩 스타트 반응 지연·초반 론치 편차·크로스오버 판단 편차 부여
        const rawDelay = reactMin + Math.random() * (reactMax - reactMin);
        const delay = Math.max(0.12, Math.min(0.5, rawDelay - r.driver.skillDelta * 0.015));
        this.aiStartReactionDelay.set(r.id, delay);
        const wheelSpin = Math.random() < 0.12;
        const launchScale = wheelSpin
          ? 0.78 + Math.random() * 0.07
          : 0.86 + Math.random() * 0.14;
        this.aiLaunchThrottleScale.set(r.id, launchScale);
        this.aiWetCrossoverBias.set(r.id, -0.04 + Math.random() * 0.09);
      }
    }
    this.resetSectorTracking();
    this.resetDeltaTracking(true);
    this.prevFocusDrsOpen = false;
    this.racerArmedDrsZone.clear();
    this.playerCooldownAi = new AiDriver(this.track, this.player.team, this.player.driver, 0);
    this.spectateRacerId = null;
    this.postRaceAllFinishedTimer = 0;
    this.lastStrategyPosTier =
      this.player.position <= 3 ? 'front' : this.player.position <= 12 ? 'mid' : 'back';
    this.pushAlert('그리드 정렬 완료 · 신호등을 주시하세요!', 'info', 3.0);
  }

  /** 완주 후 관전 상태에서 아직 달리고 있는 선두권 AI 또는 다음 순위 차량을 기본 관전 대상으로 선택한다. */
  private selectDefaultSpectateTarget(): void {
    const runningAi = this.racers.find(
      (r) => !r.isPlayer && !r.physics.state.finished && !r.physics.state.retired
    );
    const target = runningAi ?? this.player;
    this.spectateRacerId = target.id;
    this.prevFocusDrsOpen = target.physics.state.drsActive;
  }

  /** 완주 후 관전 중(POST_RACE_SPECTATE) 순위 순서대로 관전 대상 차량을 전환한다. */
  public cycleSpectateTarget(dir: -1 | 1): void {
    if (this.phase !== 'POST_RACE_SPECTATE' || this.racers.length === 0) return;
    const pool = this.racers.filter((r) => !r.physics.state.retired);
    const list = pool.length > 0 ? pool : this.racers;
    const curIdx = list.findIndex((r) => r.id === this.spectateRacerId);
    const baseIdx = curIdx >= 0 ? curIdx : 0;
    const nextIdx = (baseIdx + dir + list.length) % list.length;
    this.spectateRacerId = list[nextIdx].id;
    this.prevFocusDrsOpen = list[nextIdx].physics.state.drsActive;
  }

  /** 관전을 마치고 최종 순위 확정 후 3D 포디움 세리머니 페이즈로 전환한다. */
  public finishRaceToPodium(): void {
    if (!this.isMultiCarRace()) return;
    if (this.phase !== 'RACING' && this.phase !== 'POST_RACE_SPECTATE') return;
    this.netSessionSeq++;
    this.finalizeRaceStandings();
    this.phase = 'PODIUM';
    this.alert = null;
    this.teamRadio = null;
    this.radioQueue = [];
    this.sfxEvents.push({ type: 'podium_fanfare' });
  }

  /** 3D 포디움 세리머니 관람을 마치고 최종 순위표 모달(RACE_RESULTS)로 넘어간다. */
  public openRaceResultsFromPodium(): void {
    if (this.phase === 'PODIUM') {
      this.phase = 'RACE_RESULTS';
    }
  }

  /** 최종 순위표 모달에서 3D 포디움 세리머니를 다시 감상한다. */
  public reopenPodiumFromResults(): void {
    if (this.phase === 'RACE_RESULTS' && this.isMultiCarRace()) {
      this.phase = 'PODIUM';
    }
  }

  /** 최종/현재 순위 기준 1·2·3위 포디움 엔트리 목록을 생성한다. */
  private buildPodiumEntries(): PodiumEntry[] {
    if (!this.isMultiCarRace() || this.racers.length === 0) return [];
    const top = this.racers.slice(0, Math.min(3, this.racers.length));
    return top.map((r, idx) => ({
      position: (idx + 1) as 1 | 2 | 3,
      driverName: r.driver.name,
      driverCode: r.driver.code,
      driverNumber: r.driver.number,
      teamName: r.team.name,
      teamShortName: r.team.shortName,
      primaryColor: r.team.colors.primary,
      secondaryColor: r.team.colors.secondary,
      isPlayer: r.isPlayer,
    }));
  }

  private pushAlert(
    text: string,
    tone: RaceControlAlert['tone'],
    ttl = 3.0
  ): void {
    this.alert = { text, tone, ttl };
  }

  /** 호스트 전용: 게스트로부터 수신한 로컬 물리/기록 패킷을 해당 원격 차량에 타임라인 보간기(곡선 외삽 포함)로 반영한다. */
  private applyRemoteGuestStateToRacer(
    r: RaceRacer,
    entry: { packet: GuestStatePacket; ageSec: number } | undefined,
    dt: number
  ): void {
    const st = r.physics.state;
    st.prevX = st.x;
    st.prevY = st.y;
    st.prevZ = st.z;
    st.prevYaw = st.yaw;
    st.prevPitch = st.pitch;
    st.prevRoll = st.roll;
    st.prevBounceY = st.bounceY;
    st.prevSteerAngle = st.steerAngle;
    st.prevWheelSpinAngle = st.wheelSpinAngle;

    let interp = this.remoteInterpolators.get(r.id);
    if (!interp) {
      // 3인 이상 방에서 호스트·게스트 이중 보간 지연 누적을 줄이기 위해 호스트 측 버퍼 지연을 50ms로 완화
      interp = new GuestInterpolator(50);
      interp.setTrack(this.track);
      this.remoteInterpolators.set(r.id, interp);
    }

    const nowMs = performance.now();
    if (entry) {
      const p = entry.packet;
      const isNew = (this.lastAppliedRemoteSeq.get(r.id) ?? -1) !== p.seq;
      if (isNew) {
        this.lastAppliedRemoteSeq.set(r.id, p.seq);
        st.vx = p.vx;
        st.vz = p.vz;
        st.cumulativeDistance = p.cumDist;
        st.lateralOffset = p.latOff;
        st.gear = p.gear;
        st.throttle = p.throttle;
        st.brake = p.brake;
        st.drsActive = p.drsActive;
        st.frontWingDamage = p.frontWingDamage;
        st.chassisDamage = p.chassisDamage;
        st.tireCompound = p.tireCompound;
        st.tireLife = p.tireLife;
        st.lap = p.lap;
        st.penaltySeconds = p.penaltySeconds;
        st.retired = p.retired;
        st.finished = p.finished;
        if (p.finishTime !== null) st.finishTime = p.finishTime;
        st.bestLapTime = p.bestLapTime;
        r.pit.stage = p.pitStage;
        r.pit.pitStopsCompleted = p.pitStopsCompleted;
        r.pit.jackLiftM = p.jackLiftM;
        r.pit.wheelDetachM = p.wheelDetachM;
        r.qualiRunStage = p.qualiRunStage;
        r.qualiOnTrack = p.qualiOnTrack;
        r.qualiInPitExit = p.qualiInPitExit;
        if (p.qualiTimeSec !== null) {
          r.qualiTimeSec = p.qualiTimeSec;
        }

        const serverTimeMs =
          typeof p.clientTimeMs === 'number' && Number.isFinite(p.clientTimeMs)
            ? p.clientTimeMs
            : nowMs;
        interp.pushSnapshot(
          {
            seq: p.seq,
            serverTimeMs,
            cars: [
              {
                x: p.x,
                y: p.y,
                z: p.z,
                yaw: p.yaw,
                pitch: p.pitch,
                roll: p.roll,
                bounceY: p.bounceY,
                steerAngle: p.steerAngle,
                wheelSpinAngle: p.wheelSpinAngle,
                speedMps: p.speedMps,
                rpm: p.rpm,
                trackProgressT: p.trackProgressT,
                gear: p.gear,
                drsActive: p.drsActive,
                retired: p.retired,
                finished: p.finished,
                throttle: p.throttle,
                brake: p.brake,
                frontWingDamage: p.frontWingDamage,
                tireCompound: p.tireCompound,
              },
            ],
          },
          nowMs - entry.ageSec * 1000
        );
      }
    }

    const sampled = interp.sample(nowMs, dt);
    if (!sampled || sampled.length === 0) return;
    const c = sampled[0];
    st.x = c.x;
    st.y = c.y;
    st.z = c.z;
    st.yaw = c.yaw;
    st.pitch = c.pitch;
    st.roll = c.roll;
    st.bounceY = c.bounceY;
    st.steerAngle = c.steerAngle;
    st.wheelSpinAngle = c.wheelSpinAngle;
    st.speedMps = c.speedMps;
    st.forwardSpeed = c.speedMps;
    st.rpm = c.rpm;
    st.trackProgressT = c.trackProgressT;
    if (this.track.samples.length > 0) {
      const normT = ((c.trackProgressT % 1) + 1) % 1;
      st.splineIndex = Math.floor(normT * this.track.samples.length) % this.track.samples.length;
    }
  }

  /** 게스트 전용: 방장 메타에서 신호등 소등(GRID_LIGHTS -> RACING) 전환 시 점프 스타트 감속 및 출발 알림을 로컬 처리한다. */
  private onGuestLightsOutTransition(): void {
    this.lightsCount = 0;
    this.phase = 'RACING';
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

  /** 플레이어 머신 트러블 발생·해제 전환 시 팀 라디오 및 대처 가이드를 송출한다. */
  private checkPlayerTroubleTransition(): void {
    const tr = this.player.physics.state.machineTrouble;
    if (tr.kind === this.prevPlayerTroubleKind) return;
    this.prevPlayerTroubleKind = tr.kind;

    if (tr.kind === 'none') {
      this.pushTeamRadio('시스템 정상 복구 확인, 계속 푸시하세요!', 'info', 2.8, 3);
      return;
    }

    if (tr.kind === 'gearbox_stuck') {
      this.pushAlert(`GEARBOX TROUBLE · ${tr.stuckGear}단 고착 (스로틀 리프트/수동변속)`, 'warn', 4.2);
      this.pushTeamRadio(
        `기어박스 ${tr.stuckGear}단 싱크로 트러블! 스로틀을 잠깐 떼거나 수동 변속으로 리셋하세요!`,
        'urgent',
        4.5,
        4
      );
    } else if (tr.kind === 'brake_fade') {
      this.pushAlert('BRAKE OVERHEAT · 제동력 저하 (리프트 앤 코스트로 냉각)', 'warn', 4.2);
      this.pushTeamRadio(
        '브레이크 과열(페이드)! 제동력이 떨어졌습니다. 리프트 앤 코스트로 냉각하세요!',
        'urgent',
        4.5,
        4
      );
    } else if (tr.kind === 'engine_overheat') {
      this.pushAlert('PU OVERHEAT · 출력 제한 (클린 에어 주행 필요)', 'warn', 4.2);
      this.pushTeamRadio(
        '파워유닛 과열! 앞차 더티 에어에서 벗어나 클린 에어로 냉각하세요!',
        'urgent',
        4.5,
        4
      );
    } else if (tr.kind === 'drs_stuck_open') {
      this.pushAlert('DRS STUCK OPEN · 코너 리어 그립 급감 주의 (강제 제동 복구)', 'warn', 4.2);
      this.pushTeamRadio(
        'DRS 플랩 개방 고착! 코너 리어 그립 급감 주의 — 강하게 제동해 복구 시도!',
        'urgent',
        4.5,
        4
      );
    } else if (tr.kind === 'drs_stuck_closed') {
      this.pushAlert('DRS FAULT · DRS 일시 작동 불량', 'warn', 3.4);
      this.pushTeamRadio(
        'DRS 플랩 일시 작동 불량! 시스템 재가동 중입니다.',
        'warn',
        3.8,
        3
      );
    }
  }

  /** 공용(호스트·솔로·게스트): 그리드 신호등 대기 중 본인 차량 스텝 및 점프 스타트 판정을 수행한다. */
  private stepPlayerGridLights(dt: number, playerInput: ControlInput, remainingToGo: number): void {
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
      this.jumpStartSevere = true;
      this.jumpStartPenaltySec = 20;
      pGridSt.penaltySeconds += 5;
      this.pushAlert('SEVERE JUMP START! +20.0s · 출발 후 6.0초 출력 제한', 'penalty', 4.5);
    }
  }

  /** 프레임별 공통 쿨다운·알림·무전·출력 제한 타이머를 갱신한다. */
  private stepCommonTimers(dt: number): void {
    this.collisionSoundCooldown = Math.max(0, this.collisionSoundCooldown - dt);
    this.aiPenaltyAlertCooldown = Math.max(0, this.aiPenaltyAlertCooldown - dt);
    this.yellowOvertakeCooldown = Math.max(0, this.yellowOvertakeCooldown - dt);
    this.radioDirtCooldown = Math.max(0, this.radioDirtCooldown - dt);
    this.radioDirtyAirCooldown = Math.max(0, this.radioDirtyAirCooldown - dt);
    this.radioAquaCooldown = Math.max(0, this.radioAquaCooldown - dt);
    this.radioWetOverheatCooldown = Math.max(0, this.radioWetOverheatCooldown - dt);
    this.strategyReevalCooldown = Math.max(0, this.strategyReevalCooldown - dt);
    this.rivalPitReactCooldown = Math.max(0, this.rivalPitReactCooldown - dt);
    if (this.radioQueue.length > 0) {
      for (let i = this.radioQueue.length - 1; i >= 0; i--) {
        this.radioQueue[i].maxWaitSec -= dt;
        if (this.radioQueue[i].maxWaitSec <= 0) {
          this.radioQueue.splice(i, 1);
        }
      }
    }
    if (this.teamRadio) {
      this.teamRadio.ttl -= dt;
      if (this.teamRadio.ttl <= 0) {
        this.teamRadio = null;
        this.radioGapTimer = 0.35;
      }
    } else if (this.radioGapTimer > 0) {
      this.radioGapTimer = Math.max(0, this.radioGapTimer - dt);
    }
    if (this.teamRadio === null && this.radioGapTimer <= 0 && this.radioQueue.length > 0) {
      const next = this.radioQueue.shift()!;
      this.emitTeamRadioNow(next.text, next.tone, next.ttl, next.priority);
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
  }

  /** 게스트 전용: 본인 차량 1대의 물리·피트·QTE·퀄리·전략·라디오를 로컬 60fps로 즉시 계산한다. */
  public stepGuestLocalSimulation(dt: number, playerInput: ControlInput): void {
    this.guestSimTimeMs += Math.max(0, dt) * 1000;
    this.stepCommonTimers(dt);

    if (
      this.phase === 'QUALI_RESULTS' ||
      this.phase === 'PODIUM' ||
      this.phase === 'RACE_RESULTS' ||
      this.phase === 'IDLE'
    ) {
      return;
    }

    const activeWeather = this.getActiveWeatherState();
    const wetness = activeWeather.trackWetness;
    const trackTempC = activeWeather.trackTempC;

    if (this.phase === 'QUALIFYING') {
      if (this.qualiState.mode === 'ONESHOT') {
        if (this.player.qualiEliminatedRound > 0) {
          this.placeRacerInGarage(this.player);
          return;
        }
        if (this.player.qualiTimeSec !== null) {
          this.player.physics.step(
            dt,
            {
              steer: 0,
              throttle: 0,
              brake: 0.5,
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
            {
              trackLimitsEnabled: false,
              enableTireWear: false,
              enableDamage: false,
              trackWetness: wetness,
              trackTempC,
            }
          );
          return;
        }
        const playerSlowRem = this.racerSlowdownTimers.get(this.player.id) ?? 0;
        const ev = this.player.physics.step(dt, playerInput, {
          trackLimitsEnabled: true,
          strictQualiTrackLimits: true,
          speedCapMps:
            playerSlowRem > 0 ? this.racerSlowdownCaps.get(this.player.id) : undefined,
          enableTireWear: false,
          enableDamage: false,
          drivingAssist: this.drivingAssist,
          trackWetness: wetness,
          trackTempC,
          enableThermalModel: true,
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
          this.pushAlert(
            `퀄리 랩 완주: ${this.player.qualiTimeSec.toFixed(3)}s · 다른 참가자 완주 대기 중`,
            'info',
            3.5
          );
        }
        return;
      }

      // TIMED 퀄리파잉 (호스트 타이머와 병행해 로컬 개러지/출차/트랙 주행 60fps 실행)
      this.qualiElapsedSec += dt;
      this.qualiState.timeRemainingSec = Math.max(0, this.qualiState.timeRemainingSec - dt);
      if (this.player.qualiEliminatedRound > 0) {
        this.qualiState.subPhase = 'GARAGE';
        this.qualiState.runStage = 'GARAGE';
        this.qualiState.garageExitProgress = 0;
        this.qualiState.garageReturnProgress = 0;
        this.player.qualiOnTrack = false;
        this.player.qualiInPitExit = false;
        this.placeRacerInGarage(this.player);
      } else {
        this.stepPlayerTimedQuali(dt, playerInput, wetness, trackTempC);
      }
      if (
        !this.ghostMode &&
        (this.qualiState.subPhase === 'ON_TRACK' || this.qualiState.subPhase === 'CHECKERED')
      ) {
        this.resolveCarCollisions(true);
      }
      return;
    }

    if (this.phase === 'GRID_LIGHTS') {
      this.lightsTimer += dt;
      const remainingToGo = Math.max(0, 5.75 - this.lightsTimer);
      this.stepPlayerGridLights(dt, playerInput, remainingToGo);
      return;
    }

    // RACING / POST_RACE_SPECTATE (게스트 본인 차량 로컬 60fps 주행)
    const isPostRaceSpectate = this.phase === 'POST_RACE_SPECTATE';
    this.raceElapsedSec += dt;
    this.updateRetiredClearTimers(dt);
    this.updateSlipstreamAndDrs();

    const r = this.player;
    const st = r.physics.state;
    const isFullRace = this.mode === 'FULL_RACE';
    const pitStopsEnabled = this.isMultiCarRace();
    const pitEntryStartS = this.track.getPitEntryStartS(-255);
    const pitEntryWindowStart = this.track.totalLength + pitEntryStartS + 3;
    const pitEntryWindowEnd = this.track.totalLength - 185;
    const audioFocusId = this.getAudioFocusRacerId();

    if (st.retired) {
      st.vx *= Math.max(0, 1 - dt * 4);
      st.vz *= Math.max(0, 1 - dt * 4);
      st.speedMps = Math.hypot(st.vx, st.vz);
      st.forwardSpeed = st.speedMps;
      st.rpm = 4000;
    } else {
      if (pitStopsEnabled && !st.finished && r.pit.stage === 'NONE') {
        const curS = st.trackProgressT * this.track.totalLength;
        const inEntryWindow =
          curS >= pitEntryWindowStart && curS <= pitEntryWindowEnd && st.cumulativeDistance > 400;
        const inEntryLane = this.isInPitEntryLane(st);
        if (inEntryWindow && inEntryLane) {
          const isUnscheduled = !r.pit.requested;
          r.pit.stage = 'ENTERING';
          r.pit.unscheduled = isUnscheduled;
          r.pit.crewDelaySec = isUnscheduled
            ? Math.max(
                1.5,
                Math.min(7.0, this.testUnscheduledDelaySec ?? 2.5 + Math.random() * 3.5)
              )
            : 0;
          r.pit.crewScramble01 = isUnscheduled ? 0 : 1;
          r.pit.servedPenaltySec = 0;
          r.pit.penaltyApplied = false;
          r.pit.preWorkDuration = 0;
          r.pit.qte = createInitialPitQteState();
          const entryS = curS - this.track.totalLength;
          r.pit.sPos = entryS;
          r.pit.entryStartS = entryS;
          r.pit.entryStartLat = st.lateralOffset;
          r.pit.entryStartSlope = this.computePitEntrySlope(st, entryS);
          r.pit.turnInStarted = false;
          r.pit.lateral = st.lateralOffset;
          r.pit.speedMps = Math.max(12, st.speedMps);
          if (isUnscheduled) {
            this.pushAlert(
              `UNSCHEDULED PIT! 미예약 피트 진입 · 팀원 긴급 출동 (+${r.pit.crewDelaySec.toFixed(1)}s 지연)`,
              'warn',
              3.6
            );
            this.pushTeamRadio(
              `예고 없는 피트인입니다! 팀원들이 타이어를 챙겨 뒤늦게 달려나가고 있습니다! 약 ${r.pit.crewDelaySec.toFixed(1)}초 지연됩니다!`,
              'urgent',
              4.8,
              4,
              'strategy'
            );
          } else {
            this.pushAlert('PIT ENTRY · 피트레인 진입 감속 중 (목표 80 km/h)', 'info', 2.4);
          }
        }
      }

      if (r.pit.stage !== 'NONE') {
        const pitEv = this.stepRacerPitStop(r, dt, playerInput);
        if (pitEv?.type === 'lap_complete' && pitEv.lapTime !== undefined) {
          this.commitLapToReference(pitEv.lapTime, true);
        }
        if (!st.finished && st.lap > this.raceLaps) {
          this.markRacerFinished(r);
        }
      } else {
        let input: ControlInput;
        if (st.finished && this.playerCooldownAi) {
          const yellowInSector = this.sectorYellowFlags[this.getSectorIndex(st.trackProgressT)];
          const neighbors: AiNeighborInfo[] = this.racers.map((o) => ({
            x: o.physics.state.x,
            z: o.physics.state.z,
            splineIndex: o.physics.state.splineIndex,
            lateralOffset: o.physics.state.lateralOffset,
            lateralSpeed: o.physics.state.lateralSpeed,
            speedMps: o.physics.state.speedMps,
            cumulativeDistance: (o.physics.state.lap - 1 + o.physics.state.trackProgressT) * this.track.totalLength,
            trackProgressT: o.physics.state.trackProgressT,
            isHazard: false,
          }));
          input = this.playerCooldownAi.computeInput(
            dt,
            st,
            neighbors,
            this.difficulty,
            yellowInSector,
            false,
            wetness
          );
        } else {
          input = playerInput;
        }

        const drsNow = st.drsActive && input.brake < 0.08;
        const slowRem = this.racerSlowdownTimers.get(r.id) ?? 0;
        const preStepS = st.trackProgressT * this.track.totalLength;
        const ev = r.physics.step(dt, input, {
          slipstream: st.slipstream,
          drsActive: st.finished ? false : drsNow,
          drsArmed: st.finished ? false : st.drsArmed,
          paceMultiplier: st.finished ? 0.58 : 1.0,
          enableTireWear: !st.finished,
          enableDamage: !st.finished,
          autoHealDamage: false,
          allowRetirement: isFullRace && !st.finished,
          allowTireCliff: !st.finished,
          tireWearScale: this.getSessionTireWearScale(),
          trackLimitsEnabled: !st.finished,
          speedCapMps: slowRem > 0 && !st.finished ? this.racerSlowdownCaps.get(r.id) : undefined,
          raceElapsedSec: this.raceElapsedSec,
          drivingAssist: !st.finished ? this.drivingAssist : 'off',
          trackWetness: wetness,
          trackTempC,
          enableThermalModel: !st.finished,
          enableMachineTrouble: !st.finished && !st.retired,
          allowPitEntryLane: pitStopsEnabled && !st.finished,
        });
        this.checkPlayerTroubleTransition();

        if (
          pitStopsEnabled &&
          !st.finished &&
          r.pit.stage === 'NONE' &&
          r.pit.requested &&
          st.cumulativeDistance > 400
        ) {
          const postStepS = st.trackProgressT * this.track.totalLength;
          const passedEntry =
            preStepS >= pitEntryWindowStart - 20 &&
            preStepS <= pitEntryWindowEnd &&
            (postStepS > pitEntryWindowEnd || postStepS < 200);
          if (passedEntry) {
            r.pit.requested = false;
            this.pitStrategy.manualOverride = false;
            this.pushAlert('STAY OUT · 피트 입구 통과 — 피트 예약 자동 해제', 'info', 2.8);
            this.pushTeamRadio(
              '피트 진입로를 지나쳤습니다. 이번 랩 스테이 아웃 처리합니다.',
              'info',
              3.8,
              2,
              'user_ack'
            );
          }
        }

        if (
          !st.finished &&
          r.pit.stage === 'NONE' &&
          st.cumulativeDistance > this.playerWearAnchorDist + this.track.totalLength * 0.35
        ) {
          const deltaDist = st.cumulativeDistance - this.playerWearAnchorDist;
          const deltaLife = Math.max(0, this.playerWearAnchorLife - st.tireLife);
          const lapsCovered = deltaDist / Math.max(500, this.track.totalLength);
          const sampleWear = Math.min(0.4, deltaLife / Math.max(0.25, lapsCovered));
          this.playerObservedWearPerLap =
            this.playerObservedWearPerLap === null
              ? sampleWear
              : this.playerObservedWearPerLap * 0.65 + sampleWear * 0.35;
          this.playerWearAnchorDist = st.cumulativeDistance;
          this.playerWearAnchorLife = st.tireLife;
        }

        if (r.id === audioFocusId && !st.finished) {
          if (drsNow !== this.prevFocusDrsOpen) {
            this.sfxEvents.push({ type: 'drs_chime', open: drsNow });
            this.prevFocusDrsOpen = drsNow;
          }
        }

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
          if (ev.lapTime !== undefined) {
            this.commitLapToReference(ev.lapTime, true);
          }
        }

        if (!st.finished) {
          this.recordCurrentLapTrace(st.trackProgressT, st.currentLapTime, st.cumulativeDistance);
          this.updateLiveDelta(dt, st.trackProgressT, st.currentLapTime, st.cumulativeDistance);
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
        }

        if (!st.finished && st.lap > this.raceLaps) {
          this.markRacerFinished(r);
        }
      }
    }

    if (!this.ghostMode) {
      this.resolveCarCollisions(false);
    }

    if (!isPostRaceSpectate) {
      this.checkYellowFlagOvertakes();
      this.updateBlueFlagAndDnf(dt);
      this.updateTeamStrategy();
      this.updateEngineerRadio(dt);
    }

    if (this.phase === 'RACING' && this.player.physics.state.finished) {
      this.phase = 'POST_RACE_SPECTATE';
      this.pitStrategy.options = null;
      this.pitStrategy.contextSummary = '';
      this.teamRadio = null;
      this.radioQueue = [];
      this.selectDefaultSpectateTarget();
      this.pushAlert(
        `CHECKERED FLAG · P${this.player.position} 완주! 남은 차량 관전 중`,
        'drs',
        6.0
      );
    }
  }

  public step(
    dt: number,
    playerInput: ControlInput,
    remoteStates?: Map<string, { packet: GuestStatePacket; ageSec: number }>
  ): void {
    this.stepCommonTimers(dt);

    if (this.mode === 'TIME_TRIAL') {
      this.weatherManager.step(dt, false);
      const ttWeather = this.weatherManager.getState();
      const ttWetness = ttWeather.trackWetness;
      const ev = this.player.physics.step(dt, playerInput, {
        invalidateOnOffTrack: true,
        drivingAssist: this.drivingAssist,
        trackWetness: ttWetness,
        trackTempC: ttWeather.trackTempC,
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
      if (this.isMultiplayerSession && this.qualiState.mode === 'ONESHOT') {
        this.weatherManager.step(dt, false);
        const qWeather = this.weatherManager.getState();
        const qWetness = qWeather.trackWetness;
        const qTrackTempC = qWeather.trackTempC;
        const participants = this.racers.filter(
          (r) => (r.isPlayer || r.isRemotePlayer) && r.qualiEliminatedRound === 0
        );
        for (const r of participants) {
          if (r.isRemotePlayer) {
            this.applyRemoteGuestStateToRacer(r, remoteStates?.get(r.id), dt);
            continue;
          }
          if (r.qualiTimeSec !== null) {
            r.physics.step(
              dt,
              {
                steer: 0,
                throttle: 0,
                brake: 0.5,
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
              {
                trackLimitsEnabled: false,
                enableTireWear: false,
                enableDamage: false,
                trackWetness: qWetness,
                trackTempC: qTrackTempC,
              }
            );
            continue;
          }
          const playerSlowRem = this.racerSlowdownTimers.get(r.id) ?? 0;
          const ev = r.physics.step(dt, playerInput, {
            trackLimitsEnabled: true,
            strictQualiTrackLimits: true,
            speedCapMps: playerSlowRem > 0 ? this.racerSlowdownCaps.get(r.id) : undefined,
            enableTireWear: false,
            enableDamage: false,
            drivingAssist: this.drivingAssist,
            trackWetness: qWetness,
            trackTempC: qTrackTempC,
            enableThermalModel: true,
          });
          if (ev?.type === 'corner_cut_penalty') {
            this.applyRacerSlowdown(r.id, 1.5, 44.4);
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
            this.recordSector(r, ev.sectorIndex, ev.sectorTime);
          } else if (ev?.type === 'lap_complete' && ev.lapTime !== undefined) {
            const s3 = ev.sectorTimes?.[2];
            if (s3 !== null && s3 !== undefined) {
              this.recordSector(r, 2, s3);
            }
            r.qualiTimeSec = ev.lapTime + r.physics.state.penaltySeconds;
            this.pushAlert(
              `퀄리 랩 완주: ${r.qualiTimeSec.toFixed(3)}s · 다른 참가자 완주 대기 중`,
              'info',
              3.5
            );
          }
        }
        if (participants.length === 0 || participants.every((r) => r.qualiTimeSec !== null)) {
          this.finalizeQualifyingGrid();
        }
        return;
      }

      if (this.qualiState.mode === 'TIMED') {
        this.stepTimedQualifying(dt, playerInput, remoteStates);
        return;
      }
      this.weatherManager.step(dt, false);
      const qWeather = this.weatherManager.getState();
      const qWetness = qWeather.trackWetness;
      const playerSlowRem = this.racerSlowdownTimers.get(this.player.id) ?? 0;
      const ev = this.player.physics.step(dt, playerInput, {
        trackLimitsEnabled: true,
        strictQualiTrackLimits: true,
        speedCapMps:
          playerSlowRem > 0 ? this.racerSlowdownCaps.get(this.player.id) : undefined,
        enableTireWear: false,
        enableDamage: false,
        drivingAssist: this.drivingAssist,
        trackWetness: qWetness,
        trackTempC: qWeather.trackTempC,
        enableThermalModel: true,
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

    if (
      this.phase === 'QUALI_RESULTS' ||
      this.phase === 'PODIUM' ||
      this.phase === 'RACE_RESULTS' ||
      this.phase === 'IDLE'
    ) {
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
      this.stepPlayerGridLights(dt, playerInput, remainingToGo);

      for (const r of this.racers) {
        if (r.isPlayer) continue;
        if (r.isRemotePlayer) {
          this.applyRemoteGuestStateToRacer(r, remoteStates?.get(r.id), dt);
          continue;
        }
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
        this.netSessionSeq++;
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

    // RACING & POST_RACE_SPECTATE phase (22 cars active)
    const isPostRaceSpectate = this.phase === 'POST_RACE_SPECTATE';
    this.raceElapsedSec += dt;

    // 0. 동적 날씨 및 노면 젖음도 시뮬레이션 갱신 + 예보/전환 무전 처리
    const weatherEvents = this.weatherManager.step(dt, true);
    if (!isPostRaceSpectate) {
      this.handleWeatherEvents(weatherEvents);
    }
    const curWeather = this.weatherManager.getState();
    const currentWetness = curWeather.trackWetness;
    const currentTrackTempC = curWeather.trackTempC;

    // 1. 스타트 유예 이후 섹터별 옐로우 플래그 및 DNF 마샬 철수 타이머 갱신
    this.updateRetiredClearTimers(dt);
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
    const pitEntryStartS = this.track.getPitEntryStartS(-255);
    const pitEntryWindowStart = this.track.totalLength + pitEntryStartS + 3;
    const pitEntryWindowEnd = this.track.totalLength - 185;
    const audioFocusId = this.getAudioFocusRacerId();

    for (let i = 0; i < this.racers.length; i++) {
      const r = this.racers[i];
      if (r.isRemotePlayer) {
        this.applyRemoteGuestStateToRacer(r, remoteStates?.get(r.id), dt);
        continue;
      }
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

      // 퀵·풀 레이스 AI 자동 피트 전략 판단 (우천 크로스오버·타이어 저하·윙 파손·강우 대기·더블스택 회피·라이벌 대응)
      let wetCrossoverTire: TireCompound | null = null;
      let holdForRain = false;
      if (!r.isPlayer && st.lap < this.raceLaps) {
        const bias = this.aiWetCrossoverBias.get(r.id) ?? 0;
        const effWet = Math.max(0, Math.min(1, currentWetness + bias));
        const curCat = getTireCategory(st.tireCompound);
        const aiOutlook = this.weatherManager.getState().forecast.outlook;
        const dryingSoonAi =
          aiOutlook.phase === 'drying_soon' && aiOutlook.etaSec !== null && aiOutlook.etaSec <= 25;
        const heavySoonAi =
          aiOutlook.phase === 'intensifying_heavy' &&
          aiOutlook.etaSec !== null &&
          aiOutlook.etaSec <= 25;
        const aiEstLapSec = st.bestLapTime ?? st.lastLapTime ?? this.getReferenceLapSec();

        if (curCat === 'slick' && effWet >= 0.25 && !dryingSoonAi) {
          wetCrossoverTire = effWet >= 0.66 || heavySoonAi ? 'wet' : 'intermediate';
        } else if (curCat === 'inter' && (effWet >= 0.7 || heavySoonAi) && !dryingSoonAi) {
          wetCrossoverTire = 'wet';
        } else if (curCat === 'wet' && effWet <= 0.52 && effWet > 0.2 && !heavySoonAi) {
          wetCrossoverTire = 'intermediate';
        } else if (curCat !== 'slick' && effWet <= 0.18) {
          const rem = this.raceLaps - st.lap;
          wetCrossoverTire = rem > 14 ? 'hard' : rem > 7 ? 'medium' : 'soft';
        }

        // 강우가 1.25랩 이내로 임박했고 현재 슬릭 수명이 버틸 만하면 마른 타이어 의무 피트를 보류해 중복 피트 방지
        if (
          wetCrossoverTire === null &&
          curCat === 'slick' &&
          aiOutlook.phase === 'rain_approaching' &&
          aiOutlook.etaSec !== null &&
          aiOutlook.etaSec <= aiEstLapSec * 1.25 &&
          st.tireLife > 0.36 &&
          st.frontWingDamage < 0.24
        ) {
          holdForRain = true;
        }
      }

      const mandatoryPitDue =
        this.raceLaps >= 2 &&
        r.pit.pitStopsCompleted === 0 &&
        r.pit.mandatoryPitLap > 0 &&
        st.lap >= r.pit.mandatoryPitLap &&
        !holdForRain;

      let reactivePitDue = false;
      if (
        !r.isPlayer &&
        !holdForRain &&
        r.pit.pitStopsCompleted === 0 &&
        r.pit.mandatoryPitLap > 0 &&
        st.lap < this.raceLaps &&
        st.lap >= Math.max(2, r.pit.mandatoryPitLap - 2)
      ) {
        const behindRacer = i + 1 < this.racers.length ? this.racers[i + 1] : null;
        const aheadRacer = i > 0 ? this.racers[i - 1] : null;
        const behindPitting =
          behindRacer &&
          !behindRacer.physics.state.retired &&
          (behindRacer.pit.requested || behindRacer.pit.stage !== 'NONE') &&
          behindRacer.intervalSec <= 2.4;
        const aheadWeak =
          aheadRacer &&
          !aheadRacer.physics.state.retired &&
          r.intervalSec <= 1.8 &&
          aheadRacer.physics.state.tireLife <= 0.45;
        if (behindPitting || aheadWeak) {
          reactivePitDue = true;
        }
      }

      // 같은 팀 동료가 이미 피트 예약·진행 중이면 긴급 상황이 아닐 때 더블스택 회피
      const teammateBusy =
        !r.isPlayer &&
        this.racers.some(
          (other) =>
            other.id !== r.id &&
            other.team.id === r.team.id &&
            !other.physics.state.retired &&
            !other.physics.state.finished &&
            (other.pit.requested || other.pit.stage !== 'NONE')
        );
      const urgentAiPit =
        wetCrossoverTire !== null || st.frontWingDamage >= 0.24 || st.tireLife <= 0.26;

      if (
        pitStopsEnabled &&
        !r.isPlayer &&
        !r.isRemotePlayer &&
        !st.finished &&
        r.pit.stage === 'NONE' &&
        !r.pit.requested &&
        st.lap < this.raceLaps &&
        !(teammateBusy && !urgentAiPit) &&
        (wetCrossoverTire !== null ||
          st.tireLife <= 0.34 ||
          st.frontWingDamage >= 0.24 ||
          mandatoryPitDue ||
          reactivePitDue)
      ) {
        r.pit.requested = true;
        if (wetCrossoverTire !== null) {
          r.pit.nextCompound = wetCrossoverTire;
        } else if (currentWetness >= 0.24) {
          r.pit.nextCompound = currentWetness >= 0.66 ? 'wet' : 'intermediate';
        } else {
          const cur = st.tireCompound;
          const remLapsAi = Math.max(1, this.raceLaps - st.lap);
          const remRatio = remLapsAi / Math.max(1, this.raceLaps);
          const tm = r.team.carStats.tireManagement;
          let nextDry: TireCompound =
            tm >= 91
              ? remRatio > 0.62
                ? 'hard'
                : remRatio > 0.32
                  ? 'medium'
                  : 'soft'
              : tm <= 88
                ? remRatio > 0.42
                  ? 'hard'
                  : remRatio > 0.18
                    ? 'medium'
                    : 'soft'
                : remRatio > 0.52
                  ? 'hard'
                  : remRatio > 0.26
                    ? 'medium'
                    : 'soft';
          if (nextDry === cur && r.pit.pitStopsCompleted === 0 && remLapsAi >= 2) {
            nextDry = nextDry === 'medium' ? (remRatio > 0.4 ? 'hard' : 'soft') : 'medium';
          }
          r.pit.nextCompound = nextDry;
        }
      }

      // 피트 진입 판정: AI는 예약 시 자동 진입, 플레이어는 우측 피트 진입로로 직접 차를 뺐을 때만 진입 (예약 무시 통과 허용)
      if (pitStopsEnabled && !st.finished && r.pit.stage === 'NONE') {
        const curS = st.trackProgressT * this.track.totalLength;
        const inEntryWindow =
          curS >= pitEntryWindowStart && curS <= pitEntryWindowEnd && st.cumulativeDistance > 400;

        if (!r.isPlayer && !r.isRemotePlayer) {
          if (r.pit.requested && inEntryWindow) {
            r.pit.stage = 'ENTERING';
            r.pit.unscheduled = false;
            r.pit.crewDelaySec = 0;
            r.pit.crewScramble01 = 1;
            r.pit.servedPenaltySec = 0;
            r.pit.penaltyApplied = false;
            r.pit.preWorkDuration = 0;
            r.pit.qte = createInitialPitQteState();
            const entryS = curS - this.track.totalLength;
            r.pit.sPos = entryS;
            r.pit.entryStartS = entryS;
            r.pit.entryStartLat = st.lateralOffset;
            r.pit.entryStartSlope = this.computePitEntrySlope(st, entryS);
            r.pit.turnInStarted = false;
            r.pit.lateral = st.lateralOffset;
            r.pit.speedMps = Math.max(12, st.speedMps);
            if (!isPostRaceSpectate) {
              this.handleRivalPitEnter(r);
            }
          }
        } else {
          const inEntryLane = this.isInPitEntryLane(st);

          if (inEntryWindow && inEntryLane) {
            const isUnscheduled = !r.pit.requested;
            r.pit.stage = 'ENTERING';
            r.pit.unscheduled = isUnscheduled;
            r.pit.crewDelaySec = isUnscheduled
              ? Math.max(
                  1.5,
                  Math.min(7.0, this.testUnscheduledDelaySec ?? 2.5 + Math.random() * 3.5)
                )
              : 0;
            r.pit.crewScramble01 = isUnscheduled ? 0 : 1;
            r.pit.servedPenaltySec = 0;
            r.pit.penaltyApplied = false;
            r.pit.preWorkDuration = 0;
            r.pit.qte = createInitialPitQteState();
            const entryS = curS - this.track.totalLength;
            r.pit.sPos = entryS;
            r.pit.entryStartS = entryS;
            r.pit.entryStartLat = st.lateralOffset;
            r.pit.entryStartSlope = this.computePitEntrySlope(st, entryS);
            r.pit.turnInStarted = false;
            r.pit.lateral = st.lateralOffset;
            r.pit.speedMps = Math.max(12, st.speedMps);

            if (r.isPlayer) {
              if (isUnscheduled) {
                this.pushAlert(
                  `UNSCHEDULED PIT! 미예약 피트 진입 · 팀원 긴급 출동 (+${r.pit.crewDelaySec.toFixed(1)}s 지연)`,
                  'warn',
                  3.6
                );
                this.pushTeamRadio(
                  `예고 없는 피트인입니다! 팀원들이 타이어를 챙겨 뒤늦게 달려나가고 있습니다! 약 ${r.pit.crewDelaySec.toFixed(1)}초 지연됩니다!`,
                  'urgent',
                  4.8,
                  4,
                  'strategy'
                );
              } else {
                this.pushAlert('PIT ENTRY · 피트레인 진입 감속 중 (목표 80 km/h)', 'info', 2.4);
              }
            }
          }
        }
      }

      // 4단계 피트스톱 진행 중인 차량은 전용 자동 주행·애니메이션·QTE 스텝 실행
      if (r.pit.stage !== 'NONE') {
        const pitInput = r.isPlayer ? playerInput : undefined;
        const pitEv = this.stepRacerPitStop(r, dt, pitInput);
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
        if (st.finished && this.playerCooldownAi) {
          // 플레이어 완주 후 관전 중에는 쿨다운 AI가 트랙을 안전하게 서행 주행
          input = this.playerCooldownAi.computeInput(
            dt,
            st,
            neighbors,
            this.difficulty,
            yellowInSector,
            false,
            currentWetness
          );
        } else {
          input = playerInput;
        }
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
          hazardAheadSlowdown,
          currentWetness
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
      const preStepS = st.trackProgressT * this.track.totalLength;

      const ev = r.physics.step(dt, input, {
        slipstream: st.slipstream,
        drsActive: st.finished ? false : drsNow,
        drsArmed: st.finished ? false : st.drsArmed,
        paceMultiplier: st.finished ? 0.58 : 1.0,
        enableTireWear: !st.finished,
        enableDamage: !st.finished,
        autoHealDamage: false,
        allowRetirement: isFullRace && !st.finished,
        allowTireCliff: !st.finished,
        tireWearScale: this.getSessionTireWearScale(),
        trackLimitsEnabled: !st.finished,
        speedCapMps: slowRem > 0 && !st.finished ? this.racerSlowdownCaps.get(r.id) : undefined,
        raceElapsedSec: this.raceElapsedSec,
        drivingAssist: r.isPlayer && !st.finished ? this.drivingAssist : 'off',
        trackWetness: currentWetness,
        trackTempC: currentTrackTempC,
        enableThermalModel: !st.finished,
        enableMachineTrouble: r.isPlayer && !st.finished && !st.retired,
        allowPitEntryLane: pitStopsEnabled && !st.finished,
      });
      if (r.isPlayer) {
        this.checkPlayerTroubleTransition();
      }

      if (
        r.isPlayer &&
        pitStopsEnabled &&
        !st.finished &&
        r.pit.stage === 'NONE' &&
        r.pit.requested &&
        st.cumulativeDistance > 400
      ) {
        // 피트 예약을 해둔 상태로 본선 주행을 유지해 입구를 지나치면 STAY OUT으로 예약 자동 해제
        const postStepS = st.trackProgressT * this.track.totalLength;
        const passedEntry =
          preStepS >= pitEntryWindowStart - 20 &&
          preStepS <= pitEntryWindowEnd &&
          (postStepS > pitEntryWindowEnd || postStepS < 200);
        if (passedEntry) {
          r.pit.requested = false;
          this.pitStrategy.manualOverride = false;
          this.pushAlert('STAY OUT · 피트 입구 통과 — 피트 예약 자동 해제', 'info', 2.8);
          this.pushTeamRadio(
            '피트 진입로를 지나쳤습니다. 이번 랩 스테이 아웃 처리합니다.',
            'info',
            3.8,
            2,
            'user_ack'
          );
        }
      }

      // 플레이어 본선 주행 시 실측 랩당 타이어 마모율 갱신
      if (
        r.isPlayer &&
        !st.finished &&
        r.pit.stage === 'NONE' &&
        st.cumulativeDistance > this.playerWearAnchorDist + this.track.totalLength * 0.35
      ) {
        const deltaDist = st.cumulativeDistance - this.playerWearAnchorDist;
        const deltaLife = Math.max(0, this.playerWearAnchorLife - st.tireLife);
        const lapsCovered = deltaDist / Math.max(500, this.track.totalLength);
        const sampleWear = Math.min(0.4, deltaLife / Math.max(0.25, lapsCovered));
        this.playerObservedWearPerLap =
          this.playerObservedWearPerLap === null
            ? sampleWear
            : this.playerObservedWearPerLap * 0.65 + sampleWear * 0.35;
        this.playerWearAnchorDist = st.cumulativeDistance;
        this.playerWearAnchorLife = st.tireLife;
      }

      if (r.id === audioFocusId && !st.finished) {
        if (drsNow !== this.prevFocusDrsOpen) {
          this.sfxEvents.push({ type: 'drs_chime', open: drsNow });
          this.prevFocusDrsOpen = drsNow;
        }
      }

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

      if (r.isPlayer && !st.finished) {
        const pSt = r.physics.state;
        this.recordCurrentLapTrace(pSt.trackProgressT, pSt.currentLapTime, pSt.cumulativeDistance);
        this.updateLiveDelta(dt, pSt.trackProgressT, pSt.currentLapTime, pSt.cumulativeDistance);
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

    // 4. Car-to-car collisions (고스트 모드 OFF일 때만 차량 간 물리 충돌 처리)
    if (!this.ghostMode) {
      this.resolveCarCollisions(false);
    }

    // 4.5. 옐로우 플래그 추월 금지, 블루 플래그/DNF, 팀 자동 피트 전략 및 엔지니어 무전 체크
    if (!isPostRaceSpectate) {
      this.checkYellowFlagOvertakes();
      this.updateBlueFlagAndDnf(dt);
      if ((this.phase as SessionPhase) === 'PODIUM') {
        return;
      }
      this.updateTeamStrategy();
      this.updateEngineerRadio(dt);
    }

    // 5. Update live 22-car standings
    this.updateStandings();

    // 6. 플레이어 완주 시 즉시 종료하지 않고 관전(POST_RACE_SPECTATE) 진입, 전원 완주 시 포디움 자동 전환
    if (this.phase === 'RACING' && this.player.physics.state.finished) {
      this.phase = 'POST_RACE_SPECTATE';
      this.pitStrategy.options = null;
      this.pitStrategy.contextSummary = '';
      this.teamRadio = null;
      this.radioQueue = [];
      this.selectDefaultSpectateTarget();
      this.pushAlert(
        `CHECKERED FLAG · P${this.player.position} 완주! 남은 차량 관전 또는 바로 종료를 선택하세요`,
        'drs',
        6.0
      );
    } else if (this.phase === 'POST_RACE_SPECTATE') {
      const unfinishedCount = this.racers.filter(
        (r) => !r.physics.state.finished && !r.physics.state.retired
      ).length;
      if (unfinishedCount === 0) {
        this.postRaceAllFinishedTimer += dt;
        if (this.postRaceAllFinishedTimer >= 2.0) {
          this.finishRaceToPodium();
        }
      } else {
        this.postRaceAllFinishedTimer = 0;
      }
    }
  }

  private getSectorIndex(t: number): 0 | 1 | 2 {
    const [, s2, s3] = this.track.definition.sectors;
    if (t < s2) return 0;
    if (t < s3) return 1;
    return 2;
  }

  /** DNF(리타이어) 발생 차량을 5초간 사고 알림 유지 후 마샬 철수 완료 처리해 트랙·미니맵·옐로우 플래그에서 제거한다. */
  private updateRetiredClearTimers(dt: number): void {
    const CLEAR_DELAY_SEC = 5.0;
    for (const r of this.racers) {
      if (!r.physics.state.retired) {
        if (r.retiredCleared) r.retiredCleared = false;
        this.retiredClearTimers.delete(r.id);
        continue;
      }
      if (r.retiredCleared) continue;
      const elapsed = (this.retiredClearTimers.get(r.id) ?? 0) + dt;
      this.retiredClearTimers.set(r.id, elapsed);
      if (elapsed >= CLEAR_DELAY_SEC) {
        r.retiredCleared = true;
        this.racerIsHazard.set(r.id, false);
        this.slowHazardTimers.set(r.id, 0);
        this.offTrackHazardTimers.set(r.id, 0);
      }
    }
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
      if (s.finished || r.retiredCleared) {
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
    const drsWetBlocked = this.getActiveWeatherState().drsDisabledByWeather;

    for (let i = 0; i < this.racers.length; i++) {
      const r = this.racers[i];
      if (this.isGuestClient && !r.isPlayer) continue;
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

      // 우천 노면(젖음도 25% 이상) 시 FIA 안전 규정에 따라 모든 DRS 개방·무장을 즉시 차단
      if (drsWetBlocked) {
        this.racerArmedDrsZone.set(r.id, -1);
        st.drsArmed = false;
        st.drsActive = false;
        r.prevTrackT = st.trackProgressT;
        continue;
      }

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

  private resolveCarCollisions(onlyQualiOnTrack = false): void {
    const HALF_W = 1.16;
    const HALF_L = 2.68;
    const FWD_OFFSET = 0.25;
    const BROADPHASE_R_SQ = 6.2 * 6.2;

    const isEligible = (r: RaceRacer): boolean => {
      if (r.physics.state.retired) return false;
      if (onlyQualiOnTrack) {
        if (!r.qualiOnTrack || r.qualiInPitExit) return false;
        if (
          r.isPlayer &&
          this.qualiState.subPhase !== 'ON_TRACK' &&
          this.qualiState.subPhase !== 'CHECKERED'
        ) {
          return false;
        }
        return true;
      }
      return r.pit.stage === 'NONE';
    };

    const count = this.racers.length;
    for (let i = 0; i < count; i++) {
      if (!isEligible(this.racers[i])) continue;
      const a = this.racers[i].physics;
      const sa = a.state;
      const fax = Math.sin(sa.yaw);
      const faz = Math.cos(sa.yaw);
      const rax = -faz;
      const raz = fax;
      const cax = sa.x + fax * FWD_OFFSET;
      const caz = sa.z + faz * FWD_OFFSET;

      for (let j = i + 1; j < count; j++) {
        if (!isEligible(this.racers[j])) continue;
        const ra = this.racers[i];
        const rb = this.racers[j];
        // 게스트 로컬 실행 시에는 본인 차량과의 충돌만 판정 (타 차량끼리는 호스트 포즈를 유지)
        if (this.isGuestClient && !ra.isPlayer && !rb.isPlayer) continue;
        // 호스트·원격 게스트 간 직접 접촉 시 소유권 없는 측 좌표는 되감지 않도록 구분
        const aOwnedLocally = !ra.isRemotePlayer && (!this.isGuestClient || ra.isPlayer);
        const bOwnedLocally = !rb.isRemotePlayer && (!this.isGuestClient || rb.isPlayer);
        const a = ra.physics;
        const sb = rb.physics.state;
        const b = rb.physics;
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

        const isCrossPeerContact = this.isMultiplayerSession && (ra.isRemotePlayer || rb.isRemotePlayer || this.isGuestClient);
        const pushScale = isCrossPeerContact ? 0.65 : 1.0;
        const push = minOverlap * 0.52 * pushScale;
        if (aOwnedLocally && bOwnedLocally) {
          sa.x -= minNx * push;
          sa.z -= minNz * push;
          sb.x += minNx * push;
          sb.z += minNz * push;
        } else if (aOwnedLocally) {
          sa.x -= minNx * push * 1.4;
          sa.z -= minNz * push * 1.4;
        } else if (bOwnedLocally) {
          sb.x += minNx * push * 1.4;
          sb.z += minNz * push * 1.4;
        }

        const rvx = sb.vx - sa.vx;
        const rvz = sb.vz - sa.vz;
        const velAlongNormal = rvx * minNx + rvz * minNz;
        if (velAlongNormal < 0) {
          // 멀티플레이 네트워크 시차로 인한 과도한 튕김을 완충하기 위해 임펄스를 65%로 완화
          const impulse = -velAlongNormal * (isCrossPeerContact ? 0.32 : 0.45);
          if (aOwnedLocally) {
            sa.vx -= minNx * impulse;
            sa.vz -= minNz * impulse;
            sa.speedMps = Math.hypot(sa.vx, sa.vz);
          }
          if (bOwnedLocally) {
            sb.vx += minNx * impulse;
            sb.vz += minNz * impulse;
            sb.speedMps = Math.hypot(sb.vx, sb.vz);
          }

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

          if (aOwnedLocally) sa.yaw += yawKickA;
          if (bOwnedLocally) sb.yaw += yawKickB;

          const impactSpeed = -velAlongNormal;
          if (impactSpeed > 4.0) {
            const normImpact = ((impactSpeed - 4.0) / 22) * (isCrossPeerContact ? 0.65 : 1.0);
            const allowRetire = this.mode === 'FULL_RACE' && this.phase === 'RACING';
            if (aOwnedLocally) a.applyImpactDamage(normImpact, allowRetire);
            if (bOwnedLocally) b.applyImpactDamage(normImpact, allowRetire);
            const focusId = this.getAudioFocusRacerId();
            if ((ra.id === focusId || rb.id === focusId) && this.collisionSoundCooldown <= 0) {
              this.sfxEvents.push({ type: 'collision', intensity: normImpact });
              this.collisionSoundCooldown = 0.25;
            }
          }
        }
      }
    }
  }

  /** 미예약 피트 진입 및 페널티 소화 시 2단계 피트 QTE 상태를 초기화한다. */
  private initPlayerPitQte(r: RaceRacer, rawPenaltySec: number): void {
    const pit = r.pit;
    if (!r.isPlayer || (!pit.unscheduled && pit.servedPenaltySec <= 0)) {
      pit.qte = createInitialPitQteState();
      return;
    }

    const reason: PitQteState['reason'] =
      pit.unscheduled && pit.servedPenaltySec > 0
        ? 'BOTH'
        : pit.servedPenaltySec > 0
          ? 'PENALTY'
          : 'UNSCHEDULED';

    // 페널티 총량 및 미예약 여부에 따라 난이도 1~3티어 산정
    let difficultyTier: 1 | 2 | 3 = 1;
    if (rawPenaltySec >= 10 || (pit.unscheduled && rawPenaltySec >= 6)) {
      difficultyTier = 3;
    } else if (rawPenaltySec >= 5 || (pit.unscheduled && rawPenaltySec > 0)) {
      difficultyTier = 2;
    }

    const seqLen = difficultyTier === 3 ? 5 : difficultyTier === 2 ? 4 : 3;
    const dirs: QteDirection[] = ['UP', 'DOWN', 'LEFT', 'RIGHT'];
    let sequence: QteDirection[];
    if (this.testQteSequenceOverride && this.testQteSequenceOverride.length > 0) {
      sequence = this.testQteSequenceOverride.slice(0, seqLen);
      while (sequence.length < seqLen) {
        sequence.push(this.testQteSequenceOverride[sequence.length % this.testQteSequenceOverride.length]);
      }
    } else {
      sequence = [];
      for (let i = 0; i < seqLen; i++) {
        let pick = dirs[Math.floor(Math.random() * dirs.length)];
        if (i > 0 && pick === sequence[i - 1]) {
          pick = dirs[(dirs.indexOf(pick) + 1 + Math.floor(Math.random() * 2)) % dirs.length];
        }
        sequence.push(pick);
      }
    }

    const timingSpeed = difficultyTier === 3 ? 1.32 : difficultyTier === 2 ? 1.05 : 0.78;
    const greenWidth = difficultyTier === 3 ? 0.15 : difficultyTier === 2 ? 0.2 : 0.26;
    const perfectWidth = difficultyTier === 3 ? 0.055 : difficultyTier === 2 ? 0.075 : 0.1;
    const greenCenter = 0.72;

    pit.qte = {
      active: true,
      stage: 'SEQUENCE',
      reason,
      difficultyTier,
      sequence,
      seqIndex: 0,
      seqCompleted: false,
      seqMistakes: 0,
      seqLockoutTimer: 0,
      timingCursor01: 0,
      timingSpeed,
      greenStart01: greenCenter - greenWidth * 0.5,
      greenEnd01: greenCenter + greenWidth * 0.5,
      perfectStart01: greenCenter - perfectWidth * 0.5,
      perfectEnd01: greenCenter + perfectWidth * 0.5,
      timingResult: 'NONE',
      feedbackText:
        pit.servedPenaltySec > 0
          ? '1단계: 방향키 시퀀스 입력 · 페널티 종료 시 [SPACE/A]!'
          : '1단계: 방향키 시퀀스로 크루 출동 가속!',
      feedbackTone: 'neutral',
      feedbackTimer: 0,
      workTimeDeltaSec: 0,
    };
  }

  /** 피트박스 정차 중 2단계 피트 QTE(1단계 방향 시퀀스 -> 2단계 타이밍 바)를 판정한다. */
  private stepPlayerPitQte(r: RaceRacer, dt: number, playerInput?: ControlInput): void {
    const pit = r.pit;
    const qte = pit.qte;
    if (!qte.active || qte.stage === 'NONE' || qte.stage === 'DONE') return;

    qte.feedbackTimer = Math.max(0, qte.feedbackTimer - dt);
    qte.seqLockoutTimer = Math.max(0, qte.seqLockoutTimer - dt);
    const remPre = Math.max(0, pit.preWorkDuration - pit.serviceTimer);

    if (qte.stage === 'SEQUENCE') {
      const dir = playerInput?.qteDirPressed ?? null;
      if (dir && qte.seqLockoutTimer <= 0) {
        const expected = qte.sequence[qte.seqIndex];
        if (dir === expected) {
          qte.seqIndex += 1;
          // 미예약 지연 남은 구간이 있을 때 키 입력당 0.35초 크루 출동 가속 (페널티 의무 정차 시간 침범 금지)
          if (pit.unscheduled && pit.crewDelaySec > 0.5) {
            const availUnscheduled = Math.max(0, pit.preWorkDuration - pit.servedPenaltySec - 0.6);
            const cut = Math.min(0.35, availUnscheduled);
            if (cut > 0) {
              pit.preWorkDuration -= cut;
              pit.serviceDuration -= cut;
            }
          }
          if (qte.seqIndex >= qte.sequence.length) {
            qte.seqCompleted = true;
            qte.workTimeDeltaSec -= 0.4;
            pit.serviceDuration = Math.max(pit.preWorkDuration + 1.4, pit.serviceDuration - 0.4);
            qte.greenStart01 = Math.max(0.05, qte.greenStart01 - 0.015);
            qte.greenEnd01 = Math.min(0.95, qte.greenEnd01 + 0.015);
            qte.stage = 'TIMING';
            qte.timingCursor01 = 0;
            qte.feedbackText = '시퀀스 완료! 교체 -0.4s · 타이밍 바 준비!';
            qte.feedbackTone = 'perfect';
            qte.feedbackTimer = 1.1;
            this.sfxEvents.push({ type: 'qte_feedback', result: 'perfect' });
            return;
          }
          qte.feedbackText =
            pit.unscheduled && pit.servedPenaltySec === 0
              ? '크루 집결 가속 (-0.35s)!'
              : '준비 입력 성공!';
          qte.feedbackTone = 'good';
          qte.feedbackTimer = 0.7;
          this.sfxEvents.push({ type: 'qte_feedback', result: 'hit' });
        } else {
          qte.seqMistakes += 1;
          qte.seqLockoutTimer = 0.25;
          pit.preWorkDuration += 0.25;
          pit.serviceDuration += 0.25;
          qte.feedbackText = '오입력! 크루 혼선 (+0.25s)';
          qte.feedbackTone = 'bad';
          qte.feedbackTimer = 0.8;
          this.sfxEvents.push({ type: 'qte_feedback', result: 'bad' });
        }
      }

      // 사전 대기 종료 직전까지 시퀀스 미완료 시 2단계 타이밍 바로 자동 전환
      const remAfterSeq = Math.max(0, pit.preWorkDuration - pit.serviceTimer);
      if (remAfterSeq <= 1.35 && qte.stage === 'SEQUENCE') {
        qte.stage = 'TIMING';
        qte.timingCursor01 = 0;
        qte.feedbackText = '작업 개시 타이밍 [SPACE / 패드 A]!';
        qte.feedbackTone = 'neutral';
        qte.feedbackTimer = 1.0;
      }
      return;
    }

    if (qte.stage === 'TIMING') {
      if (remPre <= 1.55) {
        qte.timingCursor01 += qte.timingSpeed * dt;
      }

      if (playerInput?.qteActionPressed) {
        if (remPre > 1.55 || qte.timingCursor01 < qte.greenStart01) {
          qte.timingResult = 'EARLY';
          if (pit.servedPenaltySec > 0) {
            pit.preWorkDuration += 2.0;
            pit.serviceDuration += 2.0;
            qte.feedbackText = 'EARLY! FIA 조기 접촉 위반 (+2.0s)';
            this.pushAlert('FIA 조기 접촉 위반! 페널티 소화 중 재정차 +2.0s', 'penalty', 2.8);
            this.pushTeamRadio(
              '너무 빨랐습니다! 페널티 카운트다운 종료 전 접촉으로 FIA 2초 추가 대기입니다!',
              'urgent',
              4.2,
              4,
              'strategy'
            );
          } else {
            pit.serviceDuration += 0.8;
            qte.feedbackText = 'EARLY! 크루 엇갈림 (+0.8s)';
          }
          qte.feedbackTone = 'bad';
          qte.feedbackTimer = 1.6;
          this.sfxEvents.push({ type: 'qte_feedback', result: 'bad' });
          qte.stage = 'DONE';
          return;
        }

        if (qte.timingCursor01 >= qte.perfectStart01 && qte.timingCursor01 <= qte.perfectEnd01) {
          qte.timingResult = 'PERFECT';
          qte.workTimeDeltaSec -= 0.45;
          pit.serviceDuration = Math.max(pit.preWorkDuration + 1.4, pit.serviceDuration - 0.45);
          qte.feedbackText = 'PERFECT RELEASE! 초고속 개시 (-0.45s)';
          qte.feedbackTone = 'perfect';
          qte.feedbackTimer = 1.6;
          this.sfxEvents.push({ type: 'qte_feedback', result: 'perfect' });
          qte.stage = 'DONE';
          return;
        }

        if (qte.timingCursor01 >= qte.greenStart01 && qte.timingCursor01 <= qte.greenEnd01) {
          qte.timingResult = 'GOOD';
          qte.feedbackText = 'GOOD! 정상 작업 개시';
          qte.feedbackTone = 'good';
          qte.feedbackTimer = 1.4;
          this.sfxEvents.push({ type: 'qte_feedback', result: 'good' });
          qte.stage = 'DONE';
          return;
        }

        qte.timingResult = 'MISS';
        pit.serviceDuration += 1.0;
        qte.feedbackText = 'LATE! 크루 반응 지연 (+1.0s)';
        qte.feedbackTone = 'bad';
        qte.feedbackTimer = 1.5;
        this.sfxEvents.push({ type: 'qte_feedback', result: 'bad' });
        qte.stage = 'DONE';
        return;
      }

      // 커서가 끝까지 지나갔거나 사전 대기가 끝날 때까지 미입력 시 MISS 처리
      if (qte.timingCursor01 >= 1.0 || pit.serviceTimer >= pit.preWorkDuration) {
        qte.timingResult = 'MISS';
        pit.serviceDuration += 1.0;
        qte.feedbackText = 'MISS! 입력 시간 초과 (+1.0s)';
        qte.feedbackTone = 'bad';
        qte.feedbackTimer = 1.5;
        this.sfxEvents.push({ type: 'qte_feedback', result: 'bad' });
        qte.stage = 'DONE';
      }
    }
  }

  /** 플레이어·AI 공용 2단계 베지어 개러지 출차(1단계 출구 직진 진출 -> 2단계 3차 베지어 패스트레인 합류)를 계산·적용한다. */
  private stepGarageRollout2Stage(
    r: RaceRacer,
    timer: number,
    dt: number,
    bayS: number
  ): { done: boolean; sPos: number; lat: number; speed: number } {
    const total = this.track.totalLength;
    const pitSign = this.track.getPitSideSign();
    const GARAGE_LAT_EXTRA = 19.4;
    const DOOR_CLEAR_EXTRA = 14.0;
    const FAST_LANE_EXTRA = 5.8;
    const STAGE1_DUR = 1.35;
    const STAGE2_DUR = 2.25;
    const TOTAL_EXIT_DUR = STAGE1_DUR + STAGE2_DUR;
    const prevYaw = r.physics.state.yaw;

    let sNow = bayS;
    let latExtra = GARAGE_LAT_EXTRA;
    let pose = this.sampleTrackPoseAtS(sNow);
    let yaw = Math.atan2(pose.tx, pose.tz) + pitSign * Math.PI * 0.5;
    let speed = 0;
    let steerVisual = 0;

    if (timer <= STAGE1_DUR) {
      const u1 = Math.max(0, Math.min(1, timer / STAGE1_DUR));
      const p1 = u1 * u1 * (1.5 - 0.5 * u1);
      const dp1Dt = (3 * u1 - 1.5 * u1 * u1) / STAGE1_DUR;
      latExtra = GARAGE_LAT_EXTRA - (GARAGE_LAT_EXTRA - DOOR_CLEAR_EXTRA) * p1;
      sNow = bayS;
      pose = this.sampleTrackPoseAtS(sNow);
      yaw = Math.atan2(pose.tx, pose.tz) + pitSign * Math.PI * 0.5;
      speed = (GARAGE_LAT_EXTRA - DOOR_CLEAR_EXTRA) * dp1Dt;
      steerVisual = 0;
    } else {
      const u2 = Math.max(0, Math.min(1, (timer - STAGE1_DUR) / STAGE2_DUR));
      const tau = 0.8333 * u2 + 0.1667 * u2 * u2;
      const dTauDt = (0.8333 + 0.3334 * u2) / STAGE2_DUR;
      const bz = evalCubicBezier2D(
        bayS,
        DOOR_CLEAR_EXTRA,
        bayS,
        8.6,
        bayS + 8.5,
        FAST_LANE_EXTRA,
        bayS + 19.0,
        FAST_LANE_EXTRA,
        tau
      );
      sNow = bz.s;
      latExtra = bz.lat;
      pose = this.sampleTrackPoseAtS(sNow);
      const vx = pose.tx * bz.dsDt + pose.rx * (pitSign * bz.dLatDt);
      const vz = pose.tz * bz.dsDt + pose.rz * (pitSign * bz.dLatDt);
      yaw = Math.hypot(vx, vz) > 1e-5 ? Math.atan2(vx, vz) : Math.atan2(pose.tx, pose.tz);
      speed = Math.hypot(bz.dsDt, bz.dLatDt) * dTauDt;
      const yawRate = normalizeAngle(yaw - prevYaw) / Math.max(0.005, dt);
      steerVisual = Math.max(-0.38, Math.min(0.38, -yawRate * 0.45));
    }

    const latWorld = pitSign * (pose.pitEdgeW + latExtra);
    const wx = pose.x + pose.rx * latWorld;
    const wz = pose.z + pose.rz * latWorld;
    r.physics.stepPitPose(wx, pose.y, wz, yaw, pose.pitch, speed, steerVisual, dt, total + sNow);
    return { done: timer >= TOTAL_EXIT_DUR, sPos: sNow, lat: latWorld, speed };
  }

  /** 플레이어·AI 공용 2단계 개러지 푸시백 입차(피트박스 정차 자세 -> 에이프런 스윙 -> 베이 후진 입차)를 적용한다. */
  private stepGaragePushBack(
    r: RaceRacer,
    timer: number,
    dt: number,
    boxS: number,
    bayS: number,
    garageYaw: number
  ): { done: boolean } {
    const total = this.track.totalLength;
    const pitSign = this.track.getPitSideSign();
    const BOX_LANE_EXTRA = 11.6;
    const DOOR_CLEAR_EXTRA = 14.2;
    const GARAGE_LAT_EXTRA = 19.4;
    const STAGE1_DUR = 1.15;
    const STAGE2_DUR = 1.25;
    const TOTAL_DUR = STAGE1_DUR + STAGE2_DUR;

    let sNow = bayS;
    let latExtra = GARAGE_LAT_EXTRA;
    let pose = this.sampleTrackPoseAtS(bayS);
    let yaw = garageYaw;
    let speedOut = 0;

    if (timer <= STAGE1_DUR) {
      const u1 = Math.max(0, Math.min(1, timer / STAGE1_DUR));
      const s1 = smootherstep01(u1);
      const bz = evalCubicBezier2D(
        boxS,
        BOX_LANE_EXTRA,
        boxS + 2.2,
        BOX_LANE_EXTRA,
        bayS + 1.0,
        13.0,
        bayS,
        DOOR_CLEAR_EXTRA,
        s1
      );
      sNow = bz.s;
      latExtra = bz.lat;
      pose = this.sampleTrackPoseAtS(sNow);
      const baseYaw = Math.atan2(pose.tx, pose.tz);
      yaw = baseYaw + normalizeAngle(garageYaw - baseYaw) * s1;
      speedOut = Math.sin(u1 * Math.PI) * 3.8;
    } else {
      const u2 = Math.max(0, Math.min(1, (timer - STAGE1_DUR) / STAGE2_DUR));
      const s2 = smootherstep01(u2);
      sNow = bayS;
      latExtra = DOOR_CLEAR_EXTRA + (GARAGE_LAT_EXTRA - DOOR_CLEAR_EXTRA) * s2;
      pose = this.sampleTrackPoseAtS(sNow);
      yaw = garageYaw;
      speedOut = Math.sin(u2 * Math.PI) * 3.0;
    }

    const latWorld = pitSign * (pose.pitEdgeW + latExtra);
    const wx = pose.x + pose.rx * latWorld;
    const wz = pose.z + pose.rz * latWorld;
    r.physics.stepPitPose(wx, pose.y, wz, yaw, pose.pitch, speedOut, 0, dt, total + sNow);
    return { done: timer >= TOTAL_DUR };
  }

  /** 풀 레이스 시간제 퀄리파잉(개러지 대기·배속·100% 실물리 AI 출차/주행/피트 복귀·트랙 진화)을 갱신한다. */
  private stepTimedQualifying(
    dt: number,
    playerInput: ControlInput,
    remoteStates?: Map<string, { packet: GuestStatePacket; ageSec: number }>
  ): void {
    const canFastForward =
      !this.isMultiplayerSession &&
      this.qualiState.subPhase === 'GARAGE' &&
      this.qualiState.timeScale > 1;
    const subSteps = canFastForward ? this.qualiState.timeScale : 1;
    const total = this.track.totalLength;
    const pitSign = this.track.getPitSideSign();
    const refLap = this.getReferenceLapSec();
    const FAST_LANE_EXTRA = 5.8;
    const BOX_LANE_EXTRA = 11.6;
    const PIT_WALL_START_S = -185;
    const PIT_LIMIT_RELEASE_S = 25;
    const PIT_WALL_END_S = this.track.getPitWallEndS();
    const PIT_EXIT_END_S = this.track.getPitExitEndS(95);
    const PIT_LIMIT_MPS = 22.2;

    // 다른 차량(호스트·원격 게스트·AI)이 개러지 바로 앞 피트 패스트레인을 지나고 있는지 확인해 연쇄 출차 시 겹침 방지
    const isAiPitExitBlocked = (selfRacer: RaceRacer, myBoxS: number): boolean => {
      if (
        this.qualiState.subPhase === 'PIT_OUT' &&
        this.qualiPitSPos >= myBoxS - 18 &&
        this.qualiPitSPos <= myBoxS + 26
      ) {
        return true;
      }
      for (const o of this.racers) {
        if (o.id === selfRacer.id || o.isPlayer) continue;
        if (o.isRemotePlayer) {
          if (o.qualiInPitExit && !o.qualiOnTrack) {
            const st = o.physics.state;
            const sSigned = st.trackProgressT * total > total * 0.5 ? st.trackProgressT * total - total : st.trackProgressT * total;
            if (sSigned >= myBoxS - 18 && sSigned <= myBoxS + 26) {
              return true;
            }
          }
          continue;
        }
        const os = this.aiQualiStates.get(o.id);
        if (!os) continue;
        if (
          (os.stage === 'PIT_OUT_GARAGE' || os.stage === 'PIT_OUT_LANE') &&
          os.pitSPos >= myBoxS - 18 &&
          os.pitSPos <= myBoxS + 26
        ) {
          return true;
        }
      }
      return false;
    };

    // 피트 패스트레인 주행 중인 차량의 전방 피트 차량 안전 간격 속도 상한
    const getPitLaneAheadCap = (selfRacer: RaceRacer, myS: number, baseV: number): number => {
      let capped = baseV;
      if (
        !selfRacer.isPlayer &&
        (this.qualiState.subPhase === 'PIT_OUT' || this.qualiState.subPhase === 'PIT_IN') &&
        this.qualiPitSPos > myS &&
        this.qualiPitSPos - myS < 14
      ) {
        capped = Math.min(capped, Math.max(0, (this.qualiPitSPos - myS - 6.5) * 2.5));
      }
      for (const o of this.racers) {
        if (o.id === selfRacer.id || o.isPlayer) continue;
        if (o.isRemotePlayer) {
          if (o.qualiInPitExit) {
            const oRawS = o.physics.state.trackProgressT * total;
            const oS = oRawS > total * 0.5 ? oRawS - total : oRawS;
            const gap = oS - myS;
            if (gap > 0 && gap < 14) {
              capped = Math.min(capped, Math.max(0, (gap - 6.5) * 2.5));
            }
          }
          continue;
        }
        const os = this.aiQualiStates.get(o.id);
        if (!os) continue;
        if (
          os.stage === 'PIT_OUT_GARAGE' ||
          os.stage === 'PIT_OUT_LANE' ||
          os.stage === 'PIT_IN_LANE'
        ) {
          const gap = os.pitSPos - myS;
          if (gap > 0 && gap < 14) {
            capped = Math.min(capped, Math.max(0, (gap - 6.5) * 2.5));
          }
        }
      }
      return capped;
    };

    for (let stepIdx = 0; stepIdx < subSteps; stepIdx++) {
      const subDt = dt;
      const prevRemaining = this.qualiState.timeRemainingSec;
      this.qualiElapsedSec += subDt;
      this.qualiState.timeRemainingSec = Math.max(0, this.qualiState.timeRemainingSec - subDt);
      if (prevRemaining > 0 && this.qualiState.timeRemainingSec <= 0) {
        this.qualiPostCheckeredTimer = 0;
        // 체커기 발동 시 아웃랩 주행 중이던 AI는 즉시 인랩으로 전환해 직접 피트로 복귀시킨다 (소멸 금지)
        for (const r of this.racers) {
          if (r.isPlayer || r.isRemotePlayer) continue;
          const aiSt = this.aiQualiStates.get(r.id);
          if (aiSt && aiSt.stage === 'OUT_LAP') {
            aiSt.stage = 'IN_LAP';
            r.qualiRunStage = 'IN_LAP';
          }
        }
        if (this.qualiState.subPhase === 'GARAGE') {
          const anyFlying = this.racers.some(
            (r) =>
              (!r.isPlayer && !r.isRemotePlayer && this.aiQualiStates.get(r.id)?.stage === 'FLYING_LAP') ||
              (r.isRemotePlayer && r.qualiRunStage === 'FLYING_LAP')
          );
          if (anyFlying) {
            this.pushAlert('체커기(CHECKERED)! 주행 중인 차량 완주·피트 복귀 중...', 'warn', 4.0);
          }
        }
      }
      if (this.qualiState.timeRemainingSec <= 0) {
        this.qualiPostCheckeredTimer += subDt;
      }

      const weatherEvents = this.weatherManager.step(subDt, this.qualiState.carsOnTrackCount > 0);
      if (subSteps === 1) {
        this.handleWeatherEvents(weatherEvents);
      }
      const qWeatherState = this.weatherManager.getState();
      const qWet = qWeatherState.trackWetness;
      const qTrackTempC = qWeatherState.trackTempC;

      // 트랙 진화(러버링 인) 갱신
      const baseEvo = this.qualiRound === 1 ? 0.0 : this.qualiRound === 2 ? 0.45 : 0.7;
      const maxEvo = this.qualiRound === 1 ? 0.55 : this.qualiRound === 2 ? 0.8 : 1.0;
      const roundProg = Math.min(
        1,
        this.qualiElapsedSec / Math.max(1, this.qualiState.totalDurationSec)
      );
      const targetEvo = qWet < 0.22 ? baseEvo + (maxEvo - baseEvo) * roundProg : Math.max(0, baseEvo * 0.5);
      this.qualiState.trackEvolution01 +=
        (targetEvo - this.qualiState.trackEvolution01) * Math.min(1, subDt * 0.45);

      // 현재 트랙 주행 중인 모든 차량(본선 구간 한정)으로 AiNeighborInfo 구성
      const qualiNeighbors: AiNeighborInfo[] = [];
      if (
        (this.qualiState.subPhase === 'ON_TRACK' || this.qualiState.subPhase === 'CHECKERED') &&
        !this.player.qualiInPitExit
      ) {
        const ps = this.player.physics.state;
        qualiNeighbors.push({
          x: ps.x,
          z: ps.z,
          splineIndex: ps.splineIndex,
          lateralOffset: ps.lateralOffset,
          lateralSpeed: ps.lateralSpeed,
          speedMps: ps.speedMps,
          cumulativeDistance: ps.cumulativeDistance,
          trackProgressT: ps.trackProgressT,
          isHazard: false,
          isFlyingQuali: this.qualiState.runStage === 'FLYING_LAP',
        });
      }
      for (const r of this.racers) {
        if (r.isPlayer || !r.qualiOnTrack || r.qualiInPitExit || r.physics.state.retired) continue;
        const st = r.physics.state;
        qualiNeighbors.push({
          x: st.x,
          z: st.z,
          splineIndex: st.splineIndex,
          lateralOffset: st.lateralOffset,
          lateralSpeed: st.lateralSpeed,
          speedMps: st.speedMps,
          cumulativeDistance: st.cumulativeDistance,
          trackProgressT: st.trackProgressT,
          isHazard: false,
          isFlyingQuali: r.qualiRunStage === 'FLYING_LAP',
        });
      }

      // 1) 모든 AI 차량 100% 실물리 + 실제 개러지/피트 입출차 상태 머신 갱신
      let onTrackCount =
        this.player.qualiEliminatedRound === 0 &&
        (this.qualiState.subPhase === 'ON_TRACK' || this.qualiState.subPhase === 'CHECKERED')
          ? 1
          : 0;

      for (const r of this.racers) {
        if (r.isPlayer || r.isRemotePlayer || r.qualiEliminatedRound > 0) continue;
        const aiSt = this.aiQualiStates.get(r.id);
        if (!aiSt) {
          this.placeRacerInGarage(r);
          continue;
        }
        const aiTeamIdx = r.pit.teamIndex;
        const aiBoxS = getTeamPitBoxS(aiTeamIdx);
        const aiBayS = aiBoxS + (r.garageBaySlot === 0 ? 2.2 : -2.2);

        if (aiSt.stage === 'GARAGE') {
          this.placeRacerInGarage(r);
          if (
            this.qualiState.timeRemainingSec > 25 &&
            aiSt.nextLaunchIdx < aiSt.launchTimes.length &&
            this.qualiElapsedSec >= aiSt.launchTimes[aiSt.nextLaunchIdx] &&
            !isAiPitExitBlocked(r, aiBoxS)
          ) {
            aiSt.nextLaunchIdx++;
            aiSt.stage = 'PIT_OUT_GARAGE';
            aiSt.pitTimer = 0;
            aiSt.pitSPos = aiBayS;
            aiSt.pitLat = pitSign * (this.getTeamGaragePose(aiTeamIdx, r.garageBaySlot).pitEdgeW + 19.4);
            aiSt.pitSpeed = 0;
            aiSt.lapStartedFromSF = false;
            const aiTire: TireCompound =
              qWet >= 0.65 ? 'wet' : qWet >= 0.22 ? 'intermediate' : aiSt.compound;
            r.physics.setTireCompound(aiTire);
            r.qualiInPitExit = true;
            r.qualiOnTrack = false;
            r.qualiRunStage = 'OUT_LAP';
          }
          continue;
        }

        if (aiSt.stage === 'PIT_OUT_GARAGE') {
          onTrackCount++;
          aiSt.pitTimer += subDt;
          r.qualiInPitExit = true;
          r.qualiOnTrack = false;
          r.qualiRunStage = 'OUT_LAP';
          const res = this.stepGarageRollout2Stage(r, aiSt.pitTimer, subDt, aiBayS);
          aiSt.pitSPos = res.sPos;
          aiSt.pitLat = res.lat;
          aiSt.pitSpeed = res.speed;
          if (res.done) {
            aiSt.stage = 'PIT_OUT_LANE';
          }
          continue;
        }

        if (aiSt.stage === 'PIT_OUT_LANE') {
          onTrackCount++;
          r.qualiInPitExit = true;
          r.qualiOnTrack = false;
          r.qualiRunStage = this.qualiState.timeRemainingSec > 0 ? 'OUT_LAP' : 'IN_LAP';
          const limitReleased = aiSt.pitSPos >= PIT_LIMIT_RELEASE_S;
          const merging = aiSt.pitSPos >= PIT_WALL_END_S;
          const rawV = limitReleased ? 44 : PIT_LIMIT_MPS;
          const capV = getPitLaneAheadCap(r, aiSt.pitSPos, rawV);
          if (capV < aiSt.pitSpeed) {
            aiSt.pitSpeed += (capV - aiSt.pitSpeed) * Math.min(1, subDt * 6.5);
          } else {
            aiSt.pitSpeed = Math.min(capV, aiSt.pitSpeed + 13.5 * subDt);
          }
          aiSt.pitSPos += aiSt.pitSpeed * subDt;
          const pose = this.sampleTrackPoseAtS(aiSt.pitSPos);
          let dLatDs = 0;
          if (merging) {
            const span = Math.max(10, PIT_EXIT_END_S - PIT_WALL_END_S);
            const u = Math.max(0, Math.min(1, (aiSt.pitSPos - PIT_WALL_END_S) / span));
            const su = smootherstep01(u);
            const dSu = smootherstepDeriv01(u) / span;
            const startLat = pitSign * (pose.pitEdgeW + FAST_LANE_EXTRA);
            const endLat = pitSign * (pose.pitEdgeW - 2.0);
            aiSt.pitLat = startLat + (endLat - startLat) * su;
            dLatDs = (endLat - startLat) * dSu;
          } else {
            aiSt.pitLat = pitSign * (pose.pitEdgeW + FAST_LANE_EXTRA);
          }
          const wx = pose.x + pose.rx * aiSt.pitLat;
          const wz = pose.z + pose.rz * aiSt.pitLat;
          const vx = pose.tx + pose.rx * dLatDs;
          const vz = pose.tz + pose.rz * dLatDs;
          const targetYaw = Math.atan2(vx, vz);
          const prevYaw = r.physics.state.yaw;
          const smoothYaw = prevYaw + normalizeAngle(targetYaw - prevYaw) * Math.min(1, subDt * 14);
          const yawRate = normalizeAngle(smoothYaw - prevYaw) / Math.max(0.005, subDt);
          const steerVis = Math.max(-0.36, Math.min(0.36, -yawRate * 0.45));
          r.physics.stepPitPose(wx, pose.y, wz, smoothYaw, pose.pitch, aiSt.pitSpeed, steerVis, subDt, total + aiSt.pitSPos);

          if (aiSt.pitSPos >= PIT_EXIT_END_S) {
            const exitPose = this.sampleTrackPoseAtS(PIT_EXIT_END_S);
            r.physics.placeAtTrackS(
              PIT_EXIT_END_S,
              pitSign * (exitPose.pitEdgeW - 2.0),
              Math.max(36, aiSt.pitSpeed),
              PIT_EXIT_END_S
            );
            r.prevTrackT = r.physics.state.trackProgressT;
            r.qualiInPitExit = false;
            r.qualiOnTrack = true;
            r.qualiPhysicsActive = true;
            aiSt.lapStartedFromSF = false;
            aiSt.stage = this.qualiState.timeRemainingSec > 0 ? 'OUT_LAP' : 'IN_LAP';
            r.qualiRunStage = aiSt.stage;
          }
          continue;
        }

        if (aiSt.stage === 'OUT_LAP' || aiSt.stage === 'FLYING_LAP' || aiSt.stage === 'IN_LAP') {
          onTrackCount++;
          r.qualiInPitExit = false;
          r.qualiOnTrack = true;
          r.qualiPhysicsActive = true;
          r.qualiRunStage = aiSt.stage;

          const aiTire: TireCompound =
            qWet >= 0.65 ? 'wet' : qWet >= 0.22 ? 'intermediate' : aiSt.compound;
          r.physics.setTireCompound(aiTire);

          const prevS = r.prevTrackT * total;
          const aiInput = r.ai
            ? r.ai.computeInput(
                subDt,
                r.physics.state,
                qualiNeighbors,
                this.difficulty,
                false,
                false,
                qWet,
                aiSt.stage
              )
            : {
                steer: 0,
                throttle: 0.4,
                brake: 0,
                shiftUpPressed: false,
                shiftDownPressed: false,
                cameraTogglePressed: false,
                lineTogglePressed: false,
                gearModeTogglePressed: false,
                resetPressed: false,
                pausePressed: false,
                activeDevice: 'keyboard' as const,
                anyInputTriggered: false,
              };
          const aiEv = r.physics.step(subDt, aiInput, {
            trackLimitsEnabled: false,
            enableTireWear: true,
            tireWearScale: 1.0,
            enableDamage: !this.ghostMode,
            trackWetness: qWet,
            trackTempC: qTrackTempC,
            enableThermalModel: true,
            trackEvolutionGripBonus: this.qualiState.trackEvolution01 * 0.018,
          });
          const curS = r.physics.state.trackProgressT * total;

          if (aiEv?.type === 'lap_complete') {
            if (aiSt.stage === 'OUT_LAP') {
              // 아웃랩 통과 시점부터만 실제 어택 랩 계측 시작 (부분 랩 오기록 원천 차단)
              aiSt.stage = this.qualiState.timeRemainingSec > 0 ? 'FLYING_LAP' : 'IN_LAP';
              r.qualiRunStage = aiSt.stage;
              aiSt.lapStartedFromSF = aiSt.stage === 'FLYING_LAP';
              aiSt.flyingLapStartCum = r.physics.state.cumulativeDistance;
            } else if (aiSt.stage === 'FLYING_LAP' && aiEv.lapTime !== undefined) {
              const lapDist = r.physics.state.cumulativeDistance - aiSt.flyingLapStartCum;
              if (
                aiSt.lapStartedFromSF &&
                lapDist >= total * 0.9 &&
                aiEv.lapTime >= refLap * 0.72
              ) {
                const evoBonus = 1 - this.qualiState.trackEvolution01 * 0.012;
                const realLapTime = aiEv.lapTime * evoBonus;
                r.qualiTimeSec =
                  r.qualiTimeSec === null ? realLapTime : Math.min(r.qualiTimeSec, realLapTime);
                this.sortQualiLiveStandings();
              }
              aiSt.lapStartedFromSF = false;
              aiSt.stage = 'IN_LAP';
              r.qualiRunStage = 'IN_LAP';
            }
          }

          // IN_LAP AI가 피트 진입 구간에 도달하면 직접 피트레인으로 진입 (순간 소멸 금지)
          const pitInStart = total + Math.min(-256, this.track.getPitEntryStartS(-255) + 8);
          const pitInEnd = total - 185;
          const enteredPitWindow =
            (curS >= pitInStart && curS <= pitInEnd) ||
            (prevS < pitInEnd && curS > pitInEnd && prevS > total * 0.5);
          if (aiSt.stage === 'IN_LAP' && enteredPitWindow) {
            const st = r.physics.state;
            const entryS = Math.min(-188, curS - total);
            aiSt.stage = 'PIT_IN_LANE';
            aiSt.pitSPos = entryS;
            aiSt.pitEntryStartS = entryS;
            aiSt.pitEntryStartLat = st.lateralOffset;
            aiSt.pitEntrySlope = this.computePitEntrySlope(st, entryS);
            aiSt.pitLat = st.lateralOffset;
            aiSt.pitSpeed = Math.max(12, st.speedMps);
            aiSt.turnInStarted = false;
            r.qualiOnTrack = false;
            r.qualiInPitExit = true;
            r.qualiPhysicsActive = false;
          }
          r.prevTrackT = r.physics.state.trackProgressT;
          continue;
        }

        if (aiSt.stage === 'PIT_IN_LANE') {
          r.qualiOnTrack = false;
          r.qualiInPitExit = true;
          r.qualiRunStage = 'IN_LAP';
          if (aiSt.pitSPos < PIT_WALL_START_S) {
            const remToLimit = Math.max(2.0, PIT_WALL_START_S - aiSt.pitSPos);
            if (aiSt.pitSpeed > PIT_LIMIT_MPS) {
              const decel = Math.max(7, Math.min(34, (aiSt.pitSpeed * aiSt.pitSpeed - PIT_LIMIT_MPS * PIT_LIMIT_MPS) / (2 * remToLimit)));
              aiSt.pitSpeed = Math.max(PIT_LIMIT_MPS, aiSt.pitSpeed - decel * subDt);
            } else {
              aiSt.pitSpeed += (PIT_LIMIT_MPS - aiSt.pitSpeed) * Math.min(1, subDt * 3.5);
            }
            aiSt.pitSPos += aiSt.pitSpeed * subDt;
            const pose = this.sampleTrackPoseAtS(aiSt.pitSPos);
            const span = Math.max(12, PIT_WALL_START_S - aiSt.pitEntryStartS);
            const uRaw = Math.max(0, Math.min(1, (aiSt.pitSPos - aiSt.pitEntryStartS) / span));
            const herm = evalCubicHermite1D(
              aiSt.pitEntryStartLat,
              aiSt.pitEntrySlope * span,
              pitSign * (pose.pitEdgeW + FAST_LANE_EXTRA),
              0,
              uRaw
            );
            aiSt.pitLat = herm.value;
            const dLatDs = herm.deriv / span;
            const wx = pose.x + pose.rx * aiSt.pitLat;
            const wz = pose.z + pose.rz * aiSt.pitLat;
            const vx = pose.tx + pose.rx * dLatDs;
            const vz = pose.tz + pose.rz * dLatDs;
            const targetYaw = Math.atan2(vx, vz);
            const prevYaw = r.physics.state.yaw;
            const smoothYaw = prevYaw + normalizeAngle(targetYaw - prevYaw) * Math.min(1, subDt * 14);
            const yawRate = normalizeAngle(smoothYaw - prevYaw) / Math.max(0.005, subDt);
            const steerVis = Math.max(-0.36, Math.min(0.36, -yawRate * 0.45));
            r.physics.stepPitPose(wx, pose.y, wz, smoothYaw, pose.pitch, aiSt.pitSpeed, steerVis, subDt, total + aiSt.pitSPos);
          } else {
            const distToBox = Math.max(0, aiBoxS - aiSt.pitSPos);
            const desiredV = getPitLaneAheadCap(r, aiSt.pitSPos, Math.min(PIT_LIMIT_MPS, Math.sqrt(2 * 6.5 * distToBox)));
            aiSt.pitSpeed += (desiredV - aiSt.pitSpeed) * Math.min(1, subDt * 6.5);
            aiSt.pitSPos = Math.min(aiBoxS, aiSt.pitSPos + aiSt.pitSpeed * subDt);
            const pose = this.sampleTrackPoseAtS(aiSt.pitSPos);
            let dLatDs = 0;
            if (distToBox <= 24) {
              if (!aiSt.turnInStarted) {
                aiSt.turnInStarted = true;
                aiSt.turnInStartLat = aiSt.pitLat;
              }
              const TURN_START_DIST = 24.0;
              const STRAIGHT_ALIGN_DIST = 2.5;
              const turnSpan = TURN_START_DIST - STRAIGHT_ALIGN_DIST;
              const boxTargetLat = pitSign * (pose.pitEdgeW + BOX_LANE_EXTRA);
              const uTurn = Math.max(0, Math.min(1, (TURN_START_DIST - distToBox) / turnSpan));
              const su = smootherstep01(uTurn);
              const dSuDs = distToBox <= STRAIGHT_ALIGN_DIST ? 0 : smootherstepDeriv01(uTurn) / turnSpan;
              aiSt.pitLat = aiSt.turnInStartLat + (boxTargetLat - aiSt.turnInStartLat) * su;
              dLatDs = (boxTargetLat - aiSt.turnInStartLat) * dSuDs;
            } else {
              const fastLat = pitSign * (pose.pitEdgeW + FAST_LANE_EXTRA);
              const latDiff = fastLat - aiSt.pitLat;
              aiSt.pitLat += latDiff * Math.min(1, subDt * 6.0);
              dLatDs = Math.max(-0.18, Math.min(0.18, latDiff * 0.08));
            }
            const wx = pose.x + pose.rx * aiSt.pitLat;
            const wz = pose.z + pose.rz * aiSt.pitLat;
            const vx = pose.tx + pose.rx * dLatDs;
            const vz = pose.tz + pose.rz * dLatDs;
            const targetYaw = Math.atan2(vx, vz);
            const prevYaw = r.physics.state.yaw;
            const smoothYaw = prevYaw + normalizeAngle(targetYaw - prevYaw) * Math.min(1, subDt * 14);
            const yawRate = normalizeAngle(smoothYaw - prevYaw) / Math.max(0.005, subDt);
            const steerVis = Math.max(-0.36, Math.min(0.36, -yawRate * 0.45));
            r.physics.stepPitPose(wx, pose.y, wz, smoothYaw, pose.pitch, aiSt.pitSpeed, steerVis, subDt, total + aiSt.pitSPos);

            if (distToBox <= 0.35 || (distToBox < 1.0 && aiSt.pitSpeed < 0.35)) {
              aiSt.stage = 'PIT_IN_BOX_HOLD';
              aiSt.pitTimer = 0;
              aiSt.pitSPos = aiBoxS;
              aiSt.pitLat = pitSign * (pose.pitEdgeW + BOX_LANE_EXTRA);
              aiSt.pitSpeed = 0;
            }
          }
          continue;
        }

        if (aiSt.stage === 'PIT_IN_BOX_HOLD') {
          aiSt.pitTimer += subDt;
          const pose = this.sampleTrackPoseAtS(aiBoxS);
          const boxWorldLat = pitSign * (pose.pitEdgeW + BOX_LANE_EXTRA);
          const wx = pose.x + pose.rx * boxWorldLat;
          const wz = pose.z + pose.rz * boxWorldLat;
          const yaw = Math.atan2(pose.tx, pose.tz);
          const uHold = Math.min(1, aiSt.pitTimer / 0.9);
          r.pit.crewApproach01 = 0.35 + 0.65 * uHold;
          r.pit.jackLiftM = 0.08 * uHold;
          r.physics.stepPitPose(wx, pose.y, wz, yaw, pose.pitch, 0, 0, subDt, total + aiBoxS);
          if (aiSt.pitTimer >= 0.9) {
            aiSt.stage = 'PIT_IN_GARAGE';
            aiSt.pitTimer = 0;
          }
          continue;
        }

        // PIT_IN_GARAGE: 피트박스 -> 개러지 베이 2단계 푸시백 입차
        aiSt.pitTimer += subDt;
        const gPose = this.getTeamGaragePose(aiTeamIdx, r.garageBaySlot);
        const uPush = Math.min(1, aiSt.pitTimer / 2.4);
        r.pit.crewApproach01 = Math.max(0, 1 - uPush * 1.4);
        r.pit.jackLiftM = uPush > 0.85 ? 0.08 * (1 - (uPush - 0.85) / 0.15) : 0.08;
        const pushRes = this.stepGaragePushBack(r, aiSt.pitTimer, subDt, aiBoxS, aiBayS, gPose.yaw);
        if (pushRes.done) {
          this.placeRacerInGarage(r);
          aiSt.stage = 'GARAGE';
        }
      }
      // 1.5) 원격 게스트는 본인 PC에서 로컬 계산한 시간제 퀄리 상태를 반영
      if (this.isMultiplayerSession) {
        for (const r of this.racers) {
          if (!r.isRemotePlayer) continue;
          if (r.qualiEliminatedRound > 0) {
            this.placeRacerInGarage(r);
            r.qualiOnTrack = false;
            r.qualiInPitExit = false;
            continue;
          }
          this.applyRemoteGuestStateToRacer(r, remoteStates?.get(r.id), subDt);
          if (r.qualiOnTrack || r.qualiInPitExit) {
            onTrackCount++;
          }
        }
      }
      this.qualiState.carsOnTrackCount = onTrackCount;

      // 2) 호스트/솔로 본인 차량 시간제 퀄리파잉 상태 머신 처리
      if (this.stepPlayerTimedQuali(subDt, playerInput, qWet, qTrackTempC)) {
        return;
      }

      // 실물리 모드에서 본선 트랙 주행 중인 차량 간 물리 충돌 처리
      if (!this.ghostMode && onTrackCount >= 2) {
        this.resolveCarCollisions(true);
      }

      // 세션 타이머 종료 판정: 주행 중인 어택 랩 완주 및 피트 복귀를 보장하며, 차량이 트랙 위에서 사라지지 않도록 처리
      if (this.qualiState.timeRemainingSec <= 0) {
        if (this.player.qualiEliminatedRound === 0 && this.qualiState.subPhase === 'ON_TRACK') {
          this.qualiState.subPhase = 'CHECKERED';
          this.pushAlert(
            this.qualiState.runStage === 'FLYING_LAP'
              ? '체커기(CHECKERED)! 어택 랩 완주 또는 피트레인 진입 시 종료됩니다'
              : '체커기(CHECKERED)! 피트레인으로 진입하면 개러지 복귀 후 종료됩니다',
            'warn',
            4.0
          );
        } else {
          const hostBusy =
            this.player.qualiEliminatedRound === 0 &&
            (this.qualiState.subPhase === 'ON_TRACK' ||
              this.qualiState.subPhase === 'CHECKERED' ||
              this.qualiState.subPhase === 'PIT_IN' ||
              this.qualiState.subPhase === 'PIT_OUT');
          let remoteHumanBusy = false;
          if (this.isMultiplayerSession) {
            for (const r of this.racers) {
              if (!r.isRemotePlayer || r.qualiEliminatedRound > 0) continue;
              const rs = remoteStates?.get(r.id)?.packet;
              if (rs ? rs.qualiSubPhase !== 'GARAGE' : (r.qualiOnTrack || r.qualiInPitExit)) {
                remoteHumanBusy = true;
                break;
              }
            }
          }
          if (!hostBusy && !remoteHumanBusy) {
            let aiFlying = false;
            let aiReturning = false;
            for (const r of this.racers) {
              if (r.isPlayer || r.isRemotePlayer || r.qualiEliminatedRound > 0) continue;
              const st = this.aiQualiStates.get(r.id)?.stage;
              if (st === 'FLYING_LAP' || st === 'OUT_LAP') aiFlying = true;
              else if (st === 'IN_LAP' || st === 'PIT_IN_LANE' || st === 'PIT_IN_BOX_HOLD' || st === 'PIT_IN_GARAGE') {
                aiReturning = true;
              }
            }
            const finishNow =
              (!aiFlying && !aiReturning) ||
              (!aiFlying && this.qualiPostCheckeredTimer >= 3.0) ||
              this.qualiPostCheckeredTimer >= 95;
            if (finishNow) {
              this.finalizeQualifyingGrid();
              return;
            }
          }
        }
      }
    }
  }

  /** 공용(솔로·호스트·게스트): 본인 차량의 시간제 퀄리파잉 개러지/피트출차/온트랙/피트복귀 상태를 진행한다. */
  private stepPlayerTimedQuali(
    subDt: number,
    playerInput: ControlInput,
    qWet: number,
    qTrackTempC = 34
  ): boolean {
    const total = this.track.totalLength;
    const pitSign = this.track.getPitSideSign();
    const FAST_LANE_EXTRA = 5.8;
    const BOX_LANE_EXTRA = 11.6;
    const PIT_WALL_START_S = -185;
    const PIT_LIMIT_RELEASE_S = 25;
    const PIT_WALL_END_S = this.track.getPitWallEndS();
    const PIT_EXIT_END_S = this.track.getPitExitEndS(95);
    const PIT_LIMIT_MPS = 22.2;
    const tIdx = this.player.pit.teamIndex;
    const boxS = getTeamPitBoxS(tIdx);
    const bayS = boxS + (this.player.garageBaySlot === 0 ? 2.2 : -2.2);

    if (this.player.qualiEliminatedRound > 0) {
      this.qualiState.subPhase = 'GARAGE';
      this.qualiState.runStage = 'GARAGE';
      this.qualiState.garageExitProgress = 0;
      this.qualiState.garageReturnProgress = 0;
      this.player.qualiOnTrack = false;
      this.player.qualiInPitExit = false;
      this.placeRacerInGarage(this.player);
      return false;
    }
    if (this.qualiState.subPhase === 'GARAGE') {
      this.qualiState.garageExitProgress = 0;
      this.qualiState.garageReturnProgress = 0;
      this.placeRacerInGarage(this.player);
      return false;
    }
    if (this.qualiState.subPhase === 'PIT_OUT') {
      this.player.qualiInPitExit = true;
      this.player.qualiOnTrack = false;
      if (this.qualiPitSubStage === 'GARAGE_EXIT') {
        this.qualiPitTimer += subDt;
        this.qualiState.garageExitProgress = Math.min(1, this.qualiPitTimer / 3.6);
        const res = this.stepGarageRollout2Stage(this.player, this.qualiPitTimer, subDt, bayS);
        this.qualiPitSPos = res.sPos;
        this.qualiPitLat = res.lat;
        this.qualiPitSpeed = res.speed;
        if (res.done) {
          this.qualiState.garageExitProgress = 1;
          this.qualiPitSubStage = 'EXITING';
        }
      } else {
        this.qualiState.garageExitProgress = 1;
        const limitReleased = this.qualiPitSPos >= PIT_LIMIT_RELEASE_S;
        const merging = this.qualiPitSPos >= PIT_WALL_END_S;
        const targetSpeed = limitReleased ? 44 : PIT_LIMIT_MPS;
        this.qualiPitSpeed = Math.min(targetSpeed, this.qualiPitSpeed + 13.5 * subDt);
        this.qualiPitSPos += this.qualiPitSpeed * subDt;
        const pose = this.sampleTrackPoseAtS(this.qualiPitSPos);

        let dLatDs = 0;
        if (merging) {
          const span = Math.max(10, PIT_EXIT_END_S - PIT_WALL_END_S);
          const u = Math.max(0, Math.min(1, (this.qualiPitSPos - PIT_WALL_END_S) / span));
          const su = smootherstep01(u);
          const dSu = smootherstepDeriv01(u) / span;
          const startLat = pitSign * (pose.pitEdgeW + FAST_LANE_EXTRA);
          const endLat = pitSign * (pose.pitEdgeW - 2.0);
          this.qualiPitLat = startLat + (endLat - startLat) * su;
          dLatDs = (endLat - startLat) * dSu;
        } else {
          this.qualiPitLat = pitSign * (pose.pitEdgeW + FAST_LANE_EXTRA);
        }

        const wx = pose.x + pose.rx * this.qualiPitLat;
        const wz = pose.z + pose.rz * this.qualiPitLat;
        const vx = pose.tx + pose.rx * dLatDs;
        const vz = pose.tz + pose.rz * dLatDs;
        const targetYaw = Math.atan2(vx, vz);
        const prevYaw = this.player.physics.state.yaw;
        const smoothYaw = prevYaw + normalizeAngle(targetYaw - prevYaw) * Math.min(1, subDt * 14);
        const yawRate = normalizeAngle(smoothYaw - prevYaw) / Math.max(0.005, subDt);
        const steerVisual = Math.max(-0.36, Math.min(0.36, -yawRate * 0.45));
        this.player.physics.stepPitPose(
          wx,
          pose.y,
          wz,
          smoothYaw,
          pose.pitch,
          this.qualiPitSpeed,
          steerVisual,
          subDt,
          total + this.qualiPitSPos
        );

        if (this.qualiPitSPos >= PIT_EXIT_END_S) {
          const exitPose = this.sampleTrackPoseAtS(PIT_EXIT_END_S);
          const fitted = this.tireInventory.getFittedSet();
          this.player.physics.placeAtTrackS(
            PIT_EXIT_END_S,
            pitSign * (exitPose.pitEdgeW - 2.0),
            Math.max(36, this.qualiPitSpeed),
            PIT_EXIT_END_S
          );
          if (fitted) {
            this.player.physics.setTireSet(fitted.compound, fitted.life);
          }
          this.player.prevTrackT = this.player.physics.state.trackProgressT;
          this.qualiState.subPhase = this.qualiState.timeRemainingSec > 0 ? 'ON_TRACK' : 'CHECKERED';
          this.qualiState.runStage = 'OUT_LAP';
          this.player.qualiInPitExit = false;
          this.player.qualiOnTrack = true;
          this.player.qualiRunStage = 'OUT_LAP';
          this.pushAlert('PIT EXIT 완료 · 아웃랩(OUT LAP) 시작 — S/F 통과 시 어택 랩 계측!', 'info', 3.2);
        }
      }
      return false;
    }

    if (this.qualiState.subPhase === 'PIT_IN') {
      this.player.qualiInPitExit = true;
      this.player.qualiOnTrack = false;
      if (this.qualiPitSubStage === 'ENTERING') {
        const remToLimit = Math.max(2.0, PIT_WALL_START_S - this.qualiPitSPos);
        if (this.qualiPitSpeed > PIT_LIMIT_MPS) {
          const decel = Math.max(7, Math.min(34, (this.qualiPitSpeed * this.qualiPitSpeed - PIT_LIMIT_MPS * PIT_LIMIT_MPS) / (2 * remToLimit)));
          this.qualiPitSpeed = Math.max(PIT_LIMIT_MPS, this.qualiPitSpeed - decel * subDt);
        } else {
          this.qualiPitSpeed += (PIT_LIMIT_MPS - this.qualiPitSpeed) * Math.min(1, subDt * 3.5);
        }
        this.qualiPitSPos += this.qualiPitSpeed * subDt;
        const pose = this.sampleTrackPoseAtS(this.qualiPitSPos);
        const span = Math.max(12, PIT_WALL_START_S - this.qualiPitEntryStartS);
        const uRaw = Math.max(0, Math.min(1, (this.qualiPitSPos - this.qualiPitEntryStartS) / span));
        const herm = evalCubicHermite1D(
          this.qualiPitEntryStartLat,
          this.qualiPitEntrySlope * span,
          pitSign * (pose.pitEdgeW + FAST_LANE_EXTRA),
          0,
          uRaw
        );
        this.qualiPitLat = herm.value;
        const dLatDs = herm.deriv / span;
        const wx = pose.x + pose.rx * this.qualiPitLat;
        const wz = pose.z + pose.rz * this.qualiPitLat;
        const vx = pose.tx + pose.rx * dLatDs;
        const vz = pose.tz + pose.rz * dLatDs;
        const targetYaw = Math.atan2(vx, vz);
        const prevYaw = this.player.physics.state.yaw;
        const smoothYaw = prevYaw + normalizeAngle(targetYaw - prevYaw) * Math.min(1, subDt * 14);
        const yawRate = normalizeAngle(smoothYaw - prevYaw) / Math.max(0.005, subDt);
        const steerVisual = Math.max(-0.36, Math.min(0.36, -yawRate * 0.45));
        this.player.physics.stepPitPose(
          wx,
          pose.y,
          wz,
          smoothYaw,
          pose.pitch,
          this.qualiPitSpeed,
          steerVisual,
          subDt,
          total + this.qualiPitSPos
        );
        if (this.qualiPitSPos >= PIT_WALL_START_S) {
          this.qualiPitSubStage = 'TO_BOX_STOP';
          this.qualiPitTimer = 0;
          this.player.pit.turnInStarted = false;
        }
      } else if (this.qualiPitSubStage === 'TO_BOX_STOP') {
        const distToBox = Math.max(0, boxS - this.qualiPitSPos);
        const desiredV = Math.min(PIT_LIMIT_MPS, Math.sqrt(2 * 6.5 * distToBox));
        this.qualiPitSpeed += (desiredV - this.qualiPitSpeed) * Math.min(1, subDt * 6.5);
        this.qualiPitSPos = Math.min(boxS, this.qualiPitSPos + this.qualiPitSpeed * subDt);
        const pose = this.sampleTrackPoseAtS(this.qualiPitSPos);

        let dLatDs = 0;
        if (distToBox <= 24) {
          if (!this.player.pit.turnInStarted) {
            this.player.pit.turnInStarted = true;
            this.player.pit.turnInStartLat = this.qualiPitLat;
          }
          const TURN_START_DIST = 24.0;
          const STRAIGHT_ALIGN_DIST = 2.5;
          const turnSpan = TURN_START_DIST - STRAIGHT_ALIGN_DIST;
          const boxTargetLat = pitSign * (pose.pitEdgeW + BOX_LANE_EXTRA);
          const uTurn = Math.max(0, Math.min(1, (TURN_START_DIST - distToBox) / turnSpan));
          const su = smootherstep01(uTurn);
          const dSuDs = distToBox <= STRAIGHT_ALIGN_DIST ? 0 : smootherstepDeriv01(uTurn) / turnSpan;
          this.qualiPitLat =
            this.player.pit.turnInStartLat + (boxTargetLat - this.player.pit.turnInStartLat) * su;
          dLatDs = (boxTargetLat - this.player.pit.turnInStartLat) * dSuDs;
        } else {
          const fastLat = pitSign * (pose.pitEdgeW + FAST_LANE_EXTRA);
          const latDiff = fastLat - this.qualiPitLat;
          this.qualiPitLat += latDiff * Math.min(1, subDt * 6.0);
          dLatDs = Math.max(-0.18, Math.min(0.18, latDiff * 0.08));
        }

        this.player.pit.crewApproach01 = Math.max(0, Math.min(0.45, ((15 - distToBox) / 15) * 0.45));
        const wx = pose.x + pose.rx * this.qualiPitLat;
        const wz = pose.z + pose.rz * this.qualiPitLat;
        const vx = pose.tx + pose.rx * dLatDs;
        const vz = pose.tz + pose.rz * dLatDs;
        const targetYaw = Math.atan2(vx, vz);
        const prevYaw = this.player.physics.state.yaw;
        const smoothYaw = prevYaw + normalizeAngle(targetYaw - prevYaw) * Math.min(1, subDt * 14);
        const yawRate = normalizeAngle(smoothYaw - prevYaw) / Math.max(0.005, subDt);
        const steerVisual = Math.max(-0.36, Math.min(0.36, -yawRate * 0.45));
        this.player.physics.stepPitPose(
          wx,
          pose.y,
          wz,
          smoothYaw,
          pose.pitch,
          this.qualiPitSpeed,
          steerVisual,
          subDt,
          total + this.qualiPitSPos
        );

        if (distToBox <= 0.35 || (distToBox < 1.0 && this.qualiPitSpeed < 0.35)) {
          this.qualiPitSubStage = 'BOX_STOP_HOLD';
          this.qualiPitTimer = 0;
          this.qualiPitSPos = boxS;
          this.qualiPitLat = pitSign * (pose.pitEdgeW + BOX_LANE_EXTRA);
          this.qualiPitSpeed = 0;
          this.qualiState.garageReturnProgress = 0.001;
          this.pushAlert('PIT BOX 정차 · 크루가 개러지로 차량을 안내합니다', 'info', 2.6);
        }
      } else if (this.qualiPitSubStage === 'BOX_STOP_HOLD') {
        const HOLD_DUR = 1.1;
        this.qualiPitTimer += subDt;
        const uHold = Math.min(1, this.qualiPitTimer / HOLD_DUR);
        this.qualiState.garageReturnProgress = 0.25 * uHold;
        const pose = this.sampleTrackPoseAtS(boxS);
        const boxWorldLat = pitSign * (pose.pitEdgeW + BOX_LANE_EXTRA);
        const wx = pose.x + pose.rx * boxWorldLat;
        const wz = pose.z + pose.rz * boxWorldLat;
        const yaw = Math.atan2(pose.tx, pose.tz);
        this.player.pit.crewApproach01 = 0.45 + 0.55 * uHold;
        this.player.pit.jackLiftM = 0.08 * uHold;
        this.player.physics.stepPitPose(wx, pose.y, wz, yaw, pose.pitch, 0, 0, subDt, total + boxS);
        if (this.qualiPitTimer >= HOLD_DUR) {
          this.qualiPitSubStage = 'PUSH_TO_GARAGE';
          this.qualiPitTimer = 0;
        }
      } else {
        const PUSH_DUR = 2.4;
        this.qualiPitTimer += subDt;
        const uPush = Math.min(1, this.qualiPitTimer / PUSH_DUR);
        this.qualiState.garageReturnProgress = 0.25 + 0.75 * uPush;
        this.player.pit.crewApproach01 = Math.max(0, 1 - uPush * 1.4);
        this.player.pit.jackLiftM = uPush > 0.85 ? 0.08 * (1 - (uPush - 0.85) / 0.15) : 0.08;
        const gPose = this.getTeamGaragePose(tIdx, this.player.garageBaySlot);
        const pushRes = this.stepGaragePushBack(
          this.player,
          this.qualiPitTimer,
          subDt,
          boxS,
          bayS,
          gPose.yaw
        );
        if (pushRes.done) {
          this.tireInventory.syncFittedLife(this.player.physics.state.tireLife, false);
          this.placeRacerInGarage(this.player);
          this.qualiState.subPhase = 'GARAGE';
          this.qualiState.runStage = 'GARAGE';
          this.qualiState.garageExitProgress = 0;
          this.qualiState.garageReturnProgress = 0;
          if (this.qualiState.timeRemainingSec <= 0) {
            if (!this.isMultiplayerSession) {
              this.pushAlert('체커기 · 개러지 복귀 완료! 퀄리파잉 라운드를 종료합니다', 'info', 2.6);
              this.finalizeQualifyingGrid();
              return true;
            }
            this.pushAlert('체커기 · 개러지 복귀 완료! 다른 참가자 종료 대기 중', 'info', 3.0);
          } else {
            this.pushAlert(
              `GARAGE RETURN · 개러지 주차 완료 (타이어 잔여 ${Math.round(this.player.physics.state.tireLife * 100)}%)`,
              'info',
              2.6
            );
          }
        }
      }
      return false;
    }

    // ON_TRACK 또는 CHECKERED 주행
    const pSt = this.player.physics.state;
    const curS = pSt.trackProgressT * total;
    const pitEntryWindowStart = total + this.track.getPitEntryStartS(-255) + 3;
    const pitEntryWindowEnd = total - 185;
    const inEntryLane = this.isInPitEntryLane(pSt);

    if (
      (this.qualiState.subPhase === 'ON_TRACK' || this.qualiState.subPhase === 'CHECKERED') &&
      pSt.cumulativeDistance > 350 &&
      curS >= pitEntryWindowStart &&
      curS <= pitEntryWindowEnd &&
      inEntryLane
    ) {
      this.qualiState.subPhase = 'PIT_IN';
      this.qualiState.runStage = 'IN_LAP';
      this.qualiState.garageReturnProgress = 0;
      this.player.qualiOnTrack = false;
      this.player.qualiInPitExit = true;
      this.player.qualiRunStage = 'IN_LAP';
      this.player.pit.turnInStarted = false;
      this.qualiPitSubStage = 'ENTERING';
      this.qualiPitSPos = curS - total;
      this.qualiPitEntryStartS = this.qualiPitSPos;
      this.qualiPitEntryStartLat = pSt.lateralOffset;
      this.qualiPitEntrySlope = this.computePitEntrySlope(pSt, this.qualiPitEntryStartS);
      this.qualiPitLat = pSt.lateralOffset;
      this.qualiPitSpeed = Math.max(12, pSt.speedMps);
      this.pushAlert('PIT IN · 피트박스 정차 후 개러지로 복귀합니다 (80 km/h)', 'info', 2.4);
      return false;
    }

    const playerSlowRem = this.racerSlowdownTimers.get(this.player.id) ?? 0;
    const ev = this.player.physics.step(subDt, playerInput, {
      trackLimitsEnabled: true,
      strictQualiTrackLimits: true,
      speedCapMps:
        playerSlowRem > 0 ? this.racerSlowdownCaps.get(this.player.id) : undefined,
      enableTireWear: true,
      tireWearScale: 1.35,
      enableDamage: !this.ghostMode,
      drivingAssist: this.drivingAssist,
      trackWetness: qWet,
      trackTempC: qTrackTempC,
      enableThermalModel: true,
      allowPitEntryLane: true,
      trackEvolutionGripBonus: this.qualiState.trackEvolution01 * 0.018,
    });

    this.tireInventory.syncFittedLife(pSt.tireLife, false);

    if (ev?.type === 'corner_cut_penalty') {
      this.applyRacerSlowdown(this.player.id, 1.5, 44.4);
      this.pushAlert(
        `CORNER CUTTING! +${ev.addedPenaltySec ?? 3}.0s · 1.5초 출력 제한`,
        'penalty',
        2.8
      );
    } else if (ev?.type === 'track_limit_penalty') {
      this.pushAlert(
        `QUALI TRACK LIMITS! +${ev.addedPenaltySec ?? 2}.0s (랩 기록 가산)`,
        'penalty',
        2.6
      );
    } else if (
      ev?.type === 'sector_complete' &&
      ev.sectorIndex !== undefined &&
      ev.sectorTime !== undefined &&
      this.qualiState.runStage === 'FLYING_LAP'
    ) {
      this.recordSector(this.player, ev.sectorIndex, ev.sectorTime);
    } else if (ev?.type === 'lap_complete' && ev.lapTime !== undefined) {
      if (this.qualiState.runStage === 'OUT_LAP') {
        if (this.qualiState.subPhase === 'CHECKERED') {
          if (!this.isMultiplayerSession) {
            this.finalizeQualifyingGrid();
            return true;
          }
          this.placeRacerInGarage(this.player);
          this.player.qualiOnTrack = false;
          this.player.qualiInPitExit = false;
          this.qualiState.subPhase = 'GARAGE';
          this.qualiState.runStage = 'GARAGE';
          this.pushAlert('체커기 통과 · 다른 참가자 완주 대기 중', 'info', 3.2);
        } else {
          this.qualiState.runStage = 'FLYING_LAP';
          this.player.qualiRunStage = 'FLYING_LAP';
          pSt.penaltySeconds = 0;
          pSt.currentLapInvalid = false;
          this.pushAlert('HOT LAP! 어택 랩 계측 시작!', 'drs', 2.5);
        }
      } else {
        const s3 = ev.sectorTimes?.[2];
        if (s3 !== null && s3 !== undefined) {
          this.recordSector(this.player, 2, s3);
        }
        const recordedTime = ev.lapTime + pSt.penaltySeconds;
        pSt.penaltySeconds = 0;
        this.tireInventory.syncFittedLife(pSt.tireLife, true);
        this.qualiState.lastLapSec = recordedTime;
        if (this.player.qualiTimeSec === null || recordedTime < this.player.qualiTimeSec) {
          this.player.qualiTimeSec = recordedTime;
          this.qualiState.bestLapSec = recordedTime;
          if (!this.isGuestClient) {
            this.sortQualiLiveStandings();
          }
          this.pushAlert(
            `NEW BEST! ${recordedTime.toFixed(3)}s (현재 P${this.player.position})`,
            'drs',
            3.6
          );
        } else {
          this.pushAlert(`LAP ${recordedTime.toFixed(3)}s (베스트 미갱신)`, 'info', 2.8);
        }
        if (this.qualiState.subPhase === 'CHECKERED') {
          if (!this.isMultiplayerSession) {
            this.finalizeQualifyingGrid();
            return true;
          }
          this.placeRacerInGarage(this.player);
          this.player.qualiOnTrack = false;
          this.player.qualiInPitExit = false;
          this.qualiState.subPhase = 'GARAGE';
          this.qualiState.runStage = 'GARAGE';
          this.pushAlert('체커기 완주! 다른 참가자 완주/복귀 대기 중', 'info', 3.2);
        }
      }
    }
    return false;
  }

  /** 풀 레이스 확장형 2차선 피트레인(패스트/워킹 레인) 4단계 피트스톱 및 차량 간 상호작용(트래픽·더블스택·안전 릴리즈)을 갱신한다. */
  private stepRacerPitStop(
    r: RaceRacer,
    dt: number,
    playerInput?: ControlInput
  ): ReturnType<CarPhysics['stepPitPose']> {
    const pit = r.pit;
    const total = this.track.totalLength;
    const pitSign = this.track.getPitSideSign();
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
      const widthLeft = s0.widthLeft + (s1.widthLeft - s0.widthLeft) * a;
      const widthRight = s0.widthRight + (s1.widthRight - s0.widthRight) * a;
      return {
        x: s0.position.x + (s1.position.x - s0.position.x) * a,
        y: s0.position.y + (s1.position.y - s0.position.y) * a,
        z: s0.position.z + (s1.position.z - s0.position.z) * a,
        tx: s0.tangent.x + (s1.tangent.x - s0.tangent.x) * a,
        tz: s0.tangent.z + (s1.tangent.z - s0.tangent.z) * a,
        rx: s0.right.x + (s1.right.x - s0.right.x) * a,
        rz: s0.right.z + (s1.right.z - s0.right.z) * a,
        widthLeft,
        widthRight,
        pitEdgeW: pitSign > 0 ? widthRight : widthLeft,
        pitch: Math.atan((s1.position.y - s0.position.y) / ds),
      };
    };

    const PIT_LIMIT_MPS = 22.2; // 80 km/h
    const FAST_LANE_EXTRA = 5.8;
    const BOX_LANE_EXTRA = 11.6;
    const PIT_WALL_START_S = -185;
    const PIT_LIMIT_RELEASE_S = 25;
    const PIT_WALL_END_S = this.track.getPitWallEndS();
    const PIT_EXIT_END_S = this.track.getPitExitEndS(95);
    const boxS = pit.pitBoxS;
    let analyticDLatDs: number | null = null;
    pit.trafficHoldReason = 'NONE';

    // 내 실제 경로(현재·목표 레인)를 가로막는 전방 차량에 대해서만 감속·간격 조절
    const applyAheadTrafficCap = (
      desiredSpeed: number,
      myTargetLat: number,
      pitEdgeW: number
    ): number => {
      let capped = desiredSpeed;
      for (let i = 0; i < this.racers.length; i++) {
        const o = this.racers[i];
        if (o.id === r.id || o.pit.stage === 'NONE' || o.pit.stage === 'SERVICING') continue;
        // 이미 자기 팀 워킹 레인(피트박스)으로 빠진 차량은 패스트 레인 주행 시 무시
        if (o.pit.lateral * pitSign > pitEdgeW + 9.2 && myTargetLat * pitSign < pitEdgeW + 8.5) continue;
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
    const isFastLaneBlockedForRelease = (pitEdgeW: number): boolean => {
      for (let i = 0; i < this.racers.length; i++) {
        const o = this.racers[i];
        if (o.id === r.id || o.pit.stage === 'NONE' || o.pit.stage === 'SERVICING') continue;
        const inFastLane = o.pit.lateral * pitSign < pitEdgeW + 9.2;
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
      const fastLaneLat = pitSign * (prePose.pitEdgeW + FAST_LANE_EXTRA);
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
      const cappedV = applyAheadTrafficCap(desiredV, fastLaneLat, prePose.pitEdgeW);
      if (cappedV < pit.speedMps) {
        pit.speedMps += (cappedV - pit.speedMps) * Math.min(1, dt * 7.5);
      } else {
        pit.speedMps = cappedV;
      }

      pit.sPos += pit.speedMps * dt;
      const pose = sampleAt(pit.sPos);

      // 실제 진입 위치(entryStartLat)와 진입 기울기(entryStartSlope)를 보존하는 3차 에르미트 곡선으로 패스트 레인까지 C¹ 연속 합류
      const span = Math.max(12, PIT_WALL_START_S - pit.entryStartS);
      const uRaw = Math.max(0, Math.min(1, (pit.sPos - pit.entryStartS) / span));
      const herm = evalCubicHermite1D(
        pit.entryStartLat,
        pit.entryStartSlope * span,
        pitSign * (pose.pitEdgeW + FAST_LANE_EXTRA),
        0,
        uRaw
      );
      pit.lateral = herm.value;
      analyticDLatDs = herm.deriv / span;
      pit.jackLiftM = 0;
      pit.wheelDetachM = 0;
      pit.crewApproach01 = 0;
      pit.crewScramble01 = pit.unscheduled ? 0 : 1;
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
        pitSign *
        (prePose.pitEdgeW + FAST_LANE_EXTRA + (BOX_LANE_EXTRA - FAST_LANE_EXTRA) * turnInPreview);

      let desiredSpeed = Math.min(PIT_LIMIT_MPS, Math.sqrt(2 * 6.8 * distToStop));
      desiredSpeed = applyAheadTrafficCap(desiredSpeed, previewLat, prePose.pitEdgeW);
      if (boxBusy && distToStop < 12) {
        pit.trafficHoldReason = 'DOUBLE_STACK';
      }

      pit.speedMps += (desiredSpeed - pit.speedMps) * Math.min(1, dt * 6.5);
      pit.sPos = Math.min(targetStopS, pit.sPos + pit.speedMps * dt);
      const pose = sampleAt(pit.sPos);

      // 자기 팀 피트박스 24m 전방부터 C² Smootherstep으로 워킹 레인 진입 후 마지막 2.5m 직선 정렬 정차
      if (!boxBusy && distToBox <= 24) {
        if (!pit.turnInStarted) {
          pit.turnInStarted = true;
          pit.turnInStartLat = pit.lateral;
        }
        const TURN_START_DIST = 24.0;
        const STRAIGHT_ALIGN_DIST = 2.5;
        const turnSpan = TURN_START_DIST - STRAIGHT_ALIGN_DIST;
        const boxTargetLat = pitSign * (pose.pitEdgeW + BOX_LANE_EXTRA);
        const uTurn = Math.max(0, Math.min(1, (TURN_START_DIST - distToBox) / turnSpan));
        const su = smootherstep01(uTurn);
        const dSuDs = distToBox <= STRAIGHT_ALIGN_DIST ? 0 : smootherstepDeriv01(uTurn) / turnSpan;
        pit.lateral = pit.turnInStartLat + (boxTargetLat - pit.turnInStartLat) * su;
        analyticDLatDs = (boxTargetLat - pit.turnInStartLat) * dSuDs;
      } else {
        const fastTargetLat = pitSign * (pose.pitEdgeW + FAST_LANE_EXTRA);
        const latDiff = fastTargetLat - pit.lateral;
        pit.lateral += latDiff * Math.min(1, dt * 6.0);
        analyticDLatDs = Math.max(-0.18, Math.min(0.18, latDiff * 0.08));
      }
      pit.crewScramble01 = pit.unscheduled ? 0 : 1;
      pit.crewApproach01 =
        boxBusy || pit.unscheduled
          ? 0
          : Math.max(0, Math.min(0.45, ((15 - distToBox) / 15) * 0.45));
      pit.greenLight = false;

      if (!boxBusy && (distToBox <= 0.35 || (distToBox < 1.2 && pit.speedMps < 0.35))) {
        pit.sPos = boxS;
        pit.lateral = pitSign * (pose.pitEdgeW + BOX_LANE_EXTRA);
        pit.speedMps = 0;
        pit.stage = 'SERVICING';
        pit.repairWing = r.physics.state.frontWingDamage > 0.04;
        const rawPen = r.isPlayer ? Math.max(0, r.physics.state.penaltySeconds) : 0;
        pit.servedPenaltySec = rawPen > 0 ? Math.min(10, rawPen) : 0;
        pit.penaltyApplied = false;
        pit.preWorkDuration = pit.servedPenaltySec + (pit.unscheduled ? pit.crewDelaySec : 0);
        const baseWorkDuration = 2.4 + (pit.repairWing ? 2.8 : 0);
        pit.serviceDuration = pit.preWorkDuration + baseWorkDuration;
        pit.serviceTimer = 0;
        pit.releaseHoldTimer = 0;
        pit.wheelGunFired1 = false;
        pit.wheelGunFired2 = false;
        pit.tiresSwapped = false;
        pit.greenLight = false;
        this.initPlayerPitQte(r, rawPen);
        if (r.isPlayer) {
          if (pit.servedPenaltySec > 0) {
            this.pushAlert(
              `PENALTY SERVE · ${pit.servedPenaltySec.toFixed(1)}s 정차 소화 + QTE (Lv.${pit.qte.difficultyTier})`,
              'penalty',
              pit.preWorkDuration + 1.5
            );
          } else if (pit.unscheduled) {
            this.pushAlert(
              `UNSCHEDULED PIT · 팀원 지각 출동 (+${pit.crewDelaySec.toFixed(1)}s) · QTE로 단축하세요!`,
              'warn',
              pit.preWorkDuration + 1.5
            );
          } else {
            this.pushAlert(
              pit.repairWing
                ? `PIT STOP · 타이어 교체(${pit.nextCompound.toUpperCase()}) + 프론트윙 수리 (${pit.serviceDuration.toFixed(1)}s)`
                : `PIT STOP · 타이어 교체 중 (${pit.nextCompound.toUpperCase()} · ${pit.serviceDuration.toFixed(1)}s)`,
              'info',
              pit.serviceDuration
            );
          }
        }
      }
    } else if (pit.stage === 'SERVICING') {
      pit.speedMps = 0;
      pit.serviceTimer += dt;
      const pose = sampleAt(pit.sPos);

      if (pit.serviceTimer < pit.preWorkDuration) {
        // 사전 대기 구간(페널티 소화 및/또는 미예약 팀원 지각 출동) 동안 차체 접촉·잭업 금지
        if (pit.unscheduled) {
          const u = Math.max(0, Math.min(1, pit.serviceTimer / Math.max(0.2, pit.preWorkDuration)));
          const sc = u < 0.25 ? 0 : (u - 0.25) / 0.75;
          pit.crewScramble01 = sc;
          pit.crewApproach01 =
            sc > 0.75 ? ((sc - 0.75) / 0.25) * (pit.servedPenaltySec > 0 ? 0.22 : 0.32) : 0;
        } else {
          pit.crewScramble01 = 1;
          pit.crewApproach01 = 0.22;
        }
        pit.jackLiftM = 0;
        pit.wheelDetachM = 0;
        if (r.isPlayer && pit.qte.active) {
          this.stepPlayerPitQte(r, dt, playerInput);
        }
      } else {
        // 사전 대기 완료 시 미완료 타이밍 QTE 최종 판정 및 페널티 실제 차감
        if (r.isPlayer && pit.qte.active && pit.qte.stage !== 'DONE') {
          this.stepPlayerPitQte(r, dt, playerInput);
        }
        pit.crewScramble01 = 1;
        if (pit.servedPenaltySec > 0 && !pit.penaltyApplied) {
          pit.penaltyApplied = true;
          r.physics.state.penaltySeconds = Math.max(
            0,
            r.physics.state.penaltySeconds - pit.servedPenaltySec
          );
          if (r.isPlayer) {
            const remPen = r.physics.state.penaltySeconds;
            this.pushAlert(
              remPen > 0
                ? `페널티 ${pit.servedPenaltySec.toFixed(0)}s 소화 완료 (잔여 +${remPen.toFixed(0)}s) · 타이어 교체 개시!`
                : `페널티 ${pit.servedPenaltySec.toFixed(0)}s 전액 소화 완료! 타이어 교체 개시!`,
              'drs',
              2.4
            );
          }
        }

        const workElapsed = Math.max(0, pit.serviceTimer - pit.preWorkDuration);
        const workDuration = Math.max(0.5, pit.serviceDuration - pit.preWorkDuration);
        const p = Math.min(1, workElapsed / workDuration);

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
            if (r.id === this.getAudioFocusRacerId()) {
              this.sfxEvents.push({ type: 'wheel_gun' });
            }
          }
          const u = (p - 0.16) / 0.34;
          pit.wheelDetachM = 0.55 * Math.sin(u * Math.PI * 0.5);
        } else if (p < 0.82) {
          pit.jackLiftM = 0.16;
          pit.crewApproach01 = 1.0;
          if (!pit.tiresSwapped) {
            pit.tiresSwapped = true;
            if (this.isMultiCarRace() && r.isPlayer) {
              this.tireInventory.syncFittedLife(r.physics.state.tireLife, true);
              const nextSet =
                this.tireInventory.equipBestAvailable(pit.nextCompound, true, true) ??
                this.tireInventory.equipBestAvailable(pit.nextCompound, true, false);
              r.physics.servicePitStop(pit.nextCompound, pit.repairWing);
              if (nextSet) {
                r.physics.state.tireLife = nextSet.life;
              }
              this.playerWearAnchorDist = r.physics.state.cumulativeDistance;
              this.playerWearAnchorLife = r.physics.state.tireLife;
              this.playerObservedWearPerLap = null;
            } else {
              r.physics.servicePitStop(pit.nextCompound, pit.repairWing);
            }
            pit.pitStopsCompleted += 1;
            if (!pit.usedCompounds.includes(pit.nextCompound)) {
              pit.usedCompounds.push(pit.nextCompound);
            }
            if (r.isPlayer) {
              this.pitStrategy.options = null;
              this.pitStrategy.selectedId = null;
              this.pitStrategy.manualOverride = false;
              this.pitStrategy.customTireOverride = false;
              this.pitStrategy.predictedCliffLap = null;
              this.strategyAutoRequestedLap = -1;
              const curCat = getTireCategory(pit.nextCompound);
              this.strategyWeatherBucket = curCat === 'slick' ? 'dry' : curCat;
              if (this.isMultiCarRace() && this.tireInventory.hasAnyAvailableForPit()) {
                if (!this.tireInventory.hasAvailableForPit(pit.nextCompound)) {
                  const order: TireCompound[] = ['hard', 'medium', 'soft', 'intermediate', 'wet'];
                  const fallback = order.find((c) => this.tireInventory.hasAvailableForPit(c));
                  if (fallback) pit.nextCompound = fallback;
                }
              }
            }
          }
          if (p >= 0.72 && !pit.wheelGunFired2) {
            pit.wheelGunFired2 = true;
            if (r.id === this.getAudioFocusRacerId()) {
              this.sfxEvents.push({ type: 'wheel_gun' });
            }
          }
          const u = (p - 0.5) / 0.32;
          pit.wheelDetachM = 0.55 * (1 - u);
        } else {
          const u = (p - 0.82) / 0.18;
          pit.jackLiftM = 0.16 * (1 - u);
          pit.wheelDetachM = 0;
          pit.crewApproach01 = 1.0 - u;
        }
      }

      // 타이어 교체 완료 시 내 출발 경로의 패스트 레인 트래픽만 확인 -> 막혀 있으면 짧게 대기(최대 2.8초)
      if (pit.serviceTimer >= pit.serviceDuration) {
        const blocked = isFastLaneBlockedForRelease(pose.pitEdgeW);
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
            this.pushAlert('GO! GO! GO! · 피트 탈출 중 (80 km/h 리미터)', 'drs', 2.2);
          }
          if (r.id === this.getAudioFocusRacerId()) {
            this.sfxEvents.push({ type: 'light_beep', isGo: true });
          }
        }
      }
    } else if (pit.stage === 'EXITING') {
      const prePose = sampleAt(pit.sPos);
      const limitReleased = pit.sPos >= PIT_LIMIT_RELEASE_S;
      const merging = pit.sPos >= PIT_WALL_END_S;
      const rawTargetSpeed = limitReleased ? 44 : PIT_LIMIT_MPS;
      const previewTargetLat = merging
        ? pitSign * (prePose.pitEdgeW - 2.0)
        : pitSign * (prePose.pitEdgeW + FAST_LANE_EXTRA);
      const targetSpeed = applyAheadTrafficCap(rawTargetSpeed, previewTargetLat, prePose.pitEdgeW);
      if (targetSpeed < pit.speedMps) {
        pit.speedMps += (targetSpeed - pit.speedMps) * Math.min(1, dt * 6.5);
      } else {
        pit.speedMps = Math.min(targetSpeed, pit.speedMps + 13.5 * dt);
      }
      pit.sPos += pit.speedMps * dt;
      const pose = sampleAt(pit.sPos);

      // 박스 출발 후 20m 동안 C² Smootherstep으로 패스트 레인 합류, 피트 출구(PIT_WALL_END_S ~ PIT_EXIT_END_S)는 C² 본선 합류
      if (merging) {
        const mergeSpan = Math.max(10, PIT_EXIT_END_S - PIT_WALL_END_S);
        const mergeU = Math.max(0, Math.min(1, (pit.sPos - PIT_WALL_END_S) / mergeSpan));
        const su = smootherstep01(mergeU);
        const dSuDs = smootherstepDeriv01(mergeU) / mergeSpan;
        const startLat = pitSign * (pose.pitEdgeW + FAST_LANE_EXTRA);
        const endLat = pitSign * (pose.pitEdgeW - 2.0);
        pit.lateral = startLat + (endLat - startLat) * su;
        analyticDLatDs = (endLat - startLat) * dSuDs;
      } else if (pit.sPos >= PIT_LIMIT_RELEASE_S) {
        pit.lateral = pitSign * (pose.pitEdgeW + FAST_LANE_EXTRA);
        analyticDLatDs = 0;
      } else {
        const pullSpan = 20.0;
        const pullU = Math.max(0, Math.min(1, (pit.sPos - boxS) / pullSpan));
        const su = smootherstep01(pullU);
        const dSuDs = smootherstepDeriv01(pullU) / pullSpan;
        const startLat = pitSign * (pose.pitEdgeW + BOX_LANE_EXTRA);
        const endLat = pitSign * (pose.pitEdgeW + FAST_LANE_EXTRA);
        pit.lateral = startLat + (endLat - startLat) * su;
        analyticDLatDs = (endLat - startLat) * dSuDs;
      }

      if (pit.sPos >= PIT_EXIT_END_S) {
        pit.stage = 'NONE';
        pit.requested = false;
        pit.greenLight = false;
        pit.trafficHoldReason = 'NONE';
        pit.jackLiftM = 0;
        pit.wheelDetachM = 0;
        pit.crewApproach01 = 0;
        pit.unscheduled = false;
        pit.crewDelaySec = 0;
        pit.crewScramble01 = 1;
        pit.servedPenaltySec = 0;
        pit.penaltyApplied = false;
        pit.preWorkDuration = 0;
        pit.qte = createInitialPitQteState();
        if (r.isPlayer) {
          this.pushAlert('PIT EXIT 완료 · 정상 레이스 복귀!', 'info', 2.0);
        }
      }
    }

    const pose = sampleAt(pit.sPos);
    const wx = pose.x + pose.rx * pit.lateral;
    const wz = pose.z + pose.rz * pit.lateral;
    const baseYaw = Math.atan2(pose.tx, pose.tz);

    // 해석적 궤적 접선 벡터(pose.tangent + dLat/ds * pose.right)에 맞춰 차체 헤딩과 앞바퀴 조향각을 자연스럽게 연동
    const prevYaw = r.physics.state.yaw;
    let targetYaw = baseYaw;
    if (pit.stage !== 'SERVICING' && analyticDLatDs !== null) {
      const vx = pose.tx + pose.rx * analyticDLatDs;
      const vz = pose.tz + pose.rz * analyticDLatDs;
      targetYaw = Math.atan2(vx, vz);
    }

    const yawDiff = normalizeAngle(targetYaw - prevYaw);
    const yawRateAlpha = pit.stage === 'SERVICING' ? Math.min(1, dt * 10) : Math.min(1, dt * 14);
    const smoothYaw = prevYaw + yawDiff * yawRateAlpha;
    const yawRate = normalizeAngle(smoothYaw - prevYaw) / Math.max(0.005, dt);
    const visualSteer =
      pit.stage === 'SERVICING'
        ? 0
        : Math.max(-0.36, Math.min(0.36, -yawRate * 0.45));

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
    const total = this.track.totalLength;
    const pSt = this.player.physics.state;

    // 본인(호스트/게스트) 리타이어(DNF) 발생 시
    if (pSt.retired) {
      if (this.playerDnfFinishTimer === 0) {
        this.pushAlert('CRITICAL DAMAGE · 차량 파손으로 리타이어(DNF)', 'penalty', 4.0);
      }
      this.playerDnfFinishTimer += dt;
      if (this.playerDnfFinishTimer >= 2.2) {
        if (this.isGuestClient) {
          this.phase = 'POST_RACE_SPECTATE';
          this.postRaceAllFinishedTimer = 0;
          this.selectDefaultSpectateTarget();
          return;
        }
        if (this.isMultiplayerSession) {
          const anyRemoteAlive = this.racers.some(
            (r) => r.isRemotePlayer && !r.physics.state.retired && !r.physics.state.finished
          );
          if (anyRemoteAlive) {
            this.phase = 'POST_RACE_SPECTATE';
            this.postRaceAllFinishedTimer = 0;
            this.selectDefaultSpectateTarget();
            return;
          }
        }
        this.finishRaceToPodium();
      }
      return;
    }

    // 백마커 블루 플래그: 플레이어보다 1랩 이상 앞선 차량이 후방 55m 이내로 접근하면 발령
    let blue = false;
    if (this.player.pit.stage === 'NONE') {
      for (const r of this.racers) {
        if (r.isPlayer || r.physics.state.retired || r.pit.stage !== 'NONE') continue;
        const aiSt = r.physics.state;
        const aiCum = this.isGuestClient
          ? (aiSt.lap - 1 + aiSt.trackProgressT) * total
          : aiSt.cumulativeDistance;
        if (aiCum - pSt.cumulativeDistance > total * 0.6) {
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

  /** 날씨 변화 및 예보 이벤트에 맞춰 레이스 컨트롤 알림과 엔지니어 무전을 발행한다. */
  private handleWeatherEvents(events: WeatherEvent[]): void {
    if (events.length === 0) return;
    for (const ev of events) {
      if (ev.type === 'forecast_rain') {
        const eta = Math.max(5, Math.round(ev.etaSec ?? 25));
        this.pushTeamRadio(
          `레이더에 비구름이 포착됐습니다! 약 ${eta}초 후 비가 예상됩니다.`,
          'warn',
          5.0,
          2,
          'weather'
        );
      } else if (ev.type === 'forecast_dry') {
        const eta = Math.max(5, Math.round(ev.etaSec ?? 25));
        this.pushTeamRadio(
          `곧 비구름이 물러갑니다. 약 ${eta}초 후 비가 그칠 전망입니다.`,
          'info',
          4.8,
          2,
          'weather'
        );
      } else if (ev.type === 'forecast_heavy_rain') {
        const eta = Math.max(5, Math.round(ev.etaSec ?? 25));
        this.pushAlert('HEAVY RAIN INCOMING · 곧 폭우 악화 예상', 'warn', 3.4);
        this.pushTeamRadio(
          `레이더에 강한 비구름이 접근 중입니다! 약 ${eta}초 후 폭우로 강해질 전망입니다.`,
          'warn',
          5.0,
          3,
          'weather'
        );
      } else if (ev.type === 'forecast_rain_easing') {
        const eta = Math.max(5, Math.round(ev.etaSec ?? 25));
        this.pushAlert('RAIN EASING · 곧 빗줄기 약화 예상', 'info', 3.0);
        this.pushTeamRadio(
          `강한 비구름이 빠져나가고 있습니다. 약 ${eta}초 후 빗줄기가 약해질 전망입니다.`,
          'info',
          4.8,
          2,
          'weather'
        );
      } else if (ev.type === 'rain_started') {
        this.pushAlert('RAIN STARTED · 트랙에 비가 내리기 시작했습니다', 'warn', 3.4);
        this.pushTeamRadio(
          '비가 내리기 시작했습니다! 노면 젖음도가 올라가고 있으니 크로스오버 시점을 주시하세요.',
          'warn',
          5.2,
          3,
          'weather'
        );
      } else if (ev.type === 'heavy_rain') {
        this.pushAlert('HEAVY RAIN · 폭우 경보! 수막현상 주의', 'penalty', 3.8);
        this.pushTeamRadio(
          '폭우로 악화되었습니다! 시야와 수막현상에 주의하고 풀 웨트(W) 교체를 검토하세요.',
          'urgent',
          5.4,
          4,
          'weather'
        );
      } else if (ev.type === 'rain_stopped') {
        this.pushAlert('RAIN STOPPED · 비가 그쳤습니다 · 노면 건조 중', 'info', 3.4);
        this.pushTeamRadio(
          '비가 그쳤습니다. 노면이 서서히 마르고 있으니 슬릭 전환 타이밍을 준비하세요.',
          'info',
          5.0,
          3,
          'weather'
        );
      } else if (ev.type === 'drs_disabled') {
        this.pushAlert('DRS DISABLED · 우천 노면 안전 규정 (젖음도 25% 이상)', 'warn', 3.2);
      } else if (ev.type === 'drs_enabled') {
        this.pushAlert('DRS ENABLED · 노면 건조 확인, DRS 사용 가능', 'drs', 2.8);
      }
    }
  }

  /** 서킷 피트레인 길이·속도 제한을 반영한 예상 피트 손실 시간(초)을 추정한다. */
  private estimateCircuitPitLossSec(): number {
    const refSpeed = Math.max(48, this.track.totalLength / Math.max(45, this.getReferenceLapSec()));
    const pitTransitSec = 350 / 22.22 - 350 / refSpeed;
    return Math.max(16.5, Math.min(25.5, pitTransitSec + 5.6 + 2.4));
  }

  /** 바로 앞/뒤 직접 라이벌의 피트인 진입을 감지해 능동 대응 전략을 제안한다. */
  private handleRivalPitEnter(rival: RaceRacer): void {
    if (!this.isMultiCarRace() || this.rivalPitReactCooldown > 0) return;
    const pSt = this.player.physics.state;
    if (pSt.retired || pSt.lap >= this.raceLaps) return;
    if (this.player.pit.stage !== 'NONE' || this.player.pit.requested) return;
    if (this.pitStrategy.manualOverride) return;
    const curReason = this.pitStrategy.triggerReason;
    if (
      curReason === 'wing_damage' ||
      curReason === 'tire_cliff' ||
      curReason === 'weather_wet' ||
      curReason === 'weather_worsening'
    ) {
      return;
    }
    if (this.pitStrategy.selectedId !== null && curReason !== 'initial') {
      return;
    }

    const refSpeed = Math.max(45, this.track.totalLength / Math.max(45, this.getReferenceLapSec()));
    const distDiff = pSt.cumulativeDistance - rival.physics.state.cumulativeDistance;
    const gapSec = Math.abs(distDiff) / refSpeed;
    if (gapSec > 2.8) return;

    if (rival.position === this.player.position + 1 && distDiff >= 0) {
      this.rivalPitReactCooldown = 25;
      this.proposeTeamStrategies('rival_undercut', {
        side: 'behind',
        driverCode: rival.driver.code,
        gapSec,
        newCompound: rival.pit.nextCompound,
      });
    } else if (rival.position === this.player.position - 1 && distDiff <= 0) {
      this.rivalPitReactCooldown = 25;
      this.proposeTeamStrategies('rival_overcut_chance', {
        side: 'ahead',
        driverCode: rival.driver.code,
        gapSec,
        newCompound: rival.pit.nextCompound,
      });
    }
  }

  /** 차량 특성·기상/예보·트래픽·실측 마모율·재고·라이벌 움직임을 반영해 Plan A / Plan B 능동 피트 전략을 산출·제안한다. */
  private proposeTeamStrategies(
    reason: StrategyTriggerReason,
    rivalPitEvent?: StrategyRivalPitEvent | null
  ): void {
    if (!this.isMultiCarRace() || this.raceLaps < 2) return;
    const pSt = this.player.physics.state;
    // 마지막 랩에서는 피트 전략 제안 금지
    if (pSt.retired || pSt.lap >= this.raceLaps) return;
    if (this.player.pit.requested || this.player.pit.stage !== 'NONE') return;

    const pIdx = this.racers.findIndex((r) => r.isPlayer);
    const aheadRacer = pIdx > 0 ? this.racers[pIdx - 1] : null;
    const behindRacer = pIdx >= 0 && pIdx < this.racers.length - 1 ? this.racers[pIdx + 1] : null;
    const gapAheadSec = aheadRacer ? this.player.intervalSec : null;
    const gapBehindSec = behindRacer ? behindRacer.intervalSec : null;
    const estLapSec = pSt.bestLapTime ?? pSt.lastLapTime ?? this.getReferenceLapSec();
    const refSpeed = Math.max(45, this.track.totalLength / Math.max(45, estLapSec));

    const racersSnapshot: StrategyRacerInfo[] = this.racers
      .filter((r) => !r.physics.state.retired && !r.physics.state.finished)
      .map((r) => ({
        id: r.id,
        position: r.position,
        gapBehindPlayerSec:
          this.isMultiplayerSession && this.netGuestWeatherOverride !== null
            ? r.gapToLeaderSec - this.player.gapToLeaderSec
            : (pSt.cumulativeDistance - r.physics.state.cumulativeDistance) / refSpeed,
        tireCompound: r.physics.state.tireCompound,
        tireLife: r.physics.state.tireLife,
        pitStopsCompleted: r.pit.pitStopsCompleted,
        pittingNow: r.pit.stage !== 'NONE',
        pitRequested: r.pit.requested,
        isTeammate: !r.isPlayer && r.team.id === this.player.team.id,
      }));

    const teammatePittingSoon = racersSnapshot.some(
      (r) =>
        r.isTeammate &&
        (r.pittingNow ||
          r.pitRequested ||
          this.racers.some(
            (raw) =>
              raw.id === r.id &&
              raw.pit.pitStopsCompleted === 0 &&
              raw.pit.mandatoryPitLap === pSt.lap
          ))
    );

    const tireStock = this.tireInventory.hasAnyAvailableForPit()
      ? this.tireInventory.getCompoundSummaries()
      : null;

    const advice = computeAdaptivePitStrategy({
      carStats: this.player.team.carStats,
      weather: this.getActiveWeatherState(),
      position: this.player.position,
      totalRacers: this.racers.length,
      gapAheadSec,
      gapBehindSec,
      currentLap: pSt.lap,
      raceLaps: this.raceLaps,
      currentCompound: pSt.tireCompound,
      tireLife: pSt.tireLife,
      frontWingDamage: pSt.frontWingDamage,
      pitStopsCompleted: this.player.pit.pitStopsCompleted,
      reason,
      estLapSec,
      racersSnapshot,
      pitLossSec: this.estimateCircuitPitLossSec(),
      observedWearPerLap: this.playerObservedWearPerLap,
      tireStock,
      pendingPenaltySec: pSt.penaltySeconds,
      teammatePittingSoon,
      rivalPitEvent,
    });
    if (!advice) return;

    this.pitStrategy = {
      options: advice.options,
      selectedId: null,
      manualOverride: false,
      customTireOverride: false,
      triggerReason: reason,
      contextSummary: advice.contextSummary,
      predictedCliffLap: advice.predictedCliffLap ?? null,
    };

    if (reason === 'wing_damage') this.radioWingWarned = true;
    if (reason === 'tire_cliff') this.radioCliffWarned = true;

    const priority: RadioPriority =
      reason === 'initial' ||
      reason === 'weather_forecast' ||
      reason === 'weather_worsening' ||
      reason === 'weather_easing' ||
      reason === 'rival_overcut_chance'
        ? 3
        : reason === 'position_shift'
          ? 2
          : 4;
    this.pushTeamRadio(advice.radioText, advice.radioTone, 5.5, priority, 'strategy');
  }

  /** 팀 전략 제안 타이밍(초기·기상·포지션 변화)과 선택 전략 자동 피트인 예약을 갱신한다(마지막 랩 전면 차단). */
  private updateTeamStrategy(): void {
    if (!this.isMultiCarRace() || this.phase !== 'RACING' || this.raceLaps < 2) return;
    const pSt = this.player.physics.state;
    const pit = this.player.pit;
    if (pSt.retired || pit.stage !== 'NONE') return;

    // 마지막 랩 진입 시 피트 전략 제안 및 피트 유도 알림을 완전히 차단한다.
    if (pSt.lap >= this.raceLaps) {
      if (this.pitStrategy.options && this.pitStrategy.selectedId === null) {
        this.pitStrategy.options = null;
        this.pitStrategy.contextSummary = '';
      }
      return;
    }

    if (pSt.frontWingDamage < 0.05 && pSt.tireLife > 0.45) {
      this.strategyUrgentProposed = false;
    }

    const weather = this.getActiveWeatherState();
    const wetness = weather.trackWetness;
    const curCat = getTireCategory(pSt.tireCompound);
    const needWetBucket = wetness >= 0.68 ? 'wet' : wetness >= 0.24 ? 'inter' : 'dry';

    if (
      !pit.requested &&
      this.raceElapsedSec >= 2.0 &&
      ((curCat === 'slick' && wetness >= 0.24) ||
        (curCat === 'inter' && wetness >= 0.68) ||
        (curCat !== 'slick' && wetness <= 0.19))
    ) {
      if (this.strategyWeatherBucket !== needWetBucket) {
        this.strategyWeatherBucket = needWetBucket;
        this.strategyInitialProposed = true;
        this.proposeTeamStrategies(needWetBucket === 'dry' ? 'weather_dry' : 'weather_wet');
        return;
      }
    }

    if (!this.strategyInitialProposed && this.raceElapsedSec >= 1.5 && pit.pitStopsCompleted === 0) {
      this.strategyInitialProposed = true;
      this.lastStrategyPosTier =
        this.player.position <= 3 ? 'front' : this.player.position <= 12 ? 'mid' : 'back';
      this.proposeTeamStrategies('initial');
      return;
    }

    if (
      !this.strategyUrgentProposed &&
      !pit.requested &&
      (pSt.frontWingDamage >= 0.16 || pSt.tireLife <= 0.3)
    ) {
      this.strategyUrgentProposed = true;
      this.proposeTeamStrategies(pSt.frontWingDamage >= 0.16 ? 'wing_damage' : 'tire_cliff');
      return;
    }

    // 중기·단기 기상 전망 변화(약 1.45랩 이내)에 따른 선제 피트 전략 갱신 (기존 Plan 선택 중이어도 수동 예약 전이면 재제안)
    const outlook = weather.forecast.outlook;
    const estLapSec = pSt.bestLapTime ?? pSt.lastLapTime ?? this.getReferenceLapSec();
    const forecastWindowSec = Math.max(45, estLapSec * 1.45);
    const outlookKey =
      outlook.phase !== 'steady_dry' &&
      outlook.phase !== 'steady_wet' &&
      outlook.etaSec !== null &&
      outlook.etaSec <= forecastWindowSec
        ? `${weather.condition}->${outlook.phase}`
        : '';
    if (
      outlookKey &&
      outlookKey !== this.lastForecastAlertedKey &&
      !pit.requested &&
      !this.pitStrategy.manualOverride
    ) {
      if (outlook.phase === 'intensifying_heavy') {
        this.lastForecastAlertedKey = outlookKey;
        this.proposeTeamStrategies('weather_worsening');
        return;
      }
      if (
        outlook.phase === 'easing_to_light' ||
        (outlook.phase === 'drying_soon' && wetness >= 0.22)
      ) {
        this.lastForecastAlertedKey = outlookKey;
        this.proposeTeamStrategies('weather_easing');
        return;
      }
      if (outlook.phase === 'rain_approaching' && wetness < 0.22) {
        this.lastForecastAlertedKey = outlookKey;
        this.proposeTeamStrategies('weather_forecast');
        return;
      }
    }

    // 순위 구간(선두/중위/하위) 변동 시 능동 전략 재평가 (25초 쿨다운, 수동 오버라이드 존중)
    const curPosTier: 'front' | 'mid' | 'back' =
      this.player.position <= 3 ? 'front' : this.player.position <= 12 ? 'mid' : 'back';
    if (
      this.strategyInitialProposed &&
      curPosTier !== this.lastStrategyPosTier &&
      this.strategyReevalCooldown <= 0 &&
      !pit.requested &&
      !this.pitStrategy.manualOverride &&
      this.pitStrategy.selectedId === null &&
      this.pitStrategy.triggerReason !== 'wing_damage' &&
      this.pitStrategy.triggerReason !== 'tire_cliff'
    ) {
      this.lastStrategyPosTier = curPosTier;
      this.strategyReevalCooldown = 25;
      this.proposeTeamStrategies('position_shift');
      return;
    }

    if (
      this.pitStrategy.selectedId !== null &&
      !this.pitStrategy.manualOverride &&
      this.pitStrategy.options
    ) {
      const chosen = this.pitStrategy.options[this.pitStrategy.selectedId - 1];
      if (
        chosen &&
        pSt.lap >= chosen.targetLap &&
        !pit.requested &&
        this.strategyAutoRequestedLap !== pSt.lap
      ) {
        if (!this.pitStrategy.customTireOverride) {
          pit.nextCompound = chosen.compound;
        }
        pit.requested = true;
        this.strategyAutoRequestedLap = pSt.lap;
        this.pushAlert(
          `${chosen.code} 실행 · BOX THIS LAP (${pit.nextCompound.toUpperCase()})`,
          'info',
          3.0
        );
        this.pushTeamRadio(
          `${chosen.code} 목표 랩입니다. 이번 랩 박스! ${pit.nextCompound.toUpperCase()} 타이어 준비 완료.`,
          'info',
          4.2,
          3,
          'strategy'
        );
      }
    }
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
    // 마지막 랩에서는 피트 권장/유도 무전을 차단해 파이널 랩 주행에 집중하도록 한다.
    if (pSt.retired || this.player.pit.stage !== 'NONE' || pSt.lap >= this.raceLaps) return;

    if (pSt.frontWingDamage < 0.05) this.radioWingWarned = false;
    if (pSt.tireLife > 0.35) this.radioCliffWarned = false;

    const pit = this.player.pit;
    if (this.raceLaps >= 2) {
      if (pit.pitStopsCompleted >= 1 && !this.radioMandatoryPitDone) {
        this.radioMandatoryPitDone = true;
        this.pushTeamRadio(
          '피트스톱 완료! 최소 1회 의무 피트 규정을 충족했습니다. 목표 페이스를 유지하세요.',
          'info',
          4.0,
          3,
          'mandatory_pit'
        );
        return;
      }
      if (pit.pitStopsCompleted === 0 && !pit.requested) {
        const isFinalPitChance =
          pSt.lap === this.raceLaps - 1 && pSt.trackProgressT >= 0.55;
        if (isFinalPitChance && !this.radioMandatoryPitUrgent) {
          this.radioMandatoryPitUrgent = true;
          this.pushTeamRadio(
            `의무 피트스톱 미완료! 이번 랩 피트인(H)하지 않으면 완주 시 +${MANDATORY_PIT_PENALTY_SEC}초 페널티가 부과됩니다!`,
            'urgent',
            5.2,
            4,
            'mandatory_pit'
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
            4.5,
            3,
            'mandatory_pit'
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
        5.0,
        4,
        'damage'
      );
      return;
    }

    // 2. 타이어 절벽(<= 30%) 진입 경고
    if (!this.radioCliffWarned && pSt.tireLife <= 0.3) {
      this.radioCliffWarned = true;
      this.pushTeamRadio(
        '타이어 절벽(Tire Cliff) 진입! 그립이 급격히 떨어집니다 — 이번 랩 피트인을 권장합니다.',
        'urgent',
        5.0,
        4,
        'tire'
      );
      return;
    }

    // 2.5 수막현상(Aquaplaning) 및 마른 노면 우천 타이어 과열 경고
    const curWetness = this.getActiveWeatherState().trackWetness;
    if (pSt.aquaplaning >= 0.35 && this.radioAquaCooldown <= 0) {
      this.radioAquaCooldown = 20.0;
      this.pushTeamRadio(
        '수막현상이 발생했습니다! 슬릭 타이어는 위험하니 감속하고 피트인을 검토하세요.',
        'urgent',
        4.6,
        3,
        'tire'
      );
      return;
    }
    if (
      isWetTire(pSt.tireCompound) &&
      curWetness <= 0.12 &&
      pSt.speedMps > 20 &&
      this.radioWetOverheatCooldown <= 0
    ) {
      this.radioWetOverheatCooldown = 25.0;
      this.pushTeamRadio(
        '마른 노면에서 우천 타이어가 급속 과열되고 있습니다! 슬릭 타이어로 교체하세요.',
        'warn',
        4.6,
        3,
        'tire'
      );
      return;
    }

    // 3. 그래블·잔디 이탈 직후 타이어 오염 경고 (비중요 텔레메트리 -> 상위 무전 중 폐기)
    if (
      pSt.tireDirt >= 0.45 &&
      (pSt.surface === 'asphalt' || pSt.surface === 'kerb') &&
      this.radioDirtCooldown <= 0
    ) {
      this.radioDirtCooldown = 18.0;
      this.pushTeamRadio(
        '타이어에 이물질이 묻었습니다. 2~3초간 그립이 떨어지니 코너 진입을 조심하세요.',
        'warn',
        3.8,
        1,
        'telemetry'
      );
      return;
    }

    // 4. 고속 코너 더티 에어 지속 경고 (비중요 텔레메트리 -> 상위 무전 중 폐기)
    if (pSt.dirtyAir >= 0.35) {
      this.radioDirtyAirHoldTimer += dt;
      if (this.radioDirtyAirHoldTimer >= 3.2 && this.radioDirtyAirCooldown <= 0) {
        this.radioDirtyAirCooldown = 26.0;
        this.radioDirtyAirHoldTimer = 0;
        this.pushTeamRadio(
          '앞차 더티 에어가 강합니다. 코너에서 라인을 살짝 비켜 다운포스와 타이어를 관리하세요.',
          'info',
          4.2,
          1,
          'telemetry'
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
      const aiCum = this.isGuestClient
        ? (aiSt.lap - 1 + aiSt.trackProgressT) * this.track.totalLength
        : aiSt.cumulativeDistance;
      const isAiAhead = aiCum > pSt.cumulativeDistance;
      const wasAiAhead = this.prevAiAheadOfPlayer.get(r.id);

      if (
        checkActive &&
        wasAiAhead === true &&
        !isAiAhead &&
        this.yellowOvertakeCooldown <= 0
      ) {
        const isHazard = this.racerIsHazard.get(r.id) ?? false;
        const passGap = pSt.cumulativeDistance - aiCum;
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

  /**
   * 차량이 실제 피트 진입 차선 내부에 들어섰는지 판정한다.
   * 라스베이거스처럼 진입로가 길고 최종 코너 에이펙스가 인접한 경우 트랙 경계 안쪽/연석 주행만으로 피트 빨림을 방지한다.
   */
  private isInPitEntryLane(st: CarPhysics['state']): boolean {
    const sample = this.track.samples[st.splineIndex];
    if (!sample) return false;
    const pitSign = this.track.getPitSideSign();
    const edgeW = pitSign > 0 ? sample.widthRight : sample.widthLeft;
    const latIntoPit = st.lateralOffset * pitSign;
    const entryStartS = this.track.getPitEntryStartS(-255);
    if (entryStartS < -280) {
      const curS = st.trackProgressT * this.track.totalLength;
      const sSigned = curS > this.track.totalLength * 0.5 ? curS - this.track.totalLength : curS;
      const requiredMargin = sSigned < -210 ? 2.4 : 1.85;
      return latIntoPit >= edgeW + requiredMargin;
    }
    return latIntoPit >= edgeW + 0.35;
  }

  private finalizeRaceStandings(): void {
    const pitRuleActive = this.isMultiCarRace() && this.raceLaps >= 2;
    const total = this.track.totalLength;
    const pitEntryWindowStart = total + this.track.getPitEntryStartS(-255) + 3;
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

  /** 플레이어 차량 기준 좌우 ±14m, 전방 20m, 후방 24m 이내 주변 차량의 상대 레이더 좌표를 산출한다. */
  private computeProximityBlips(): ProximityBlip[] {
    const inTimedQuali =
      this.phase === 'QUALIFYING' &&
      this.qualiState.mode === 'TIMED' &&
      this.qualiState.subPhase !== 'GARAGE' &&
      this.qualiState.subPhase !== 'PIT_IN';
    if (
      !this.isMultiCarRace() ||
      (!inTimedQuali && this.phase !== 'RACING' && this.phase !== 'GRID_LIGHTS') ||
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
      if (inTimedQuali && (r.qualiEliminatedRound > 0 || (!r.qualiOnTrack && !r.qualiInPitExit))) {
        continue;
      }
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
    const teamPitCrewStates = this.teams.map(() => ({
      approach01: 0,
      greenLight: false,
      scrambling01: 1,
    }));
    let pitCrewApproach01 = this.player.pit.crewApproach01;
    let pitCrewGreenLight = this.player.pit.greenLight;
    for (const r of this.racers) {
      const tIdx = r.pit.teamIndex;
      if (tIdx >= 0 && tIdx < teamPitCrewStates.length) {
        teamPitCrewStates[tIdx].approach01 = Math.max(
          teamPitCrewStates[tIdx].approach01,
          r.pit.crewApproach01
        );
        if (
          r.pit.unscheduled &&
          (r.pit.stage === 'ENTERING' || r.pit.stage === 'STOPPING' || r.pit.stage === 'SERVICING')
        ) {
          teamPitCrewStates[tIdx].scrambling01 = Math.min(
            teamPitCrewStates[tIdx].scrambling01,
            r.pit.crewScramble01
          );
        }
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

    const activeHumansCount = Math.max(
      1,
      this.racers.filter((r) => (r.isPlayer || r.isRemotePlayer) && r.qualiEliminatedRound === 0).length
    );

    const mergedPitCrewStates = this.netGuestTeamPitCrewStates
      ? teamPitCrewStates.map((loc, i) => {
          const rem = this.netGuestTeamPitCrewStates![i];
          if (!rem) return loc;
          return {
            approach01: Math.max(loc.approach01, rem.approach01),
            greenLight: loc.greenLight || rem.greenLight,
            scrambling01: Math.min(loc.scrambling01, rem.scrambling01),
          };
        })
      : teamPitCrewStates;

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
      pitStrategy: {
        ...this.pitStrategy,
        options: this.pitStrategy.options
          ? [{ ...this.pitStrategy.options[0] }, { ...this.pitStrategy.options[1] }]
          : null,
      },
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
      teamPitCrewStates: mergedPitCrewStates,
      weather: this.netGuestWeatherOverride ?? this.weatherManager.getState(),
      spectateRacerId: this.spectateRacerId,
      finishedCount: this.racers.filter((r) => r.physics.state.finished).length,
      activeRacersCount: this.racers.filter((r) => !r.physics.state.retired).length,
      podiumEntries:
        this.netGuestPodiumEntries ??
        (this.phase === 'PODIUM' || this.phase === 'RACE_RESULTS' ? this.buildPodiumEntries() : []),
      qualiState: { ...this.qualiState },
      weekendTires: this.mode === 'FULL_RACE' ? this.tireInventory.getSets() : [],
      weekendTireSummary: this.isMultiCarRace() ? this.tireInventory.getCompoundSummaries() : null,
      qualiSkipVoteCount: this.isGuestClient ? this.netGuestQualiSkipVoteIds.length : this.qualiSkipVoteIds.size,
      qualiSkipRequired: this.isGuestClient ? this.netGuestQualiSkipRequired : activeHumansCount,
      playerVotedQualiSkip: this.isGuestClient
        ? this.netGuestQualiSkipVoteIds.includes(this.player.id)
        : this.qualiSkipVoteIds.has(this.player.id),
      ghostMode: this.ghostMode,
      sfxEvents: events,
    };
  }
}
