import { joinRoom, type JsonValue, type Room } from 'trystero';
import {
  decodePoseSnapshot,
  encodePoseSnapshot,
  normalizeRoomCode,
  type DecodedCarPose,
  type DecodedPoseSnapshot,
  type GuestHelloPacket,
  type GuestStatePacket,
  type NetRaceEvent,
  type RaceMetaSnapshot,
  type RaceStartPacket,
  type RoomLobbyState,
} from './Protocol';

const APP_ID = 'apex-gp-f1-simcade-v1';

export interface RoomClientHandlers {
  onPeerJoin?: (peerId: string) => void;
  onPeerLeave?: (peerId: string) => void;
  onLobbyState?: (state: RoomLobbyState, fromPeerId: string) => void;
  onGuestHello?: (packet: GuestHelloPacket, fromPeerId: string) => void;
  onRaceStart?: (packet: RaceStartPacket, fromPeerId: string) => void;
  onGuestState?: (packet: GuestStatePacket, fromPeerId: string) => void;
  onPoseSnapshot?: (snapshot: DecodedPoseSnapshot, fromPeerId: string) => void;
  onRaceMeta?: (meta: RaceMetaSnapshot, fromPeerId: string) => void;
  onRaceEvent?: (event: NetRaceEvent, fromPeerId: string) => void;
  onError?: (message: string) => void;
}

/**
 * Trystero(WebRTC P2P) 기반 방 코드 멀티플레이 통신 래퍼.
 * 별도 백엔드 서버 없이 방 코드만으로 피어 연결 및 바이너리/JSON 채널을 관리한다.
 */
export class RoomClient {
  public readonly roomCode: string;
  private room: Room | null = null;
  private selfPeerId = '';
  private closed = false;
  private unsubscribers: Array<() => void> = [];

  private sendLobbyFn: ((data: JsonValue, target?: string) => Promise<void>) | null = null;
  private sendHelloFn: ((data: JsonValue, target?: string) => Promise<void>) | null = null;
  private sendStartFn: ((data: JsonValue, target?: string) => Promise<void>) | null = null;
  private sendGuestStateFn: ((data: JsonValue, target?: string) => Promise<void>) | null = null;
  private sendPoseFn: ((data: Uint8Array, target?: string) => Promise<void>) | null = null;
  private sendMetaFn: ((data: JsonValue, target?: string) => Promise<void>) | null = null;
  private sendEventFn: ((data: JsonValue, target?: string) => Promise<void>) | null = null;
  /** 혼잡 시 오래된 포즈/상태를 버리고 최신 1프레임만 대기시키기 위한 백프레셔 상태 */
  private poseSendInFlight = false;
  private poseSendInFlightSinceMs = 0;
  private pendingPoseFrame: { bytes: Uint8Array; target?: string } | null = null;
  private stateSendInFlight = false;
  private stateSendInFlightSinceMs = 0;
  private pendingGuestState: { packet: GuestStatePacket; target?: string } | null = null;

