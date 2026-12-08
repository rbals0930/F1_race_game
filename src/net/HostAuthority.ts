import type { ControlInput } from '../input/InputManager';
import type { TireCompound } from '../physics/CarPhysics';
import type { RaceSfxEvent, SessionSnapshot } from '../race/RaceSessionManager';
import type { TeamDef } from '../track/types';
import {
  MAX_ROOM_PLAYERS,
  sanitizeFullName,
  sanitizeShortCode,
  type DecodedCarPose,
  type GuestHelloPacket,
  type GuestInputPacket,
  type MultiplayerRacerAssignment,
  type NetRacerMeta,
  type PlayerProfile,
  type RaceMetaSnapshot,
  type RaceStartPacket,
  type RoomLobbyState,
  type RoomParticipant,
  type RoomRaceSettings,
} from './Protocol';
import type { RoomClient } from './RoomClient';

interface BufferedGuestInput {
  seq: number;
  steer: number;
  throttle: number;
  brake: number;
  autoGear: boolean;
  /** 원샷 버튼은 방장 시뮬레이션 틱이 소비할 때까지 래치한다. */
  pendingShiftUp: boolean;
  pendingShiftDown: boolean;
  pendingPitToggle: boolean;
  pendingNextCompound: TireCompound | null;
  pendingReset: boolean;
  lastReceivedMs: number;
}

export interface ConsumedRemoteCommands {
  inputs: Map<string, ControlInput>;
  autoGearOverrides: Map<string, boolean>;
  pitToggles: string[];
  nextCompounds: Array<{ racerId: string; compound: TireCompound }>;
  resets: string[];
}

/**
 * 방장(Host) 전용 권위 컨트롤러.
 * - 대기실 참가자 목록 및 팀/드라이버 중복 배정 관리
 * - 게스트 입력 패킷 수신·래치 및 방장 시뮬레이션 주입용 변환
 * - 20Hz 바이너리 포즈 스냅샷 + 5Hz 레이스 메타 + 즉시 이벤트 브로드캐스트
 */
export class HostAuthority {
  private readonly client: RoomClient;
  private readonly teams: readonly TeamDef[];
  private lobbyState: RoomLobbyState;
  private readonly guestInputs = new Map<string, BufferedGuestInput>();
  private readonly peerToRacerId = new Map<string, string>();

  private poseSeq = 0;
  private metaSeq = 0;
  private poseAccumSec = 0;
  private metaAccumSec = 0;
  private pingTimer: number | null = null;
  private onLobbyChanged: (state: RoomLobbyState) => void;
  private onGuestDisconnectedInRace: (peerId: string, racerId: string | null) => void;

