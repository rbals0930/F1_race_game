import type { AiDifficulty } from '../ai/AiDriver';
import type { DrivingAssistLevel } from '../input/DrivingAssistConfig';
import type { QteDirection } from '../input/InputManager';
import type { TireCompound } from '../physics/CarPhysics';
import type {
  PitQteState,
  PitStopStage,
  PodiumEntry,
  QualiMode,
  QualiRunStage,
  QualiSubPhase,
  RaceControlAlert,
  RaceSfxEvent,
  SessionPhase,
  TireSetItem,
  WeatherPreset,
  WeatherState,
} from '../race/RaceSessionManager';
import type { SurfaceType } from '../track/types';

/** 네트워크 역할 구분 */
export type NetRole = 'solo' | 'host' | 'guest';

/** 멀티플레이 방 최대 참가 인원 (나머지 슬롯은 AI로 자동 채워져 총 22대 구성) */
export const MAX_ROOM_PLAYERS = 8;

/** 로컬 스토리지 닉네임(풀네임·3자리 코드) 저장 키 */
export const PROFILE_STORAGE_KEY = 'apex_gp_multi_profile_v1';

/** 참가자가 로비에서 설정하는 개인 프로필 */
export interface PlayerProfile {
  fullName: string;
  shortCode: string;
  teamId: string;
  driverIndex: 0 | 1;
  startCompound: TireCompound;
}

/** 대기실 참가자 1명의 동기화 정보 */
export interface RoomParticipant {
  /** 브라우저 세션 동안 변하지 않는 고유 참가자 식별자 (재연결 시 제어권 복구 키) */
  clientId: string;
  peerId: string;
  isHost: boolean;
  fullName: string;
  shortCode: string;
  teamId: string;
  driverIndex: 0 | 1;
  startCompound: TireCompound;
  ready: boolean;
  pingMs: number;
  racerId: string | null;
}

/** 방장이 결정하는 멀티 레이스 공통 설정 */
export interface RoomRaceSettings {
  trackId: string;
  raceMode: 'QUICK_RACE' | 'FULL_RACE';
  enableQualifying: boolean;
  raceLaps: number;
  difficulty: AiDifficulty;
  weather: WeatherPreset;
  ghostMode: boolean;
}

/** 방장이 브로드캐스트하는 대기실 전체 상태 */
export interface RoomLobbyState {
  roomCode: string;
  hostPeerId: string;
  status: 'LOBBY' | 'RACING';
  settings: RoomRaceSettings;
  participants: RoomParticipant[];
}

/** 게스트 → 방장: 로비 참가/프로필 변경 요청 */
export interface GuestHelloPacket {
  clientId: string;
  fullName: string;
  shortCode: string;
  teamId: string;
  driverIndex: 0 | 1;
  startCompound: TireCompound;
  ready: boolean;
}

/** 게스트 → 방장: 30~60Hz 주행 입력 패킷 */
export interface GuestInputPacket {
  clientId: string;
  seq: number;
  steer: number;
  throttle: number;
  brake: number;
  shiftUp: boolean;
  shiftDown: boolean;
  autoGear: boolean;
  drivingAssist: DrivingAssistLevel;
  pitToggle: boolean;
  pitRequestedOverride: boolean | null;
  nextCompound: TireCompound | null;
  resetPressed: boolean;
  qteDirection: QteDirection | null;
  qteActionPressed: boolean;
  qualiLaunch: boolean;
  qualiTireSetId: string | null;
  qualiSkipVoteToggle: boolean;
  restartVote: 'propose' | 'yes' | 'no' | null;
}

/** ESC 레이스/퀄리 재시작 전원 동의 투표 상태 */
export interface RestartVoteState {
  active: boolean;
  initiatorCode: string;
  targetLabel: string;
  yesClientIds: string[];
  required: number;
  remainingSec: number;
}

