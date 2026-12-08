import { DEFAULT_DRIVING_ASSIST, type DrivingAssistLevel } from '../input/DrivingAssistConfig';
import type { ControlInput, QteDirection } from '../input/InputManager';
import type { TireCompound } from '../physics/CarPhysics';
import type { RaceRacer, RaceSfxEvent, SessionSnapshot } from '../race/RaceSessionManager';
import type { TeamDef } from '../track/types';
import {
  MAX_ROOM_PLAYERS,
  sanitizeFullName,
  sanitizeShortCode,
  type DecodedCarPose,
  type GuestHelloPacket,
  type GuestInputPacket,
  type HostBroadcastExtras,
  type MultiplayerRacerAssignment,
  type NetRacerMeta,
  type PlayerProfile,
  type RaceMetaSnapshot,
  type RaceStartPacket,
  type RestartVoteState,
  type RoomLobbyState,
  type RoomParticipant,
  type RoomRaceSettings,
} from './Protocol';
import type { RoomClient } from './RoomClient';

const DISCONNECT_AI_GRACE_MS = 6000;
const RESTART_VOTE_TIMEOUT_MS = 20000;

interface BufferedGuestInput {
  seq: number;
  steer: number;
  throttle: number;
  brake: number;
  autoGear: boolean;
  drivingAssist: DrivingAssistLevel;
  /** 원샷 버튼/상태는 방장 시뮬레이션 틱이 소비할 때까지 래치한다. */
  pendingShiftUp: boolean;
  pendingShiftDown: boolean;
  pendingPitToggle: boolean;
  pendingPitRequested: boolean | null;
  pendingNextCompound: TireCompound | null;
  pendingReset: boolean;
  pendingQteDirection: QteDirection | null;
  pendingQteAction: boolean;
  pendingQualiLaunch: boolean;
  pendingQualiTireSetId: string | null;
  pendingQualiSkipVote: boolean;
  lastReceivedMs: number;
}

export interface ConsumedRemoteCommands {
  inputs: Map<string, ControlInput>;
  autoGearOverrides: Map<string, boolean>;
  drivingAssists: Map<string, DrivingAssistLevel>;
  pitToggles: string[];
  pitRequestedOverrides: Array<{ racerId: string; requested: boolean }>;
  nextCompounds: Array<{ racerId: string; compound: TireCompound }>;
  resets: string[];
  qualiLaunches: string[];
  qualiTireSets: Array<{ racerId: string; setId: string }>;
  qualiSkipVotes: string[];
}

/**
 * 방장(Host) 전용 권위 컨트롤러.
 * - 대기실 참가자 목록 및 팀/드라이버 중복 배정 관리 (세션 고유 clientId 기반)
 * - 게스트 입력(주행·QTE·개러지 출차·타이어 세트·퀄리 스킵/재시작 투표) 수신·래치
 * - 일시 연결 끊김 유예(6초) 및 재연결 시 제어권 즉시 복구
 * - 고정 불변 슬롯 순서 20Hz 바이너리 포즈 스냅샷 + 5~10Hz 레이스 메타 + 개인/공용 이벤트 브로드캐스트
 */
export class HostAuthority {
  private readonly client: RoomClient;
  private readonly teams: readonly TeamDef[];
  private lobbyState: RoomLobbyState;

  private readonly peerToClientId = new Map<string, string>();
  private readonly clientToRacerId = new Map<string, string>();
  private readonly guestInputs = new Map<string, BufferedGuestInput>();
  private readonly disconnectedSinceMs = new Map<string, number>();
  private readonly convertedToAiClients = new Set<string>();
  private lastStartPacket: RaceStartPacket | null = null;

  private startIdSeq = 0;
  private poseSeq = 0;
  private metaSeq = 0;
  private poseAccumSec = 0;
  private metaAccumSec = 0;
  private poseEpochMs = performance.now();
  private lastSentWeekendTiresKey = new Map<string, string>();
  private pingTimer: number | null = null;
  private activeRestartVote: {
    initiatorCode: string;
    targetLabel: string;
    yesClientIds: Set<string>;
    expiresAtMs: number;
  } | null = null;

  private onLobbyChanged: (state: RoomLobbyState) => void;
  private onGuestDisconnectedInRace: (clientId: string, racerId: string | null) => void;
  private onGuestReconnectedInRace: (clientId: string, racerId: string) => void;
  private onRestartApproved?: () => void;
  private onHostAlert?: (text: string, tone: 'info' | 'warn' | 'penalty' | 'drs') => void;