  constructor(roomCode: string, handlers: RoomClientHandlers) {
    this.roomCode = normalizeRoomCode(roomCode);
    const room = joinRoom(
      {
        appId: APP_ID,
        rtcConfig: {
          iceServers: [
            { urls: 'stun:stun.l.google.com:19302' },
            { urls: 'stun:stun1.l.google.com:19302' },
            { urls: 'stun:stun2.l.google.com:19302' },
          ],
        },
      },
      this.roomCode
    );
    this.room = room;

    // 7개 전용 액션 채널 등록
    const lobbyAct = room.makeAction<JsonValue>('lobby');
    const helloAct = room.makeAction<JsonValue>('hello');
    const startAct = room.makeAction<JsonValue>('start');
    const guestStateAct = room.makeAction<JsonValue>('gstate');
    const poseAct = room.makeAction<Uint8Array>('pose');
    const metaAct = room.makeAction<JsonValue>('meta');
    const eventAct = room.makeAction<JsonValue>('event');

    this.sendLobbyFn = (data, target) => lobbyAct.send(data, target ? { target } : undefined);
    this.sendHelloFn = (data, target) => helloAct.send(data, target ? { target } : undefined);
    this.sendStartFn = (data, target) => startAct.send(data, target ? { target } : undefined);
    this.sendGuestStateFn = (data, target) =>
      guestStateAct.send(data, target ? { target } : undefined);
    this.sendPoseFn = (data, target) => poseAct.send(data, target ? { target } : undefined);
    this.sendMetaFn = (data, target) => metaAct.send(data, target ? { target } : undefined);
    this.sendEventFn = (data, target) => eventAct.send(data, target ? { target } : undefined);

    this.unsubscribers.push(
      room.onPeerJoin(({ peerId }) => {
        if (!this.closed) handlers.onPeerJoin?.(peerId);
      }),
      room.onPeerLeave(({ peerId }) => {
        if (!this.closed) handlers.onPeerLeave?.(peerId);
      }),
      room.onError((err) => {
        if (!this.closed) {
          handlers.onError?.(err.message || `네트워크 오류 (${err.code})`);
        }
      }),
      lobbyAct.onMessage((data, ctx) => {
        if (!this.closed && data && typeof data === 'object') {
          handlers.onLobbyState?.(data as unknown as RoomLobbyState, ctx.peerId);
        }
      }),
      helloAct.onMessage((data, ctx) => {
        if (!this.closed && data && typeof data === 'object') {
          handlers.onGuestHello?.(data as unknown as GuestHelloPacket, ctx.peerId);
        }
      }),
      startAct.onMessage((data, ctx) => {
        if (!this.closed && data && typeof data === 'object') {
          handlers.onRaceStart?.(data as unknown as RaceStartPacket, ctx.peerId);
        }
      }),
      guestStateAct.onMessage((data, ctx) => {
        if (!this.closed && data && typeof data === 'object') {
          handlers.onGuestState?.(data as unknown as GuestStatePacket, ctx.peerId);
        }
      }),
      poseAct.onMessage((data, ctx) => {
        if (this.closed) return;
        const decoded = decodePoseSnapshot(data);
        if (decoded) {
          handlers.onPoseSnapshot?.(decoded, ctx.peerId);
        }
      }),
      metaAct.onMessage((data, ctx) => {
        if (!this.closed && data && typeof data === 'object') {
          handlers.onRaceMeta?.(data as unknown as RaceMetaSnapshot, ctx.peerId);
        }
      }),
      eventAct.onMessage((data, ctx) => {
        if (!this.closed && data && typeof data === 'object') {
          handlers.onRaceEvent?.(data as unknown as NetRaceEvent, ctx.peerId);
        }
      })
    );
  }

  /** 방 초기화 완료를 대기하고 본인 Peer ID를 확보한다. */
  public async waitReady(): Promise<string> {
    if (!this.room || this.closed) return this.selfPeerId;
    await this.room.ready;
    const self = await this.room.getSelf();
    this.selfPeerId = self.peerId;
    return this.selfPeerId;
  }

  public getSelfPeerId(): string {
    return this.selfPeerId;
  }

  public getConnectedPeerIds(): string[] {
    if (!this.room || this.closed) return [];
    return Object.keys(this.room.getPeers());
  }

  public async measurePing(peerId: string): Promise<number> {
    if (!this.room || this.closed) return 0;
    try {
      const ms = await this.room.ping(peerId);
      return Number.isFinite(ms) ? Math.max(0, Math.round(ms)) : 0;
    } catch {
      return 0;
    }
  }

  public sendLobbyState(state: RoomLobbyState, targetPeerId?: string): void {
    if (this.closed || !this.sendLobbyFn) return;
    void this.sendLobbyFn(state as unknown as JsonValue, targetPeerId).catch(() => {});
  }

  public sendGuestHello(packet: GuestHelloPacket, targetPeerId?: string): void {
    if (this.closed || !this.sendHelloFn) return;
    void this.sendHelloFn(packet as unknown as JsonValue, targetPeerId).catch(() => {});
  }

  public sendRaceStart(packet: RaceStartPacket, targetPeerId?: string): void {
    if (this.closed || !this.sendStartFn) return;
    void this.sendStartFn(packet as unknown as JsonValue, targetPeerId).catch(() => {});
  }

  /** 새 세션 진입 시 이전 세션의 전송 백프레셔 잠금을 초기화한다. */
  public resetBackpressure(): void {
    this.poseSendInFlight = false;
    this.poseSendInFlightSinceMs = 0;
    this.pendingPoseFrame = null;
    this.stateSendInFlight = false;
    this.stateSendInFlightSinceMs = 0;
    this.pendingGuestState = null;
  }