/** 방장 시뮬레이션의 원격 게스트 개별 시간제 퀄리파잉 스냅샷 */
export interface RemoteHumanQualiSnapshot {
  subPhase: QualiSubPhase;
  runStage: QualiRunStage;
  qualiOnTrack: boolean;
  qualiInPitExit: boolean;
  garageExitProgress: number;
  garageReturnProgress: number;
  fittedTireSetId: string | null;
}

/** 방장이 브로드캐스트할 때 RaceSessionManager에서 수집하는 멀티 확장 상태 */
export interface HostBroadcastExtras {
  qualiSkipVoteIds: string[];
  qualiSkipRequired: number;
  remoteQualiStates: Map<string, RemoteHumanQualiSnapshot>;
  remoteWeekendTires: Map<string, TireSetItem[]>;
  remoteJumpStarts: Map<string, { triggered: boolean; penaltySec: number }>;
  remoteBlueFlags: Map<string, boolean>;
  remoteSlowdowns: Map<string, number>;
  remoteEvents: Array<{ racerId: string; alert?: RaceControlAlert; sfx?: RaceSfxEvent }>;
}

/** 레이스 시작 시 참가자-차량 매핑 정보 */
export interface MultiplayerRacerAssignment {
  clientId: string;
  peerId: string;
  racerId: string;
  teamId: string;
  driverIndex: 0 | 1;
  fullName: string;
  shortCode: string;
  startCompound: TireCompound;
  isHost: boolean;
}

/** 방장 → 전원: 레이스 시작 동기화 패킷 */
export interface RaceStartPacket {
  /** 재경기(다시 레이스) 구분용 고유 시작 ID */
  startId: number;
  settings: RoomRaceSettings;
  assignments: MultiplayerRacerAssignment[];
  /** 22대 차량 ID의 그리드 정렬 순서 (1위 -> 22위) */
  gridOrder: string[];
}

/** 레이스 진행 중 동기화되는 차량별 경량 메타 상태 (기본값 0/false/null 생략으로 6KB 미만 유지) */
export interface NetRacerMeta {
  id: string;
  position: number;
  lap: number;
  tireLife: number;
  tireCompound: TireCompound;
  gapToLeaderSec?: number;
  intervalSec?: number;
  penaltySeconds?: number;
  retired?: boolean;
  finished?: boolean;
  pitStage?: PitStopStage;
  pitStopsCompleted?: number;
  qualiTimeSec?: number | null;
  qualiEliminatedRound?: 0 | 1 | 2;
  gridPosition?: number;
  bestLapTime?: number | null;
  frontWingDamage?: number;
  chassisDamage?: number;
  pitRequested?: boolean;
  nextCompound?: TireCompound;
  jackLiftM?: number;
  wheelDetachM?: number;
  mandatoryPitLap?: number;
  serviceTimer?: number;
  serviceDuration?: number;
  preWorkDuration?: number;
  unscheduled?: boolean;
  servedPenaltySec?: number;
  aquaplaning?: number;
  tireDirt?: number;
  dirtyAir?: number;
  qualiSubPhase?: QualiSubPhase;
  qualiRunStage?: QualiRunStage;
  qualiOnTrack?: boolean;
  qualiInPitExit?: boolean;
  garageExitProgress?: number;
  garageReturnProgress?: number;
  fittedTireSetId?: string | null;
  currentLapTime?: number;
  lastLapTime?: number | null;
  sectorTimes?: [number | null, number | null, number | null];
  lastCompletedSectors?: [number | null, number | null, number | null];
  trackLimitWarnings?: number;
  currentLapInvalid?: boolean;
  surface?: SurfaceType;
  slipRatio?: number;
  kerbIntensity?: number;
  blueFlag?: boolean;
  jumpStartTriggered?: boolean;
  jumpStartPenaltySec?: number;
  slowdownRemainingSec?: number;
  qte?: PitQteState;
  weekendTires?: TireSetItem[];
}