  constructor(
    client: RoomClient,
    hostPeerId: string,
    teams: readonly TeamDef[],
    hostProfile: PlayerProfile,
    initialSettings: RoomRaceSettings,
    onLobbyChanged: (state: RoomLobbyState) => void,
    onGuestDisconnectedInRace: (peerId: string, racerId: string | null) => void
  ) {
    this.client = client;
    this.teams = teams;
    this.onLobbyChanged = onLobbyChanged;
    this.onGuestDisconnectedInRace = onGuestDisconnectedInRace;

    const hostEntry: RoomParticipant = {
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

  /** 방장 본인 프로필(닉네임, 3자리 코드, 팀/드라이버, 타이어) 갱신 */
  public updateHostProfile(profile: PlayerProfile): void {
    const host = this.lobbyState.participants.find((p) => p.isHost);
    if (!host) return;
    host.fullName = sanitizeFullName(profile.fullName, 'Host');
    host.shortCode = sanitizeShortCode(profile.shortCode, 'HST');
    const resolved = this.resolveAvailableSlot(profile.teamId, profile.driverIndex, host.peerId);
    host.teamId = resolved.teamId;
    host.driverIndex = resolved.driverIndex;
    host.startCompound = profile.startCompound;
    this.broadcastLobbyState();
  }

  /** 방장 레이스 설정(트랙, 랩 수, 난이도, 날씨, 고스트 모드) 갱신 */
  public updateSettings(patch: Partial<RoomRaceSettings>): void {
    this.lobbyState.settings = { ...this.lobbyState.settings, ...patch };
    this.broadcastLobbyState();
  }

  /** 새 피어가 접속했을 때 현재 로비 상태를 전송한다. */
  public handlePeerJoin(peerId: string): void {
    this.client.sendLobbyState(this.lobbyState, peerId);
  }

  /** 게스트로부터 로비 참가/프로필 업데이트 패킷을 수신한다. */
  public handleGuestHello(peerId: string, packet: GuestHelloPacket): void {
    if (this.lobbyState.status === 'RACING') {
      // 이미 레이스 진행 중이면 관전/중도 입장 미지원 안내
      this.client.sendLobbyState(this.lobbyState, peerId);
      return;
    }

    const existing = this.lobbyState.participants.find((p) => p.peerId === peerId);
    const resolved = this.resolveAvailableSlot(packet.teamId, packet.driverIndex, peerId);
    if (existing) {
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

  /** 피어 연결 해제 시 대기실 제거 또는 레이스 중 AI 인계를 처리한다. */
  public handlePeerLeave(peerId: string): void {
    this.guestInputs.delete(peerId);
    const racerId = this.peerToRacerId.get(peerId) ?? null;
    this.peerToRacerId.delete(peerId);

    const beforeLen = this.lobbyState.participants.length;
    this.lobbyState.participants = this.lobbyState.participants.filter((p) => p.peerId !== peerId);
    if (this.lobbyState.status === 'RACING') {
      this.onGuestDisconnectedInRace(peerId, racerId);
    }
    if (this.lobbyState.participants.length !== beforeLen) {
      this.broadcastLobbyState();
    }
  }

  /** 게스트로부터 주행 입력 패킷을 수신해 버퍼에 저장한다. */
  public handleGuestInput(peerId: string, packet: GuestInputPacket): void {
    const prev = this.guestInputs.get(peerId);
    if (prev && packet.seq < prev.seq) {
      // 오래된 패킷은 무시하되 원샷 버튼만 보존
      return;
    }
    this.guestInputs.set(peerId, {
      seq: packet.seq,
      steer: Math.max(-1, Math.min(1, packet.steer)),
      throttle: Math.max(0, Math.min(1, packet.throttle)),
      brake: Math.max(0, Math.min(1, packet.brake)),
      autoGear: packet.autoGear,
      pendingShiftUp: (prev?.pendingShiftUp ?? false) || packet.shiftUp,
      pendingShiftDown: (prev?.pendingShiftDown ?? false) || packet.shiftDown,
      pendingPitToggle: (prev?.pendingPitToggle ?? false) || packet.pitToggle,
      pendingNextCompound: packet.nextCompound ?? prev?.pendingNextCompound ?? null,
      pendingReset: (prev?.pendingReset ?? false) || packet.resetPressed,
      lastReceivedMs: performance.now(),
    });
  }

  /**
   * 현재 대기실 참가자들과 나머지 AI 슬롯을 합쳐 총 22대 레이스 시작 패킷을 생성·전송한다.
   */
  public buildAndBroadcastRaceStart(): RaceStartPacket {
    this.lobbyState.status = 'RACING';
    this.peerToRacerId.clear();
    this.guestInputs.clear();
    this.poseSeq = 0;
    this.metaSeq = 0;
    this.poseAccumSec = 0;
    this.metaAccumSec = 0;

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

      const racerId = p.isHost ? 'player' : `remote_${p.peerId}`;
      p.teamId = teamId;
      p.driverIndex = driverIndex;
      p.racerId = racerId;
      if (!p.isHost) {
        this.peerToRacerId.set(p.peerId, racerId);
      }

      assignments.push({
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
    //    (참가자들은 그리드 앞쪽~중상위권에 무작위 배치해 시작부터 박진감 있는 배틀 유도)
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

    // Fisher-Yates 셔플로 참가자 그리드 순서 무작위화
    for (let i = humanIds.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = humanIds[i];
      humanIds[i] = humanIds[j];
      humanIds[j] = tmp;
    }

    // AI들도 셔플 후 참가자 뒤쪽부터 22대까지 배치
    for (let i = aiIds.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = aiIds[i];
      aiIds[i] = aiIds[j];
      aiIds[j] = tmp;
    }

    const gridOrder = [...humanIds, ...aiIds];
    const startPacket: RaceStartPacket = {
      settings: { ...this.lobbyState.settings },
      assignments,
      gridOrder,
    };

    this.client.sendRaceStart(startPacket);
    this.broadcastLobbyState();
    return startPacket;
  }

  /** 방장 시뮬레이션 틱에서 소비할 원격 플레이어 입력 및 피트 명령을 반환한다. */
  public consumeRemoteCommands(): ConsumedRemoteCommands {
    const inputs = new Map<string, ControlInput>();
    const autoGearOverrides = new Map<string, boolean>();
    const pitToggles: string[] = [];
    const nextCompounds: Array<{ racerId: string; compound: TireCompound }> = [];
    const resets: string[] = [];
    const now = performance.now();

    for (const [peerId, racerId] of this.peerToRacerId.entries()) {
      const buf = this.guestInputs.get(peerId);
      // 1.5초 이상 입력이 끊기면 안전하게 중립(코스팅) 처리
      const stale = !buf || now - buf.lastReceivedMs > 1500;
      const steer = stale ? 0 : buf.steer;
      const throttle = stale ? 0 : buf.throttle;
      const brake = stale ? 0 : buf.brake;
      const shiftUp = !stale && buf.pendingShiftUp;
      const shiftDown = !stale && buf.pendingShiftDown;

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
        activeDevice: 'keyboard',
        anyInputTriggered: throttle > 0.05 || brake > 0.05 || Math.abs(steer) > 0.05,
      });

      if (buf) {
        autoGearOverrides.set(racerId, buf.autoGear);
        if (buf.pendingPitToggle) {
          pitToggles.push(racerId);
          buf.pendingPitToggle = false;
        }
        if (buf.pendingNextCompound) {
          nextCompounds.push({ racerId, compound: buf.pendingNextCompound });
          buf.pendingNextCompound = null;
        }
        if (buf.pendingReset) {
          resets.push(racerId);
          buf.pendingReset = false;
        }
        buf.pendingShiftUp = false;
        buf.pendingShiftDown = false;
      }
    }

    return { inputs, autoGearOverrides, pitToggles, nextCompounds, resets };
  }

  /**
   * 방장 고정 틱 이후 호출되어 20Hz 포즈 스냅샷, 5Hz 레이스 메타, 즉시 SFX 이벤트를 브로드캐스트한다.
   */
  public broadcastSimulationTick(
    dt: number,
    snapshot: SessionSnapshot,
    sfxEvents: readonly RaceSfxEvent[],
    forceMeta = false
  ): void {
    if (this.peerToRacerId.size === 0) return;

    this.poseAccumSec += dt;
    this.metaAccumSec += dt;

    // 1) 20Hz(50ms) 바이너리 차량 포즈 브로드캐스트
    if (this.poseAccumSec >= 0.05) {
      this.poseAccumSec = 0;
      this.poseSeq++;
      const cars: DecodedCarPose[] = snapshot.racers.map((r) => {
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
          gear: st.gear,
          drsActive: st.drsActive,
          retired: st.retired,
          finished: st.finished,
          brake: st.brake,
          frontWingDamage: st.frontWingDamage,
          tireCompound: st.tireCompound,
        };
      });
      this.client.sendPoseSnapshot(this.poseSeq, performance.now(), cars);
    }

    // 2) 5Hz(200ms) 또는 상태 변경 시 레이스 메타 브로드캐스트
    if (forceMeta || this.metaAccumSec >= 0.2) {
      this.metaAccumSec = 0;
      this.metaSeq++;
      const racersMeta: NetRacerMeta[] = snapshot.racers.map((r) => ({
        id: r.id,
        position: r.position,
        lap: r.physics.state.lap,
        gapToLeaderSec: r.gapToLeaderSec,
        intervalSec: r.intervalSec,
        tireLife: r.physics.state.tireLife,
        tireCompound: r.physics.state.tireCompound,
        frontWingDamage: r.physics.state.frontWingDamage,
        chassisDamage: r.physics.state.chassisDamage,
        penaltySeconds: r.physics.state.penaltySeconds,
        retired: r.physics.state.retired,
        finished: r.physics.state.finished,
        pitStage: r.pit.stage,
        pitRequested: r.pit.requested,
        nextCompound: r.pit.nextCompound,
        jackLiftM: r.pit.jackLiftM,
        wheelDetachM: r.pit.wheelDetachM,
      }));
      const meta: RaceMetaSnapshot = {
        seq: this.metaSeq,
        phase: snapshot.phase,
        lightsCount: snapshot.lightsCount,
        raceElapsedSec: snapshot.raceElapsedSec,
        sectorYellowFlags: snapshot.sectorYellowFlags,
        weather: snapshot.weather,
        racers: racersMeta,
        teamPitCrewStates: snapshot.teamPitCrewStates,
        podiumEntries: snapshot.phase === 'PODIUM' || snapshot.phase === 'RACE_RESULTS'
          ? snapshot.podiumEntries
          : [],
      };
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
    this.peerToRacerId.clear();
    this.guestInputs.clear();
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

  private broadcastLobbyState(): void {
    this.client.sendLobbyState(this.lobbyState);
    this.onLobbyChanged(this.lobbyState);
  }

  private resolveAvailableSlot(
    preferredTeamId: string,
    preferredDriverIndex: 0 | 1,
    selfPeerId: string
  ): { teamId: string; driverIndex: 0 | 1 } {
    const used = new Set<string>();
    for (const p of this.lobbyState.participants) {
      if (p.peerId === selfPeerId) continue;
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