  constructor(
    client: RoomClient,
    hostPeerId: string,
    hostClientId: string,
    teams: readonly TeamDef[],
    hostProfile: PlayerProfile,
    initialSettings: RoomRaceSettings,
    onLobbyChanged: (state: RoomLobbyState) => void,
    onGuestDisconnectedInRace: (clientId: string, racerId: string | null) => void,
    onGuestReconnectedInRace: (clientId: string, racerId: string) => void,
    onRestartApproved?: () => void,
    onHostAlert?: (text: string, tone: 'info' | 'warn' | 'penalty' | 'drs') => void
  ) {
    this.client = client;
    this.teams = teams;
    this.onLobbyChanged = onLobbyChanged;
    this.onGuestDisconnectedInRace = onGuestDisconnectedInRace;
    this.onGuestReconnectedInRace = onGuestReconnectedInRace;
    this.onRestartApproved = onRestartApproved;
    this.onHostAlert = onHostAlert;

    this.peerToClientId.set(hostPeerId, hostClientId);

    const hostEntry: RoomParticipant = {
      clientId: hostClientId,
      peerId: hostPeerId,
      isHost: true,
      fullName: sanitizeFullName(hostProfile.fullName, 'Host'),
      shortCode: sanitizeShortCode(hostProfile.shortCode, 'HST'),
      teamId: hostProfile.teamId,
      driverIndex: hostProfile.driverIndex,
      startCompound: hostProfile.startCompound,
      ready: true,
      pingMs: 0,
      racerId: null,
    };

    this.lobbyState = {
      roomCode: client.roomCode,
      hostPeerId,
      status: 'LOBBY',
      settings: { ...initialSettings },
      participants: [hostEntry],
    };

    // 3초마다 연결된 게스트들의 RTT(핑)를 측정해 대기실에 반영한다.
    this.pingTimer = window.setInterval(() => {
      void this.refreshPings();
    }, 3000);
  }

  public getLobbyState(): RoomLobbyState {
    return this.lobbyState;
  }

  public getRestartVoteSnapshot(): RestartVoteState | null {
    if (!this.activeRestartVote) return null;
    const now = performance.now();
    if (now >= this.activeRestartVote.expiresAtMs) {
      this.activeRestartVote = null;
      const msg = '재시작 투표 시간이 만료되어 취소되었습니다.';
      this.onHostAlert?.(msg, 'warn');
      this.client.sendRaceEvent({
        type: 'alert',
        alert: { text: msg, tone: 'warn', ttl: 3.0 },
      });
      return null;
    }
    const activeParticipants = this.lobbyState.participants.filter(
      (p) => !this.convertedToAiClients.has(p.clientId)
    );
    const required = Math.max(1, activeParticipants.length);
    return {
      active: true,
      initiatorCode: this.activeRestartVote.initiatorCode,
      targetLabel: this.activeRestartVote.targetLabel,
      yesClientIds: Array.from(this.activeRestartVote.yesClientIds),
      required,
      remainingSec: Math.max(0, (this.activeRestartVote.expiresAtMs - now) / 1000),
    };
  }

  /**
   * ESC 레이스/퀄리 재시작 전원 동의 투표를 처리한다.
   * 참여 중인 모든 인간 플레이어가 찬성할 때만 재시작을 실행하며, 1명이라도 거절 시 즉시 부결된다.
   */
  public handleRestartVote(
    clientId: string,
    vote: 'propose' | 'yes' | 'no',
    targetLabel = '레이스 재시작'
  ): void {
    const activeParticipants = this.lobbyState.participants.filter(
      (p) => !this.convertedToAiClients.has(p.clientId)
    );
    const required = Math.max(1, activeParticipants.length);
    const initiator = this.lobbyState.participants.find((p) => p.clientId === clientId);
    const voterCode = initiator?.shortCode ?? 'PLY';

    if (vote === 'no') {
      if (this.activeRestartVote) {
        this.activeRestartVote = null;
        this.metaAccumSec = 999;
        const msg = `${voterCode}님이 재시작 투표를 거절해 취소되었습니다.`;
        this.onHostAlert?.(msg, 'warn');
        this.client.sendRaceEvent({
          type: 'alert',
          alert: { text: msg, tone: 'warn', ttl: 3.2 },
        });
      }
      return;
    }

    if (!this.activeRestartVote) {
      this.activeRestartVote = {
        initiatorCode: voterCode,
        targetLabel,
        yesClientIds: new Set([clientId]),
        expiresAtMs: performance.now() + RESTART_VOTE_TIMEOUT_MS,
      };
      if (required > 1) {
        const msg = `${voterCode}님이 ${targetLabel} 투표를 제안했습니다 (1/${required})`;
        this.onHostAlert?.(msg, 'info');
        this.client.sendRaceEvent({
          type: 'alert',
          alert: { text: msg, tone: 'info', ttl: 3.5 },
        });
      }
    } else {
      this.activeRestartVote.yesClientIds.add(clientId);
    }

    // 모든 활성 인간 참가자가 찬성했는지 확인
    const allAgreed =
      this.activeRestartVote !== null &&
      activeParticipants.every((p) => this.activeRestartVote!.yesClientIds.has(p.clientId));

    if (allAgreed && this.activeRestartVote) {
      const label = this.activeRestartVote.targetLabel;
      this.activeRestartVote = null;
      this.metaAccumSec = 999;
      this.client.sendRaceEvent({ type: 'restart_executed', label });
      this.onRestartApproved?.();
    } else {
      this.metaAccumSec = 999;
    }
  }