  public sendGuestState(packet: GuestStatePacket, targetPeerId?: string): void {
    if (this.closed || !this.sendGuestStateFn) return;
    if (this.stateSendInFlight) {
      // 이전 Promise가 1.5초 이상 멈춰 있으면 강제 해제해 투표·상태 전송 막힘 방지
      if (performance.now() - this.stateSendInFlightSinceMs < 1500) {
        // 대기 중인 덮어쓰기 시 단발성 투표 명령은 유실되지 않도록 병합 보존
        const prev = this.pendingGuestState?.packet;
        const merged: GuestStatePacket = {
          ...packet,
          qualiSkipVoteToggle: Boolean(packet.qualiSkipVoteToggle || prev?.qualiSkipVoteToggle),
          restartVote: packet.restartVote ?? prev?.restartVote ?? null,
        };
        this.pendingGuestState = { packet: merged, target: targetPeerId };
        return;
      }
      this.stateSendInFlight = false;
    }
    this.dispatchGuestState(packet, targetPeerId);
  }

  private dispatchGuestState(packet: GuestStatePacket, targetPeerId?: string): void {
    if (this.closed || !this.sendGuestStateFn) return;
    this.stateSendInFlight = true;
    this.stateSendInFlightSinceMs = performance.now();
    void this.sendGuestStateFn(packet as unknown as JsonValue, targetPeerId)
      .catch(() => {})
      .finally(() => {
        this.stateSendInFlight = false;
        this.stateSendInFlightSinceMs = 0;
        const queued = this.pendingGuestState;
        this.pendingGuestState = null;
        if (queued && !this.closed) {
          this.dispatchGuestState(queued.packet, queued.target);
        }
      });
  }

  public sendPoseSnapshot(
    seq: number,
    serverTimeMs: number,
    cars: readonly DecodedCarPose[],
    targetPeerId?: string
  ): void {
    if (this.closed || !this.sendPoseFn) return;
    const f32 = encodePoseSnapshot(seq, serverTimeMs, cars);
    const bytes = new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength);
    if (this.poseSendInFlight) {
      if (performance.now() - this.poseSendInFlightSinceMs < 1500) {
        // 이전 포즈 전송이 아직 진행 중이면 오래된 중간 포즈는 덮어써 큐 누적을 방지
        this.pendingPoseFrame = { bytes, target: targetPeerId };
        return;
      }
      this.poseSendInFlight = false;
    }
    this.dispatchPoseFrame(bytes, targetPeerId);
  }

  private dispatchPoseFrame(bytes: Uint8Array, targetPeerId?: string): void {
    if (this.closed || !this.sendPoseFn) return;
    this.poseSendInFlight = true;
    this.poseSendInFlightSinceMs = performance.now();
    void this.sendPoseFn(bytes, targetPeerId)
      .catch(() => {})
      .finally(() => {
        this.poseSendInFlight = false;
        this.poseSendInFlightSinceMs = 0;
        const queued = this.pendingPoseFrame;
        this.pendingPoseFrame = null;
        if (queued && !this.closed) {
          this.dispatchPoseFrame(queued.bytes, queued.target);
        }
      });
  }

  public sendRaceMeta(meta: RaceMetaSnapshot, targetPeerId?: string): void {
    if (this.closed || !this.sendMetaFn) return;
    void this.sendMetaFn(meta as unknown as JsonValue, targetPeerId).catch(() => {});
  }

  public sendRaceEvent(event: NetRaceEvent, targetPeerId?: string): void {
    if (this.closed || !this.sendEventFn) return;
    void this.sendEventFn(event as unknown as JsonValue, targetPeerId).catch(() => {});
  }

  public async leave(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.poseSendInFlight = false;
    this.pendingPoseFrame = null;
    this.stateSendInFlight = false;
    this.pendingGuestState = null;
    for (const unsub of this.unsubscribers) {
      try {
        unsub();
      } catch {
        // 무시
      }
    }
    this.unsubscribers = [];
    const r = this.room;
    this.room = null;
    if (r) {
      try {
        await r.leave();
      } catch {
        // 무시
      }
    }
  }
}