/** 방장 → 게스트: 레이스 진행 메타 스냅샷 */
export interface RaceMetaSnapshot {
  seq: number;
  phase: SessionPhase;
  qualiRound: 0 | 1 | 2 | 3;
  qualiMode: QualiMode;
  qualiTimeRemainingSec: number;
  qualiTotalDurationSec: number;
  trackEvolution01: number;
  carsOnTrackCount: number;
  qualiSkipVoteIds?: string[];
  qualiSkipRequired: number;
  playerCanAdvanceQuali: boolean;
  lightsCount: number;
  raceElapsedSec: number;
  sectorYellowFlags: [boolean, boolean, boolean];
  weather: WeatherState;
  racers: NetRacerMeta[];
  teamPitCrewStates?: Array<{ approach01: number; greenLight: boolean; scrambling01: number }>;
  podiumEntries?: PodiumEntry[];
  restartVote?: RestartVoteState | null;
}

/** 방장 → 게스트: 즉시 전달할 이산 이벤트 */
export type NetRaceEvent =
  | { type: 'sfx'; event: RaceSfxEvent }
  | { type: 'alert'; alert: RaceControlAlert }
  | { type: 'restart_executed'; label: string }
  | { type: 'return_to_lobby'; reason: string }
  | { type: 'host_closing'; reason: string };

/** 바이너리 포즈 스냅샷 디코딩 결과 */
export interface DecodedCarPose {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  roll: number;
  bounceY: number;
  steerAngle: number;
  wheelSpinAngle: number;
  speedMps: number;
  rpm: number;
  trackProgressT: number;
  gear: number;
  drsActive: boolean;
  retired: boolean;
  finished: boolean;
  throttle: number;
  brake: number;
  frontWingDamage: number;
  tireCompound: TireCompound;
}

export interface DecodedPoseSnapshot {
  seq: number;
  serverTimeMs: number;
  cars: DecodedCarPose[];
}

const COMPOUND_LIST: readonly TireCompound[] = ['soft', 'medium', 'hard', 'intermediate', 'wet'];
const POSE_HEADER_FLOATS = 3;
const FLOATS_PER_CAR = 13;

function compoundToIndex(c: TireCompound): number {
  const idx = COMPOUND_LIST.indexOf(c);
  return idx >= 0 ? idx : 1;
}

function indexToCompound(idx: number): TireCompound {
  return COMPOUND_LIST[idx] ?? 'medium';
}

/** 22대 차량의 실시간 포즈를 경량 Float32Array 바이너리로 직렬화한다. */
export function encodePoseSnapshot(
  seq: number,
  serverTimeMs: number,
  cars: readonly DecodedCarPose[]
): Float32Array {
  const buf = new Float32Array(POSE_HEADER_FLOATS + cars.length * FLOATS_PER_CAR);
  buf[0] = seq;
  buf[1] = serverTimeMs;
  buf[2] = cars.length;

  for (let i = 0; i < cars.length; i++) {
    const c = cars[i];
    const base = POSE_HEADER_FLOATS + i * FLOATS_PER_CAR;
    buf[base] = c.x;
    buf[base + 1] = c.y;
    buf[base + 2] = c.z;
    buf[base + 3] = c.yaw;
    buf[base + 4] = c.pitch;
    buf[base + 5] = c.roll;
    buf[base + 6] = c.bounceY;
    buf[base + 7] = c.steerAngle;
    buf[base + 8] = c.wheelSpinAngle;
    buf[base + 9] = c.speedMps;
    buf[base + 10] = c.rpm;
    buf[base + 11] = c.trackProgressT;

    // 기어(-1..8 -> 0..9), DRS, 리타이어, 완주, 브레이크(0..15), 윙 파손(0..15), 컴파운드(0..4), 스로틀(0..15)을 22비트에 패킹 (Float32 무손실)
    const gearBits = Math.max(0, Math.min(15, Math.round(c.gear) + 1));
    const drsBit = c.drsActive ? 1 << 4 : 0;
    const retBit = c.retired ? 1 << 5 : 0;
    const finBit = c.finished ? 1 << 6 : 0;
    const brakeBits = Math.max(0, Math.min(15, Math.round(c.brake * 15))) << 7;
    const dmgBits = Math.max(0, Math.min(15, Math.round((c.frontWingDamage / 0.4) * 15))) << 11;
    const compBits = (compoundToIndex(c.tireCompound) & 0x7) << 15;
    const throttleBits = Math.max(0, Math.min(15, Math.round(c.throttle * 15))) << 18;
    buf[base + 12] = gearBits | drsBit | retBit | finBit | brakeBits | dmgBits | compBits | throttleBits;
  }
  return buf;
}

