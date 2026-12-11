import type { RaceRacer, RaceSfxEvent, SessionSnapshot } from '../race/RaceSessionManager';
import type { TeamDef } from '../track/types';
import {
  MAX_ROOM_PLAYERS,
  sanitizeFullName,
  sanitizeShortCode,
  type DecodedCarPose,
  type GuestHelloPacket,
  type GuestStatePacket,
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

interface BufferedGuestState {
  packet: GuestStatePacket;
  pendingQualiSkipVote: boolean;
  lastReceivedMs: number;
}

export interface RemoteGuestStateEntry {
  packet: GuestStatePacket;
  ageSec: number;
}

export interface ConsumedRemoteStates {
  states: Map<string, RemoteGuestStateEntry>;
  qualiSkipVotes: string[];
}

/**
 * 방장(Host) 전용 권위 컨트롤러 (분산 소유권 하이브리드 구조).
 * - 대기실 참가자 목록 및 팀/드라이버 중복 배정 관리 (세션 고유 clientId 기반)
 * - 게스트 로컬 시뮬레이션 상태(GuestStatePacket)·스킵/재시작 투표 수신 및 sessionSeq 검증
 * - 일시 연결 끊김 유예(6초) 및 재연결 시 제어권 즉시 복구
 * - 고정 불변 슬롯 순서 30Hz 바이너리 포즈 스냅샷 + 초경량 레이스 메타 브로드캐스트
 */
export class HostAuthority {
  private readonly client: RoomClient;
  private readonly teams: readonly TeamDef[];
  private lobbyState: RoomLobbyState;

  private readonly peerToClientId = new Map<string, string>();
  private readonly clientToRacerId = new Map<string, string>();
  private readonly guestStates = new Map<string, BufferedGuestState>();
  private readonly disconnectedSinceMs = new Map<string, number>();
  private readonly convertedToAiClients = new Set<string>();
  private lastStartPacket: RaceStartPacket | null = null;

  private startIdSeq = 0;
  private poseSeq = 0;
  private metaSeq = 0;
  private poseAccumSec = 0;
  private metaAccumSec = 0;
  /** 고정 물리 틱 누적 시각(ms) — 렌더 프레임 지터와 무관한 등속 타임스탬프 */
  private simTimeMs = 0;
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
    this.pingTimer =
      typeof window !== 'undefined'
        ? window.setInterval(() => {
            void this.refreshPings();
          }, 3000)
        : null;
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
        // 재연결 시 게스트 로컬 시퀀스가 0부터 다시 시작하므로 이전 시퀀스 버퍼를 초기화한다.
        this.guestStates.delete(clientId);
        this.convertedToAiClients.delete(clientId);
        this.onGuestReconnectedInRace(clientId, existingRacerId);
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

    this.guestStates.delete(clientId);
    const beforeLen = this.lobbyState.participants.length;
    this.lobbyState.participants = this.lobbyState.participants.filter(
      (p) => p.clientId !== clientId && p.peerId !== peerId
    );
    if (this.lobbyState.participants.length !== beforeLen) {
      this.broadcastLobbyState();
    }
  }

  /** 게스트로부터 로컬 60fps 물리 계산 후 전송된 본인 차량 상태 및 투표 패킷을 수신한다. */
  public handleGuestState(peerId: string, packet: GuestStatePacket): void {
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
      this.metaAccumSec = 999;
    }

    if (packet.qualiSkipVoteToggle) {
      this.metaAccumSec = 999;
    }

    const prev = this.guestStates.get(clientId);
    if (prev && packet.seq < prev.packet.seq) {
      // UDP 상태 패킷이 먼저 도착해 신뢰 채널 퀄리 스킵 투표 패킷(이전 seq)이 늦게 온 경우 투표를 보존한다.
      if (packet.qualiSkipVoteToggle) {
        prev.pendingQualiSkipVote = true;
        this.metaAccumSec = 999;
      }
      return;
    }
    this.guestStates.set(clientId, {
      packet,
      pendingQualiSkipVote: (prev?.pendingQualiSkipVote ?? false) || Boolean(packet.qualiSkipVoteToggle),
      lastReceivedMs: performance.now(),
    });
  }

  /**
   * 현재 대기실 참가자들과 나머지 AI 슬롯을 합쳐 총 22대 레이스 시작 패킷을 생성·전송한다.
   */
  public buildAndBroadcastRaceStart(): RaceStartPacket {
    this.lobbyState.status = 'RACING';
    this.clientToRacerId.clear();
    this.guestStates.clear();
    this.disconnectedSinceMs.clear();
    this.convertedToAiClients.clear();
    this.activeRestartVote = null;
    this.poseSeq = 0;
    this.metaSeq = 0;
    this.poseAccumSec = 0;
    this.metaAccumSec = 0;
    this.simTimeMs = 0;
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

  /** 방장 시뮬레이션 틱에서 소비할 원격 게스트 최신 상태(sessionSeq 일치) 및 퀄리 스킵 투표를 반환한다. */
  public consumeRemoteStates(expectedSessionSeq: number): ConsumedRemoteStates {
    const states = new Map<string, RemoteGuestStateEntry>();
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

      const buf = this.guestStates.get(clientId);
      if (!buf) continue;

      if (buf.pendingQualiSkipVote) {
        qualiSkipVotes.push(racerId);
        buf.pendingQualiSkipVote = false;
      }

      if (buf.packet.sessionSeq === expectedSessionSeq) {
        states.set(racerId, {
          packet: buf.packet,
          ageSec: Math.max(0, (now - buf.lastReceivedMs) / 1000),
        });
      }
    }

    return { states, qualiSkipVotes };
  }

  /**
   * 방장 고정 틱 이후 호출되어 고정 불변 슬롯 순서 기준
   * 30Hz 바이너리 포즈 스냅샷과 초경량(~2KB) 레이스 메타 스냅샷을 브로드캐스트한다.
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
    this.simTimeMs += Math.max(0, dt) * 1000;

    // 1) 30Hz(33.3ms) 바이너리 차량 포즈 브로드캐스트 — 물리 누적 시각(simTimeMs) 전송으로 속도 출렁임 제거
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
      this.client.sendPoseSnapshot(this.poseSeq, this.simTimeMs, cars);
    }

    // 2) 초경량 메타 브로드캐스트 (게스트 본인 HUD/피트/퀄리는 로컬 계산이므로 ~2KB 수준 유지)
    const restartVote = this.getRestartVoteSnapshot();
    const metaInterval =
      snapshot.phase === 'GRID_LIGHTS' || snapshot.phase === 'QUALI_RESULTS' || restartVote !== null
        ? 0.12
        : 0.25;
    if (forceMeta || this.metaAccumSec >= metaInterval) {
      this.metaAccumSec = 0;
      this.metaSeq++;
      const r2 = (n: number): number => Math.round(n * 100) / 100;
      const r3 = (n: number): number => Math.round(n * 1000) / 1000;
      const inQuali = snapshot.phase === 'QUALIFYING';
      const racersMeta: NetRacerMeta[] = snapshot.racers.map((r) => {
        const st = r.physics.state;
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
        if (r.pit.stage !== 'NONE') {
          entry.pitStage = r.pit.stage;
          if (r.pit.jackLiftM > 0.001) entry.jackLiftM = r3(r.pit.jackLiftM);
          if (r.pit.wheelDetachM > 0.001) entry.wheelDetachM = r3(r.pit.wheelDetachM);
        }
        if (r.pit.pitStopsCompleted > 0) entry.pitStopsCompleted = r.pit.pitStopsCompleted;
        if (r.qualiTimeSec !== null) entry.qualiTimeSec = r3(r.qualiTimeSec);
        if (r.qualiEliminatedRound > 0) entry.qualiEliminatedRound = r.qualiEliminatedRound;
        if (r.gridPosition !== r.position) entry.gridPosition = r.gridPosition;
        if (st.bestLapTime !== null) entry.bestLapTime = r3(st.bestLapTime);
        if (st.frontWingDamage > 0.005) entry.frontWingDamage = r3(st.frontWingDamage);
        if (st.chassisDamage > 0.005) entry.chassisDamage = r3(st.chassisDamage);

        if (inQuali) {
          if (r.qualiOnTrack) entry.qualiOnTrack = true;
          if (r.qualiInPitExit) entry.qualiInPitExit = true;
          const rStage = r.qualiRunStage ?? 'FLYING_LAP';
          if (rStage !== 'GARAGE') entry.qualiRunStage = rStage;
        }
        return entry;
      });

      const hasPitCrew = snapshot.teamPitCrewStates.some(
        (c) => c.approach01 > 0.005 || c.greenLight || c.scrambling01 < 0.995
      );
      const skipVotes = extras?.qualiSkipVoteIds ?? [];
      const meta: RaceMetaSnapshot = {
        seq: this.metaSeq,
        startId: this.startIdSeq,
        sessionSeq: extras?.sessionSeq ?? 0,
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
          trackTempC: r2(snapshot.weather.trackTempC),
          ambientTempC: r2(snapshot.weather.ambientTempC),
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
  }

  /** 레이스 종료 후 대기실 상태로 복귀한다. */
  public returnToRoomLobby(reason = '방장이 대기실로 돌아갔습니다.'): void {
    this.lobbyState.status = 'LOBBY';
    this.clientToRacerId.clear();
    this.guestStates.clear();
    this.disconnectedSinceMs.clear();
    this.convertedToAiClients.clear();
    this.activeRestartVote = null;
    this.lastStartPacket = null;
    for (const p of this.lobbyState.participants) {
      p.racerId = null;
    }
    this.client.sendRaceEvent({ type: 'return_to_lobby', reason });
    this.broadcastLobbyState();
  }

  /** 방장이 방을 닫을 때 모든 게스트에게 알리고 타이머를 정리한다. */
  public dispose(notifyGuests = true): void {
    if (this.pingTimer !== null && typeof window !== 'undefined') {
      window.clearInterval(this.pingTimer);
    }
    this.pingTimer = null;
    if (notifyGuests) {
      this.client.sendRaceEvent({
        type: 'host_closing',
        reason: '방장이 멀티플레이 방을 종료했습니다.',
      });
    }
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
