import { AI_DIFFICULTY_PACE, AiDriver, type AiDifficulty, type AiNeighborInfo } from '../ai/AiDriver';
import type { ControlInput } from '../input/InputManager';
import { CarPhysics } from '../physics/CarPhysics';
import { TrackSpline } from '../track/TrackSpline';
import type { TeamDef, TeamDriverDef } from '../track/types';

export type GameMode = 'TIME_TRIAL' | 'QUICK_RACE';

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

export interface SessionSnapshot {
  mode: GameMode;
  phase: SessionPhase;
  difficulty: AiDifficulty;
  raceLaps: number;
  lightsCount: number;
  jumpStartTriggered: boolean;
  raceElapsedSec: number;
  sectorYellowFlags: [boolean, boolean, boolean];
  alert: RaceControlAlert | null;
  racers: RaceRacer[];
  player: RaceRacer;
  sfxEvents: RaceSfxEvent[];
}

export class RaceSessionManager {
  private readonly track: TrackSpline;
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
  private alert: RaceControlAlert | null = null;
  private sfxEvents: RaceSfxEvent[] = [];
  private prevPlayerDrsOpen = false;
  private collisionSoundCooldown = 0;

  constructor(track: TrackSpline, teams: TeamDef[]) {
    this.track = track;
    this.teams = teams;
    this.setupTimeTrial(teams[0], teams[0].drivers[0]);
  }

  public setupTimeTrial(playerTeam: TeamDef, playerDriver: TeamDriverDef): void {
    this.mode = 'TIME_TRIAL';
    this.phase = 'RACING';
    this.lightsCount = 0;
    this.jumpStartTriggered = false;
    this.raceElapsedSec = 0;
    this.sectorYellowFlags = [false, false, false];
    this.alert = null;
    this.sfxEvents = [];
    this.prevPlayerDrsOpen = false;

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
    this.jumpStartTriggered = false;
    this.raceElapsedSec = 0;
    this.sectorYellowFlags = [false, false, false];
    this.sfxEvents = [];
    this.prevPlayerDrsOpen = false;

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
    this.sectorYellowFlags = [false, false, false];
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
    const basePace = 81.2 / AI_DIFFICULTY_PACE[this.difficulty];
    // Assign a fair midfield/back-midfield simulated qualifying lap when skipped
    this.player.qualiTimeSec = basePace + 1.15;
    this.finalizeQualifyingGrid();
  }