/** 수신한 Float32Array/ArrayBuffer 바이너리 포즈 스냅샷을 차량 포즈 배열로 복원한다. */
export function decodePoseSnapshot(raw: ArrayBuffer | ArrayBufferView): DecodedPoseSnapshot | null {
  const buf =
    raw instanceof Float32Array
      ? raw
      : ArrayBuffer.isView(raw)
        ? new Float32Array(raw.buffer, raw.byteOffset, Math.floor(raw.byteLength / 4))
        : new Float32Array(raw);

  if (buf.length < POSE_HEADER_FLOATS) return null;
  const seq = buf[0];
  const serverTimeMs = buf[1];
  const count = Math.floor(buf[2]);
  if (count < 0 || buf.length < POSE_HEADER_FLOATS + count * FLOATS_PER_CAR) {
    return null;
  }

  const cars: DecodedCarPose[] = new Array(count);
  for (let i = 0; i < count; i++) {
    const base = POSE_HEADER_FLOATS + i * FLOATS_PER_CAR;
    const flags = Math.round(buf[base + 12]);
    cars[i] = {
      x: buf[base],
      y: buf[base + 1],
      z: buf[base + 2],
      yaw: buf[base + 3],
      pitch: buf[base + 4],
      roll: buf[base + 5],
      bounceY: buf[base + 6],
      steerAngle: buf[base + 7],
      wheelSpinAngle: buf[base + 8],
      speedMps: buf[base + 9],
      rpm: buf[base + 10],
      trackProgressT: buf[base + 11],
      gear: (flags & 0xf) - 1,
      drsActive: (flags & (1 << 4)) !== 0,
      retired: (flags & (1 << 5)) !== 0,
      finished: (flags & (1 << 6)) !== 0,
      brake: ((flags >> 7) & 0xf) / 15,
      frontWingDamage: (((flags >> 11) & 0xf) / 15) * 0.4,
      tireCompound: indexToCompound((flags >> 15) & 0x7),
      throttle: ((flags >> 18) & 0xf) / 15,
    };
  }
  return { seq, serverTimeMs, cars };
}

/** 재연결 시에도 참가자 슬롯을 확정 식별하기 위한 세션 고유 clientId를 생성한다. */
export function generateClientId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `cli_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

/** 헷갈리는 문자(0/O, 1/I)를 제외한 6자리 대문자 방 코드를 생성한다. */
export function generateRoomCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

/** 사용자가 입력한 방 코드를 대문자 영숫자 6자리로 정규화한다. */
export function normalizeRoomCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
}

/** 풀네임 입력값을 안전한 길이(최대 20자)로 정리한다. */
export function sanitizeFullName(raw: string, fallback = 'Player'): string {
  const trimmed = raw.trim().replace(/\s+/g, ' ').slice(0, 20);
  return trimmed.length > 0 ? trimmed : fallback;
}

/** 3자리 요약 코드를 영문/숫자 대문자 3자리로 정리한다. */
export function sanitizeShortCode(raw: string, fallback = 'PLY'): string {
  const cleaned = raw.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 3);
  if (cleaned.length >= 2) {
    return cleaned.padEnd(3, 'X');
  }
  return fallback.toUpperCase().slice(0, 3).padEnd(3, 'X');
}