  /** 방장 본인 프로필(닉네임, 3자리 코드, 팀/드라이버, 타이어) 갱신 */
  public updateHostProfile(profile: PlayerProfile): void {
    const host = this.lobbyState.participants.find((p) => p.isHost);
    if (!host) return;
    host.fullName = sanitizeFullName(profile.fullName, 'Host');
    host.shortCode = sanitizeShortCode(profile.shortCode, 'HST');
    const resolved = this.resolveAvailableSlot(profile.teamId, profile.driverIndex, host.clientId);
    host.teamId = resolved.teamId;
    host.driverIndex = resolved.driverIndex;
    host.startCompound = profile.startCompound;
    this.broadcastLobbyState();
  }

  /** 방장 레이스 설정(모드, 퀄리, 트랙, 랩 수, 난이도, 날씨, 고스트 모드) 갱신 */
  public updateSettings(patch: Partial<RoomRaceSettings>): void {
    this.lobbyState.settings = { ...this.lobbyState.settings, ...patch };
    this.broadcastLobbyState();
  }

  /** 새 피어가 접속했을 때 현재 로비 상태를 전송한다. */
  public handlePeerJoin(peerId: string): void {
    this.client.sendLobbyState(this.lobbyState, peerId);
  }

  /** 게스트로부터 로비 참가/프로필 업데이트 또는 레이스 중 재연결 패킷을 수신한다. */
  public handleGuestHello(peerId: string, packet: GuestHelloPacket): void {
    const clientId = packet.clientId || peerId;
    this.peerToClientId.set(peerId, clientId);

    if (this.lobbyState.status === 'RACING') {
      const existingRacerId = this.clientToRacerId.get(clientId);
      if (existingRacerId) {
        const participant = this.lobbyState.participants.find((p) => p.clientId === clientId);
        if (participant) {
          participant.peerId = peerId;
        }
        this.disconnectedSinceMs.delete(clientId);
        if (this.convertedToAiClients.delete(clientId)) {
          this.onGuestReconnectedInRace(clientId, existingRacerId);
        }
        this.client.sendLobbyState(this.lobbyState, peerId);
        if (this.lastStartPacket) {
          const updatedAssigns = this.lastStartPacket.assignments.map((a) =>
            a.clientId === clientId ? { ...a, peerId } : a
          );
          this.lastStartPacket = { ...this.lastStartPacket, assignments: updatedAssigns };
          this.client.sendRaceStart(this.lastStartPacket, peerId);
        }
        return;
      }
      this.client.sendLobbyState(this.lobbyState, peerId);
      return;
    }

    const existing = this.lobbyState.participants.find(
      (p) => p.clientId === clientId || p.peerId === peerId
    );
    const resolved = this.resolveAvailableSlot(packet.teamId, packet.driverIndex, clientId);
    if (existing) {
      existing.clientId = clientId;
      existing.peerId = peerId;
      existing.fullName = sanitizeFullName(packet.fullName, 'Guest');
      existing.shortCode = sanitizeShortCode(packet.shortCode, 'GST');
      existing.teamId = resolved.teamId;
      existing.driverIndex = resolved.driverIndex;
      existing.startCompound = packet.startCompound;
      existing.ready = packet.ready;
    } else {
      if (this.lobbyState.participants.length >= MAX_ROOM_PLAYERS) {
        this.client.sendLobbyState(this.lobbyState, peerId);
        return;
      }
      this.lobbyState.participants.push({
        clientId,
        peerId,
        isHost: false,
        fullName: sanitizeFullName(packet.fullName, 'Guest'),
        shortCode: sanitizeShortCode(packet.shortCode, 'GST'),
        teamId: resolved.teamId,
        driverIndex: resolved.driverIndex,
        startCompound: packet.startCompound,
        ready: packet.ready,
        pingMs: 0,
        racerId: null,
      });
    }
    this.broadcastLobbyState();
  }

  /**
   * 피어 연결 해제 처리:
   * - LOBBY에서는 즉시 대기실에서 제거
   * - RACING 중에는 즉시 AI에 넘기지 않고 6초 유예 타이머만 시작(재연결 허용)
   */
  public handlePeerLeave(peerId: string): void {
    const clientId =
      this.peerToClientId.get(peerId) ??
      this.lobbyState.participants.find((p) => p.peerId === peerId)?.clientId ??
      peerId;
    this.peerToClientId.delete(peerId);

    if (this.lobbyState.status === 'RACING') {
      const activeParticipant = this.lobbyState.participants.find((p) => p.clientId === clientId);
      if (activeParticipant && activeParticipant.peerId !== peerId) {
        return;
      }
      if (this.clientToRacerId.has(clientId) && !this.disconnectedSinceMs.has(clientId)) {
        this.disconnectedSinceMs.set(clientId, performance.now());
      }
      return;
    }

    this.guestInputs.delete(clientId);
    const beforeLen = this.lobbyState.participants.length;
    this.lobbyState.participants = this.lobbyState.participants.filter(
      (p) => p.clientId !== clientId && p.peerId !== peerId
    );
    if (this.lobbyState.participants.length !== beforeLen) {
      this.broadcastLobbyState();
    }
  }

