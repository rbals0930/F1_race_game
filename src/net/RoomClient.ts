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
const UDP_TAG_POSE = 0x01;
const UDP_TAG_GUEST_STATE = 0x02;
const UDP_TAG_PING = 0x03;
const UDP_TAG_PONG = 0x04;
const UDP_PROTO_VERSION = 2;
const UDP_PROBE_INTERVAL_MS = 500;
const UDP_MAX_PROBE_ATTEMPTS = 10;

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
  private sendPoseFn: ((data: Uint8Array, target?: string | string[]) => Promise<void>) | null = null;
  private sendMetaFn: ((data: JsonValue, target?: string) => Promise<void>) | null = null;
  private sendEventFn: ((data: JsonValue, target?: string) => Promise<void>) | null = null;
  /** 피어별 비신뢰 UDP형 WebRTC DataChannel(ordered:false, maxRetransmits:0) 및 2-way 도달 검증 상태 */
  private readonly handlers: RoomClientHandlers;
  private readonly udpChannels = new Map<string, RTCDataChannel>();
  private readonly udpChannelPc = new WeakMap<RTCDataChannel, RTCPeerConnection>();
  private readonly udpVerifiedPeers = new Set<string>();
  private readonly udpProbeState = new Map<string, { attempts: number; lastSentMs: number }>();
  private readonly textEncoder = new TextEncoder();
  private readonly textDecoder = new TextDecoder();
  /** 혼잡 시 오래된 포즈/상태를 버리고 최신 1프레임만 대기시키기 위한 백프레셔 상태 */
  private poseSendInFlight = false;
  private poseSendInFlightSinceMs = 0;
  private pendingPoseFrame: { bytes: Uint8Array; target?: string | string[] } | null = null;
  private stateSendInFlight = false;
  private stateSendInFlightSinceMs = 0;
  private pendingGuestState: { packet: GuestStatePacket; target?: string } | null = null;

  constructor(roomCode: string, handlers: RoomClientHandlers) {
    this.handlers = handlers;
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
        if (!this.closed) {
          this.ensureUdpChannel(peerId);
          handlers.onPeerJoin?.(peerId);
        }
      }),
      room.onPeerLeave(({ peerId }) => {
        this.closeUdpChannel(peerId);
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

  /** UDP 채널로 2-way 도달 검증용 PING/PONG 프레임을 전송한다. */
  private sendUdpProbe(ch: RTCDataChannel, tag: typeof UDP_TAG_PING | typeof UDP_TAG_PONG): void {
    if (this.closed || ch.readyState !== 'open') return;
    try {
      ch.send(new Uint8Array([tag, 0, 0, UDP_PROTO_VERSION]));
    } catch {
      // 비신뢰 채널 미오픈/전송 실패 시 무시하고 신뢰 채널 폴백 유지
    }
  }

  /** 아직 양방향 도달이 검증되지 않은 피어에게 주기적으로 UDP PING 프로브를 보낸다. */
  private maybeProbeUdpPeer(peerId: string, ch: RTCDataChannel): void {
    if (this.closed || this.udpVerifiedPeers.has(peerId) || ch.readyState !== 'open') return;
    const now = performance.now();
    const state = this.udpProbeState.get(peerId) ?? { attempts: 0, lastSentMs: 0 };
    if (state.attempts >= UDP_MAX_PROBE_ATTEMPTS) return;
    if (state.attempts > 0 && now - state.lastSentMs < UDP_PROBE_INTERVAL_MS) return;
    state.attempts++;
    state.lastSentMs = now;
    this.udpProbeState.set(peerId, state);
    this.sendUdpProbe(ch, UDP_TAG_PING);
  }

  /**
   * trystero의 기본 신뢰성 DataChannel("data")과 충돌하지 않도록 Pre-Negotiated(id=77)
   * 비신뢰 UDP형 DataChannel(ordered: false, maxRetransmits: 0)을 개설한다.
   * 단, 실제 2-way PING/PONG 검증을 통과한 피어에게만 사용한다.
   */
  private ensureUdpChannel(peerId: string): RTCDataChannel | null {
    if (this.closed || !this.room) return null;
    const peerInfo = this.room.getPeers()[peerId];
    const pc = peerInfo?.connection;
    const existing = this.udpChannels.get(peerId);
    if (existing) {
      if (
        existing.readyState !== 'closed' &&
        existing.readyState !== 'closing' &&
        (!pc || this.udpChannelPc.get(existing) === pc)
      ) {
        this.maybeProbeUdpPeer(peerId, existing);
        return existing;
      }
      this.closeUdpChannel(peerId);
    }
    if (!pc || typeof pc.createDataChannel !== 'function' || pc.connectionState === 'closed') {
      return null;
    }
    try {
      const ch = pc.createDataChannel('apex-udp', {
        negotiated: true,
        id: 77,
        ordered: false,
        maxRetransmits: 0,
      });
      ch.binaryType = 'arraybuffer';
      this.udpChannelPc.set(ch, pc);
      ch.onopen = () => {
        if (!this.closed) {
          this.maybeProbeUdpPeer(peerId, ch);
        }
      };
      ch.onmessage = (ev: MessageEvent) => {
        if (this.closed) return;
        const raw = ev.data;
        let bytes: Uint8Array | null = null;
        if (raw instanceof ArrayBuffer) {
          bytes = new Uint8Array(raw);
        } else if (ArrayBuffer.isView(raw)) {
          bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
        }
        if (!bytes || bytes.length < 2) return;
        const tag = bytes[0];
        if (tag === UDP_TAG_PING) {
          if (bytes.length >= 4 && bytes[3] === UDP_PROTO_VERSION) {
            this.sendUdpProbe(ch, UDP_TAG_PONG);
            this.maybeProbeUdpPeer(peerId, ch);
          }
        } else if (tag === UDP_TAG_PONG) {
          if (bytes.length >= 4 && bytes[3] === UDP_PROTO_VERSION) {
            this.udpVerifiedPeers.add(peerId);
          }
        } else if (tag === UDP_TAG_POSE) {
          if (bytes.length < 4 || bytes[3] !== UDP_PROTO_VERSION) return;
          try {
            const decoded = decodePoseSnapshot(bytes.subarray(4));
            if (decoded) {
              this.udpVerifiedPeers.add(peerId);
              this.handlers.onPoseSnapshot?.(decoded, peerId);
            }
          } catch {
            // 비신뢰 포즈 패킷 손상 무시
          }
        } else if (tag === UDP_TAG_GUEST_STATE) {
          const body = bytes.subarray(1);
          try {
            const parsed = JSON.parse(this.textDecoder.decode(body));
            if (parsed && typeof parsed === 'object') {
              this.udpVerifiedPeers.add(peerId);
              this.handlers.onGuestState?.(parsed as GuestStatePacket, peerId);
            }
          } catch {
            // 비신뢰 패킷 손상 무시
          }
        }
      };
      const cleanup = (): void => {
        if (this.udpChannels.get(peerId) === ch) {
          this.udpChannels.delete(peerId);
          this.udpVerifiedPeers.delete(peerId);
          this.udpProbeState.delete(peerId);
        }
      };
      ch.onclose = cleanup;
      ch.onerror = cleanup;
      this.udpChannels.set(peerId, ch);
      if (ch.readyState === 'open') {
        this.maybeProbeUdpPeer(peerId, ch);
      }
      return ch;
    } catch {
      return null;
    }
  }

  private closeUdpChannel(peerId: string): void {
    this.udpVerifiedPeers.delete(peerId);
    this.udpProbeState.delete(peerId);
    const ch = this.udpChannels.get(peerId);
    if (!ch) return;
    this.udpChannels.delete(peerId);
    try {
      ch.onopen = null;
      ch.onclose = null;
      ch.onerror = null;
      ch.onmessage = null;
      ch.close();
    } catch {
      // 무시
    }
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
    if (this.closed) return;
    const isCriticalVote = Boolean(packet.qualiSkipVoteToggle || packet.restartVote);
    if (!isCriticalVote) {
      const peerId = targetPeerId || this.getConnectedPeerIds()[0];
      if (peerId) {
        const udp = this.ensureUdpChannel(peerId);
        // 양방향 도달이 검증된 피어만 UDP를 사용하고, 미검증 시 신뢰 채널 폴백 유지
        if (udp && udp.readyState === 'open' && this.udpVerifiedPeers.has(peerId)) {
          if (udp.bufferedAmount <= 32768) {
            try {
              const jsonBytes = this.textEncoder.encode(JSON.stringify(packet));
              const framed = new Uint8Array(1 + jsonBytes.length);
              framed[0] = UDP_TAG_GUEST_STATE;
              framed.set(jsonBytes, 1);
              udp.send(framed);
            } catch {
              // 비신뢰 UDP 전송 실패 시 무시(다음 30Hz 틱에서 갱신)
            }
          }
          return;
        }
      }
    }

    if (!this.sendGuestStateFn) return;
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
    if (this.closed) return;
    const f32 = encodePoseSnapshot(seq, serverTimeMs, cars);
    const bytes = new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength);
    const targets = targetPeerId ? [targetPeerId] : this.getConnectedPeerIds();
    const fallbackTargets: string[] = [];
    let udpSentCount = 0;
    let udpPacket: Uint8Array<ArrayBuffer> | null = null;

    for (const pid of targets) {
      const udp = this.ensureUdpChannel(pid);
      if (udp && udp.readyState === 'open' && this.udpVerifiedPeers.has(pid)) {
        udpSentCount++;
        if (udp.bufferedAmount <= 32768) {
          if (!udpPacket) {
            // Float32Array 4바이트 정렬 및 프로토콜 버전 검증용 4바이트 헤더([tag, 0, 0, version])
            udpPacket = new Uint8Array(new ArrayBuffer(4 + bytes.length));
            udpPacket[0] = UDP_TAG_POSE;
            udpPacket[3] = UDP_PROTO_VERSION;
            udpPacket.set(bytes, 4);
          }
          try {
            udp.send(udpPacket);
          } catch {
            // 비신뢰 전송 실패 시 다음 프레임으로 건너뜀
          }
        }
      } else {
        fallbackTargets.push(pid);
      }
    }

    if (!this.sendPoseFn) {
      return;
    }
    if (udpSentCount > 0 && fallbackTargets.length === 0) {
      return;
    }

    // 아직 UDP 검증된 피어가 0명이면 전체 브로드캐스트(undefined)로 전송해 getPeers() 타이밍 경계 방지
    const fbTarget: string | string[] | undefined =
      !targetPeerId && udpSentCount === 0
        ? undefined
        : fallbackTargets.length === 1
          ? fallbackTargets[0]
          : fallbackTargets;
    if (this.poseSendInFlight) {
      if (performance.now() - this.poseSendInFlightSinceMs < 1500) {
        // 이전 포즈 전송이 아직 진행 중이면 오래된 중간 포즈는 덮어써 큐 누적을 방지
        this.pendingPoseFrame = { bytes, target: fbTarget };
        return;
      }
      this.poseSendInFlight = false;
    }
    this.dispatchPoseFrame(bytes, fbTarget);
  }

  private dispatchPoseFrame(bytes: Uint8Array, targetPeerId?: string | string[]): void {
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
    for (const pid of [...this.udpChannels.keys()]) {
      this.closeUdpChannel(pid);
    }
    this.udpVerifiedPeers.clear();
    this.udpProbeState.clear();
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