  private finalizeQualifyingGrid(): void {
    const basePace = AI_DIFFICULTY_PACE[this.difficulty];

    for (const r of this.racers) {
      if (r.isPlayer) {
        if (r.qualiTimeSec === null) {
          r.qualiTimeSec = 82.0 / basePace;
        }
        continue;
      }
      // Calibrated Imola qualifying time from team stats + driver skill + variance
      const st = r.team.carStats;
      const weightedScore =
        st.cornering * 0.34 + st.acceleration * 0.3 + st.topSpeed * 0.22 + st.braking * 0.14;
      const teamDelta = (90 - weightedScore) * 0.18;
      const driverDelta = -r.driver.skillDelta * 0.28;
      const variance = (Math.random() - 0.5) * 0.45;
      r.qualiTimeSec = (81.1 + teamDelta + driverDelta + variance) / basePace;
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
    this.jumpStartTriggered = false;
    this.raceElapsedSec = 0;
    this.sectorYellowFlags = [false, false, false];
    this.prevPlayerDrsOpen = false;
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
    if (this.alert) {
      this.alert.ttl -= dt;
      if (this.alert.ttl <= 0) this.alert = null;
    }

    if (this.mode === 'TIME_TRIAL') {
      const ev = this.player.physics.step(dt, playerInput);
      if (ev?.type === 'lap_complete' && ev.lapTime !== undefined) {
        this.pushAlert(`LAP COMPLETE: ${ev.lapTime.toFixed(3)}s`, 'info', 2.8);
      }
      return;
    }

    if (this.phase === 'QUALIFYING') {
      const ev = this.player.physics.step(dt, playerInput, {
        trackLimitsEnabled: true,
        enableTireWear: false,
        enableDamage: false,
      });
      if (ev?.type === 'track_limit_warning') {
        this.pushAlert(`TRACK LIMITS WARNING (${ev.warnings}/3)`, 'warn', 2.4);
      } else if (ev?.type === 'track_limit_penalty') {
        this.pushAlert(
          `TRACK LIMITS PENALTY! +5.0s (총 +${ev.penaltySeconds}s)`,
          'penalty',
          3.0
        );
      } else if (ev?.type === 'lap_complete' && ev.lapTime !== undefined) {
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
      const nextLights = Math.min(5, Math.floor(this.lightsTimer / 0.95));
      if (nextLights > this.lightsCount) {
        this.lightsCount = nextLights;
        this.sfxEvents.push({ type: 'light_beep', isGo: false });
      }

      // 플레이어는 신호 전 부정 출발 가능(미입력 시 그리드 경사 밀림 방지)
      this.player.physics.step(dt, playerInput, {
        holdOnGrid: false,
        gridStandingAssist: true,
        trackLimitsEnabled: false,
      });
      if (!this.jumpStartTriggered && this.player.physics.state.forwardSpeed > 1.8) {
        this.jumpStartTriggered = true;
        this.player.physics.state.penaltySeconds += 5;
        this.pushAlert('JUMP START! +5.0s 페널티 부과', 'penalty', 4.0);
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
            activeDevice: 'keyboard',
            anyInputTriggered: false,
          },
          { holdOnGrid: true }
        );
      }

      if (this.lightsTimer >= 5 * 0.95 + this.lightsHoldDuration) {
        this.lightsCount = 0;
        this.phase = 'RACING';
        this.sfxEvents.push({ type: 'light_beep', isGo: true });
        this.pushAlert('LIGHTS OUT AND AWAY WE GO!', 'info', 2.5);
      }
      return;
    }

    // RACING phase (22 cars active)
    this.raceElapsedSec += dt;

    // 1. Update Yellow Flags per sector (after 6s grid launch clearance)
    this.updateSectorYellowFlags();

    // 2. Build neighbor snapshot + update Slipstream & Auto DRS
    const neighbors: AiNeighborInfo[] = this.racers.map((r) => ({
      x: r.physics.state.x,
      z: r.physics.state.z,
      splineIndex: r.physics.state.splineIndex,
      lateralOffset: r.physics.state.lateralOffset,
      speedMps: r.physics.state.speedMps,
      cumulativeDistance: r.physics.state.cumulativeDistance,
    }));

    this.updateSlipstreamAndDrs();

    // 3. Step all 22 cars
    for (let i = 0; i < this.racers.length; i++) {
      const r = this.racers[i];
      const st = r.physics.state;
      const sectorIdx = this.getSectorIndex(st.trackProgressT);
      const yellowInSector = this.sectorYellowFlags[sectorIdx];

      const input = r.isPlayer
        ? playerInput
        : r.ai!.computeInput(dt, st, neighbors, this.difficulty, yellowInSector);

      // Cancel DRS immediately on braking
      const drsNow = st.drsActive && input.brake < 0.08;

      const ev = r.physics.step(dt, input, {
        slipstream: st.slipstream,
        drsActive: drsNow,
        drsArmed: st.drsArmed,
        enableTireWear: true,
        enableDamage: true,
        trackLimitsEnabled: r.isPlayer,
        raceElapsedSec: this.raceElapsedSec,
      });

      if (r.isPlayer) {
        if (drsNow !== this.prevPlayerDrsOpen) {
          this.sfxEvents.push({ type: 'drs_chime', open: drsNow });
          this.prevPlayerDrsOpen = drsNow;
        }
        if (ev?.type === 'track_limit_warning') {
          this.pushAlert(`TRACK LIMITS WARNING (${ev.warnings}/3)`, 'warn', 2.2);
        } else if (ev?.type === 'track_limit_penalty') {
          this.pushAlert(
            `TRACK LIMITS PENALTY! +5.0s (총 +${ev.penaltySeconds}s)`,
            'penalty',
            3.0
          );
        }
      }

      if (!r.physics.state.finished && r.physics.state.lap > this.raceLaps) {
        r.physics.state.finished = true;
        r.physics.state.finishTime = this.raceElapsedSec;
      }
    }

    // 4. Car-to-car collisions (Quick Race capped front-wing damage, NO DNF)
    this.resolveCarCollisions();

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

  private updateSectorYellowFlags(): void {
    if (this.raceElapsedSec < 6.0) {
      this.sectorYellowFlags = [false, false, false];
      return;
    }
    const flags: [boolean, boolean, boolean] = [false, false, false];
    for (const r of this.racers) {
      const s = r.physics.state;
      if (s.finished) continue;
      if (s.speedMps < 8.5 || !s.inTrackLimits) {
        const sec = this.getSectorIndex(s.trackProgressT);
        flags[sec] = true;
      }
    }
    this.sectorYellowFlags = flags;
  }

  private updateSlipstreamAndDrs(): void {
    const total = this.track.totalLength;
    const drsZone = this.track.definition.drsZones[0];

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

      // Auto DRS enabled from Lap 2 onward
      if (st.lap >= 2 && drsZone) {
        const prevT = r.prevTrackT;
        const newT = st.trackProgressT;
        // Detection check at detectAt (0.90)
        if (prevT < drsZone.detectAt && newT >= drsZone.detectAt) {
          // Approx 1.0s gap at ~280 km/h (~78m)
          st.drsArmed = nearestCarAheadDist < 78;
        }

        const inDrsZone = newT >= drsZone.startAt || newT <= drsZone.endAt;
        if (inDrsZone && st.drsArmed) {
          st.drsActive = true;
        } else {
          st.drsActive = false;
          if (!inDrsZone && newT > drsZone.endAt && newT < drsZone.detectAt) {
            st.drsArmed = false;
          }
        }
      } else {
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
            a.applyImpactDamage(normImpact);
            b.applyImpactDamage(normImpact);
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
    return {
      mode: this.mode,
      phase: this.phase,
      difficulty: this.difficulty,
      raceLaps: this.raceLaps,
      lightsCount: this.lightsCount,
      jumpStartTriggered: this.jumpStartTriggered,
      raceElapsedSec: this.raceElapsedSec,
      sectorYellowFlags: [...this.sectorYellowFlags] as [boolean, boolean, boolean],
      alert: this.alert ? { ...this.alert } : null,
      racers: this.racers,
      player: this.player,
      sfxEvents: events,
    };
  }
}