  /** 게스트로부터 주행·QTE·퀄리·투표 입력 패킷을 수신해 clientId 버퍼에 저장한다. */
  public handleGuestInput(peerId: string, packet: GuestInputPacket): void {
    const clientId = packet.clientId || this.peerToClientId.get(peerId) || peerId;
    this.peerToClientId.set(peerId, clientId);
    this.disconnectedSinceMs.delete(clientId);

    if (this.convertedToAiClients.delete(clientId)) {
      const rid = this.clientToRacerId.get(clientId);
      if (rid) {
        this.onGuestReconnectedInRace(clientId, rid);
      }
    }

    const participant = this.lobbyState.participants.find((p) => p.clientId === clientId);
    if (participant && participant.peerId !== peerId) {
      participant.peerId = peerId;
    }

    if (packet.restartVote) {
      this.handleRestartVote(clientId, packet.restartVote);
    }

    const prev = this.guestInputs.get(clientId);
    if (prev && packet.seq < prev.seq) {
      return;
    }
    this.guestInputs.set(clientId, {
      seq: packet.seq,
      steer: Math.max(-1, Math.min(1, packet.steer)),
      throttle: Math.max(0, Math.min(1, packet.throttle)),
      brake: Math.max(0, Math.min(1, packet.brake)),
      autoGear: packet.autoGear,
      drivingAssist: packet.drivingAssist ?? DEFAULT_DRIVING_ASSIST,
      pendingShiftUp: (prev?.pendingShiftUp ?? false) || packet.shiftUp,
      pendingShiftDown: (prev?.pendingShiftDown ?? false) || packet.shiftDown,
      pendingPitToggle: (prev?.pendingPitToggle ?? false) || packet.pitToggle,
      pendingPitRequested:
        packet.pitRequestedOverride !== null && packet.pitRequestedOverride !== undefined
          ? packet.pitRequestedOverride
          : (prev?.pendingPitRequested ?? null),
      pendingNextCompound: packet.nextCompound ?? prev?.pendingNextCompound ?? null,
      pendingReset: (prev?.pendingReset ?? false) || packet.resetPressed,
      pendingQteDirection: packet.qteDirection ?? prev?.pendingQteDirection ?? null,
      pendingQteAction: (prev?.pendingQteAction ?? false) || packet.qteActionPressed,
      pendingQualiLaunch: (prev?.pendingQualiLaunch ?? false) || packet.qualiLaunch,
      pendingQualiTireSetId: packet.qualiTireSetId ?? prev?.pendingQualiTireSetId ?? null,
      pendingQualiSkipVote: (prev?.pendingQualiSkipVote ?? false) || packet.qualiSkipVoteToggle,
      lastReceivedMs: performance.now(),
    });
  }

  /**
   * 현재 대기실 참가자들과 나머지 AI 슬롯을 합쳐 총 22대 레이스 시작 패킷을 생성·전송한다.
   */
  public buildAndBroadcastRaceStart(): RaceStartPacket {
    this.lobbyState.status = 'RACING';
    this.clientToRacerId.clear();
    this.guestInputs.clear();
    this.disconnectedSinceMs.clear();
    this.convertedToAiClients.clear();
    this.activeRestartVote = null;
    this.poseSeq = 0;
    this.metaSeq = 0;
    this.poseAccumSec = 0;
    this.metaAccumSec = 0;
    this.poseEpochMs = performance.now();
    this.lastSentWeekendTiresKey.clear();
    this.startIdSeq++;

    // 1. 참가자 슬롯 확정 (중복 방지 재검증)
    const usedSlots = new Set<string>();
    const assignments: MultiplayerRacerAssignment[] = [];

    for (const p of this.lobbyState.participants) {
      let teamId = p.teamId;
      let driverIndex: 0 | 1 = p.driverIndex;
      let key = `${teamId}_${driverIndex}`;
      if (usedSlots.has(key)) {
        const free = this.findFirstUnusedSlot(usedSlots);
        teamId = free.teamId;
        driverIndex = free.driverIndex;
        key = `${teamId}_${driverIndex}`;
      }
      usedSlots.add(key);

      const racerId = p.isHost ? 'player' : `remote_${p.clientId}`;
      p.teamId = teamId;
      p.driverIndex = driverIndex;
      p.racerId = racerId;
      if (!p.isHost) {
        this.clientToRacerId.set(p.clientId, racerId);
      }

      assignments.push({
        clientId: p.clientId,
        peerId: p.peerId,
        racerId,
        teamId,
        driverIndex,
        fullName: p.fullName,
        shortCode: p.shortCode,
        startCompound: p.startCompound,
        isHost: p.isHost,
      });
    }

    // 2. 나머지 빈 슬롯은 AI로 채워 총 22대 그리드 순서 생성
    const humanIds = assignments.map((a) => a.racerId);
    const aiIds: string[] = [];
    for (const team of this.teams) {
      for (let dIdx = 0; dIdx < team.drivers.length; dIdx++) {
        const slotKey = `${team.id}_${dIdx}`;
        if (!usedSlots.has(slotKey)) {
          aiIds.push(`ai_${team.id}_${dIdx}`);
        }
      }
    }

    for (let i = humanIds.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = humanIds[i];
      humanIds[i] = humanIds[j];
      humanIds[j] = tmp;
    }

    for (let i = aiIds.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = aiIds[i];
      aiIds[i] = aiIds[j];
      aiIds[j] = tmp;
    }

    const gridOrder = [...humanIds, ...aiIds];
    const startPacket: RaceStartPacket = {
      startId: this.startIdSeq,
      settings: { ...this.lobbyState.settings },
      assignments,
      gridOrder,
    };
    this.lastStartPacket = startPacket;

    this.client.sendRaceStart(startPacket);
    this.broadcastLobbyState();
    return startPacket;
  }

  /** 방장 시뮬레이션 틱에서 소비할 원격 플레이어 입력 및 피트/퀄리 명령을 반환한다. */
  public consumeRemoteCommands(): ConsumedRemoteCommands {
    const inputs = new Map<string, ControlInput>();
    const autoGearOverrides = new Map<string, boolean>();
    const drivingAssists = new Map<string, DrivingAssistLevel>();
    const pitToggles: string[] = [];
    const pitRequestedOverrides: Array<{ racerId: string; requested: boolean }> = [];
    const nextCompounds: Array<{ racerId: string; compound: TireCompound }> = [];
    const resets: string[] = [];
    const qualiLaunches: string[] = [];
    const qualiTireSets: Array<{ racerId: string; setId: string }> = [];
    const qualiSkipVotes: string[] = [];
    const now = performance.now();

    for (const [clientId, racerId] of this.clientToRacerId.entries()) {
      const disconnAt = this.disconnectedSinceMs.get(clientId);
      if (
        disconnAt !== undefined &&
        now - disconnAt >= DISCONNECT_AI_GRACE_MS &&
        !this.convertedToAiClients.has(clientId)
      ) {
        this.convertedToAiClients.add(clientId);
        this.onGuestDisconnectedInRace(clientId, racerId);
      }

      if (this.convertedToAiClients.has(clientId)) {
        continue;
      }

      const buf = this.guestInputs.get(clientId);
      const stale = !buf || now - buf.lastReceivedMs > 1500;
      const steer = stale ? 0 : buf.steer;
      const throttle = stale ? 0 : buf.throttle;
      const brake = stale ? 0 : buf.brake;
      const shiftUp = !stale && buf.pendingShiftUp;
      const shiftDown = !stale && buf.pendingShiftDown;
      const qteDir = !stale ? (buf.pendingQteDirection ?? undefined) : undefined;
      const qteAction = !stale && buf.pendingQteAction;

      inputs.set(racerId, {
        steer,
        throttle,
        brake,
        shiftUpPressed: shiftUp,
        shiftDownPressed: shiftDown,
        cameraTogglePressed: false,
        lineTogglePressed: false,
        gearModeTogglePressed: false,
        resetPressed: false,
        pausePressed: false,
        qteDirPressed: qteDir ?? null,
        qteActionPressed: qteAction,
        activeDevice: 'keyboard',
        anyInputTriggered: throttle > 0.05 || brake > 0.05 || Math.abs(steer) > 0.05,
      });

      if (buf) {
        autoGearOverrides.set(racerId, buf.autoGear);
        drivingAssists.set(racerId, buf.drivingAssist);
        if (buf.pendingPitToggle) {
          pitToggles.push(racerId);
          buf.pendingPitToggle = false;
        }
        if (buf.pendingPitRequested !== null) {
          pitRequestedOverrides.push({ racerId, requested: buf.pendingPitRequested });
          buf.pendingPitRequested = null;
        }
        if (buf.pendingNextCompound) {
          nextCompounds.push({ racerId, compound: buf.pendingNextCompound });
          buf.pendingNextCompound = null;
        }
        if (buf.pendingReset) {
          resets.push(racerId);
          buf.pendingReset = false;
        }
        if (buf.pendingQualiLaunch) {
          qualiLaunches.push(racerId);
          buf.pendingQualiLaunch = false;
        }
        if (buf.pendingQualiTireSetId) {
          qualiTireSets.push({ racerId, setId: buf.pendingQualiTireSetId });
          buf.pendingQualiTireSetId = null;
        }
        if (buf.pendingQualiSkipVote) {
          qualiSkipVotes.push(racerId);
          buf.pendingQualiSkipVote = false;
        }
        buf.pendingShiftUp = false;
        buf.pendingShiftDown = false;
        buf.pendingQteDirection = null;
        buf.pendingQteAction = false;
      }
    }

    return {
      inputs,
      autoGearOverrides,
      drivingAssists,
      pitToggles,
      pitRequestedOverrides,
      nextCompounds,
      resets,
      qualiLaunches,
      qualiTireSets,
      qualiSkipVotes,
    };
  }

  /**
   * 방장 고정 틱 이후 호출되어 고정 불변 슬롯 순서(racersInFixedSlotOrder) 기준
   * 20Hz 포즈 스냅샷, 5~10Hz 레이스 메타, 개인/공용 이벤트를 브로드캐스트한다.
   */
  public broadcastSimulationTick(
    dt: number,
    snapshot: SessionSnapshot,
    racersInFixedSlotOrder: readonly RaceRacer[],
    sfxEvents: readonly RaceSfxEvent[],
    forceMeta = false,
    extras?: HostBroadcastExtras
  ): void {
    if (this.clientToRacerId.size === 0) return;

    this.poseAccumSec += dt;
    this.metaAccumSec += dt;

    // 1) 30Hz(33.3ms) 바이너리 차량 포즈 브로드캐스트 — 상대 시각(poseEpochMs) 전송으로 Float32 정밀도 유지
    const POSE_INTERVAL_SEC = 1 / 30;
    if (this.poseAccumSec >= POSE_INTERVAL_SEC) {
      this.poseAccumSec = Math.min(POSE_INTERVAL_SEC, this.poseAccumSec - POSE_INTERVAL_SEC);
      this.poseSeq++;
      const cars: DecodedCarPose[] = racersInFixedSlotOrder.map((r) => {
        const st = r.physics.state;
        return {
          x: st.x,
          y: st.y,
          z: st.z,
          yaw: st.yaw,
          pitch: st.pitch,
          roll: st.roll,
          bounceY: st.bounceY,
          steerAngle: st.steerAngle,
          wheelSpinAngle: st.wheelSpinAngle,
          speedMps: st.speedMps,
          rpm: st.rpm,
          trackProgressT: st.trackProgressT,
          gear: st.gear,
          drsActive: st.drsActive,
          retired: st.retired,
          finished: st.finished,
          throttle: st.throttle,
          brake: st.brake,
          frontWingDamage: st.frontWingDamage,
          tireCompound: st.tireCompound,
        };
      });
      this.client.sendPoseSnapshot(this.poseSeq, performance.now() - this.poseEpochMs, cars);
    }

    // 2) 경량 메타 브로드캐스트 (항상 16KB WebRTC 인라인 단일 프레임 이내로 유지)
    const restartVote = this.getRestartVoteSnapshot();
    const anyRemoteQteActive = snapshot.racers.some(
      (r) => (r.isRemotePlayer || (!r.isPlayer && !r.id.startsWith('ai_'))) && r.pit.qte.active
    );
    const metaInterval = anyRemoteQteActive
      ? 0.1
      : snapshot.phase === 'GRID_LIGHTS' || snapshot.phase === 'QUALI_RESULTS' || restartVote !== null
        ? 0.15
        : 0.25;
    if (forceMeta || this.metaAccumSec >= metaInterval) {
      this.metaAccumSec = 0;
      this.metaSeq++;
      const r2 = (n: number): number => Math.round(n * 100) / 100;
      const r3 = (n: number): number => Math.round(n * 1000) / 1000;
      const inQuali = snapshot.phase === 'QUALIFYING';
      const racersMeta: NetRacerMeta[] = snapshot.racers.map((r) => {
        const st = r.physics.state;
        const rq = extras?.remoteQualiStates.get(r.id);
        const js = extras?.remoteJumpStarts.get(r.id);
        const isRemoteHuman = r.isRemotePlayer || (!r.isPlayer && !r.id.startsWith('ai_'));
        const entry: NetRacerMeta = {
          id: r.id,
          position: r.position,
          lap: st.lap,
          tireLife: r3(st.tireLife),
          tireCompound: st.tireCompound,
        };
        if (r.gapToLeaderSec > 0) entry.gapToLeaderSec = r3(r.gapToLeaderSec);
        if (r.intervalSec > 0) entry.intervalSec = r3(r.intervalSec);
        if (st.penaltySeconds > 0) entry.penaltySeconds = r2(st.penaltySeconds);
        if (st.retired) entry.retired = true;
        if (st.finished) entry.finished = true;
        if (r.pit.stage !== 'NONE') entry.pitStage = r.pit.stage;
        if (r.pit.pitStopsCompleted > 0) entry.pitStopsCompleted = r.pit.pitStopsCompleted;
        if (r.qualiTimeSec !== null) entry.qualiTimeSec = r3(r.qualiTimeSec);
        if (r.qualiEliminatedRound > 0) entry.qualiEliminatedRound = r.qualiEliminatedRound;
        if (r.gridPosition !== r.position) entry.gridPosition = r.gridPosition;
        if (st.bestLapTime !== null) entry.bestLapTime = r3(st.bestLapTime);
        if (st.frontWingDamage > 0.005) entry.frontWingDamage = r3(st.frontWingDamage);
        if (st.chassisDamage > 0.005) entry.chassisDamage = r3(st.chassisDamage);

        if (isRemoteHuman || r.pit.stage !== 'NONE' || r.pit.requested) {
          if (r.pit.requested) entry.pitRequested = true;
          entry.nextCompound = r.pit.nextCompound;
          if (r.pit.stage !== 'NONE') {
            if (r.pit.jackLiftM > 0.001) entry.jackLiftM = r3(r.pit.jackLiftM);
            if (r.pit.wheelDetachM > 0.001) entry.wheelDetachM = r3(r.pit.wheelDetachM);
            entry.serviceTimer = r2(r.pit.serviceTimer);
            entry.serviceDuration = r2(r.pit.serviceDuration);
            if (r.pit.preWorkDuration > 0) entry.preWorkDuration = r2(r.pit.preWorkDuration);
            if (r.pit.unscheduled) entry.unscheduled = true;
            if (r.pit.servedPenaltySec > 0) entry.servedPenaltySec = r2(r.pit.servedPenaltySec);
          }
        }
        if (inQuali) {
          const onTrk = rq?.qualiOnTrack ?? Boolean(r.qualiOnTrack);
          const inExit = rq?.qualiInPitExit ?? Boolean(r.qualiInPitExit);
          const rStage = rq?.runStage ?? r.qualiRunStage ?? 'FLYING_LAP';
          if (onTrk) entry.qualiOnTrack = true;
          if (inExit) entry.qualiInPitExit = true;
          if (rStage !== 'GARAGE') entry.qualiRunStage = rStage;
        }
        if (isRemoteHuman) {
          entry.mandatoryPitLap = r.pit.mandatoryPitLap;
          entry.aquaplaning = r3(st.aquaplaning);
          entry.tireDirt = r3(st.tireDirt);
          entry.dirtyAir = r3(st.dirtyAir);
          entry.qualiSubPhase = rq?.subPhase ?? 'GARAGE';
          entry.garageExitProgress = r3(rq?.garageExitProgress ?? 0);
          entry.garageReturnProgress = r3(rq?.garageReturnProgress ?? 0);
          entry.fittedTireSetId = rq?.fittedTireSetId ?? null;
          entry.currentLapTime = r3(st.currentLapTime);
          entry.lastLapTime = st.lastLapTime !== null ? r3(st.lastLapTime) : null;
          entry.sectorTimes = st.sectorTimes.map((v) => (v !== null ? r3(v) : null)) as [
            number | null,
            number | null,
            number | null,
          ];
          entry.lastCompletedSectors = st.lastCompletedSectors.map((v) =>
            v !== null ? r3(v) : null
          ) as [number | null, number | null, number | null];
          entry.trackLimitWarnings = st.trackLimitWarnings;
          entry.currentLapInvalid = st.currentLapInvalid;
          entry.surface = st.surface;
          entry.slipRatio = r3(st.slipRatio);
          entry.kerbIntensity = r3(st.kerbIntensity);
          entry.blueFlag = extras?.remoteBlueFlags.get(r.id) ?? false;
          entry.jumpStartTriggered = js?.triggered ?? false;
          entry.jumpStartPenaltySec = js?.penaltySec ?? 0;
          entry.slowdownRemainingSec = r2(extras?.remoteSlowdowns.get(r.id) ?? 0);
          if (r.pit.qte.active) {
            entry.qte = { ...r.pit.qte, sequence: [...r.pit.qte.sequence] };
          }
          const sets = extras?.remoteWeekendTires.get(r.id);
          if (sets) {
            const tireKey = sets
              .map((s) => `${s.id}:${s.fitted ? 1 : 0}:${s.used ? 1 : 0}:${Math.round(s.life * 100)}:${s.lapsRun}`)
              .join('|');
            if (forceMeta || this.lastSentWeekendTiresKey.get(r.id) !== tireKey) {
              this.lastSentWeekendTiresKey.set(r.id, tireKey);
              entry.weekendTires = sets;
            }
          }
        }
        return entry;
      });

      const hasPitCrew = snapshot.teamPitCrewStates.some(
        (c) => c.approach01 > 0.005 || c.greenLight || c.scrambling01 < 0.995
      );
      const skipVotes = extras?.qualiSkipVoteIds ?? [];
      const meta: RaceMetaSnapshot = {
        seq: this.metaSeq,
        phase: snapshot.phase,
        qualiRound: snapshot.qualiRound,
        qualiMode: snapshot.qualiState.mode,
        qualiTimeRemainingSec: r2(snapshot.qualiState.timeRemainingSec),
        qualiTotalDurationSec: Math.round(snapshot.qualiState.totalDurationSec),
        trackEvolution01: r3(snapshot.qualiState.trackEvolution01),
        carsOnTrackCount: snapshot.qualiState.carsOnTrackCount,
        qualiSkipRequired: extras?.qualiSkipRequired ?? 1,
        playerCanAdvanceQuali: snapshot.playerCanAdvanceQuali,
        lightsCount: snapshot.lightsCount,
        raceElapsedSec: r2(snapshot.raceElapsedSec),
        sectorYellowFlags: snapshot.sectorYellowFlags,
        weather: {
          ...snapshot.weather,
          rainIntensity: r3(snapshot.weather.rainIntensity),
          trackWetness: r3(snapshot.weather.trackWetness),
          cloudCover: r3(snapshot.weather.cloudCover),
          forecast: {
            ...snapshot.weather.forecast,
            etaSec:
              snapshot.weather.forecast.etaSec !== null
                ? r2(snapshot.weather.forecast.etaSec)
                : null,
          },
        },
        racers: racersMeta,
      };
      if (skipVotes.length > 0) meta.qualiSkipVoteIds = skipVotes;
      if (hasPitCrew) {
        meta.teamPitCrewStates = snapshot.teamPitCrewStates.map((c) => ({
          approach01: r2(c.approach01),
          greenLight: c.greenLight,
          scrambling01: r2(c.scrambling01),
        }));
      }
      if (snapshot.phase === 'PODIUM' || snapshot.phase === 'RACE_RESULTS') {
        meta.podiumEntries = snapshot.podiumEntries;
      }
      if (restartVote !== null) {
        meta.restartVote = {
          ...restartVote,
          remainingSec: r2(restartVote.remainingSec),
        };
      }
      this.client.sendRaceMeta(meta);
    }

    // 3) 스타트등 비프/포디움 팡파레 등 공용 이산 이벤트 즉시 전송
    for (const ev of sfxEvents) {
      if (ev.type === 'light_beep' || ev.type === 'podium_fanfare') {
        this.client.sendRaceEvent({ type: 'sfx', event: ev });
      }
    }

    // 4) 원격 게스트별 개인 알림·개인 SFX 타겟 전송
    if (extras?.remoteEvents && extras.remoteEvents.length > 0) {
      for (const item of extras.remoteEvents) {
        const targetPeerId = this.findPeerIdByRacerId(item.racerId);
        if (!targetPeerId) continue;
        if (item.alert) {
          this.client.sendRaceEvent({ type: 'alert', alert: item.alert }, targetPeerId);
        }
        if (item.sfx) {
          this.client.sendRaceEvent({ type: 'sfx', event: item.sfx }, targetPeerId);
        }
      }
    }
  }

  /** 레이스 종료 후 대기실 상태로 복귀한다. */
  public returnToRoomLobby(reason = '방장이 대기실로 돌아갔습니다.'): void {
    this.lobbyState.status = 'LOBBY';
    this.clientToRacerId.clear();
    this.guestInputs.clear();
    this.disconnectedSinceMs.clear();
    this.convertedToAiClients.clear();
    this.activeRestartVote = null;
    this.lastStartPacket = null;
    this.lastSentWeekendTiresKey.clear();
    for (const p of this.lobbyState.participants) {
      p.racerId = null;
    }
    this.client.sendRaceEvent({ type: 'return_to_lobby', reason });
    this.broadcastLobbyState();
  }

  /** 방장이 방을 닫을 때 모든 게스트에게 알리고 타이머를 정리한다. */
  public dispose(notifyGuests = true): void {
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (notifyGuests) {
      this.client.sendRaceEvent({
        type: 'host_closing',
        reason: '방장이 멀티플레이 방을 종료했습니다.',
      });
    }
  }

  private findPeerIdByRacerId(racerId: string): string | null {
    const found = this.lobbyState.participants.find((p) => p.racerId === racerId && !p.isHost);
    return found?.peerId ?? null;
  }

  private broadcastLobbyState(): void {
    this.client.sendLobbyState(this.lobbyState);
    this.onLobbyChanged(this.lobbyState);
  }

  private resolveAvailableSlot(
    preferredTeamId: string,
    preferredDriverIndex: 0 | 1,
    selfClientId: string
  ): { teamId: string; driverIndex: 0 | 1 } {
    const used = new Set<string>();
    for (const p of this.lobbyState.participants) {
      if (p.clientId === selfClientId) continue;
      used.add(`${p.teamId}_${p.driverIndex}`);
    }
    const validTeam = this.teams.some((t) => t.id === preferredTeamId)
      ? preferredTeamId
      : (this.teams[0]?.id ?? 'papaya');
    if (!used.has(`${validTeam}_${preferredDriverIndex}`)) {
      return { teamId: validTeam, driverIndex: preferredDriverIndex };
    }
    const altDriver: 0 | 1 = preferredDriverIndex === 0 ? 1 : 0;
    if (!used.has(`${validTeam}_${altDriver}`)) {
      return { teamId: validTeam, driverIndex: altDriver };
    }
    return this.findFirstUnusedSlot(used);
  }

  private findFirstUnusedSlot(used: Set<string>): { teamId: string; driverIndex: 0 | 1 } {
    for (const team of this.teams) {
      for (const dIdx of [0, 1] as const) {
        if (!used.has(`${team.id}_${dIdx}`)) {
          return { teamId: team.id, driverIndex: dIdx };
        }
      }
    }
    return { teamId: this.teams[0]?.id ?? 'papaya', driverIndex: 0 };
  }

  private async refreshPings(): Promise<void> {
    if (this.lobbyState.status !== 'LOBBY') return;
    let changed = false;
    for (const p of this.lobbyState.participants) {
      if (p.isHost) continue;
      const ms = await this.client.measurePing(p.peerId);
      if (ms !== p.pingMs) {
        p.pingMs = ms;
        changed = true;
      }
    }
    if (changed) {
      this.broadcastLobbyState();
    }
  }
}
