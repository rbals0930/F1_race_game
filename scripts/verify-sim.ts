import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { AiDriver } from '../src/ai/AiDriver';
import { DEFAULT_AUDIO_VOLUMES, loadAudioVolumes } from '../src/audio/AudioEngine';
import type { ControlInput, QteDirection } from '../src/input/InputManager';
import { DEFAULT_KEY_BINDINGS } from '../src/input/KeyBindings';
import { CarPhysics, TIRE_COMPOUND_SPECS, computeTireLifeGrip, computeWetTireFactors } from '../src/physics/CarPhysics';
import { computeAdaptivePitStrategy } from '../src/race/PitStrategyAdvisor';
import { RaceSessionManager } from '../src/race/RaceSessionManager';
import { TireInventory } from '../src/race/TireInventory';
import { WeatherManager } from '../src/race/WeatherManager';
import { computeBrakingBoardSpecs } from '../src/render/EnvironmentBuilder';
import { computeRacingLineProfile } from '../src/track/RacingLineOptimizer';
import { TrackSpline } from '../src/track/TrackSpline';
import type { TeamsData, TrackDefinition } from '../src/track/types';

function getPitEntryLaneLat(spline: TrackSpline, sFromEnd = 245): number {
  const s = spline.totalLength - sFromEnd;
  const idx = Math.floor((s / spline.totalLength) * spline.samples.length) % spline.samples.length;
  return spline.samples[idx].widthRight + 0.65;
}

function assert(cond: boolean, message: string): void {
  if (!cond) {
    throw new Error(message);
  }
}

function makeNeutralInput(overrides: Partial<ControlInput> = {}): ControlInput {
  return {
    steer: 0,
    throttle: 0,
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
    ...overrides,
  };
}

function loadJson<T>(relPath: string): T {
  const full = resolve(process.cwd(), relPath);
  return JSON.parse(readFileSync(full, 'utf8')) as T;
}

const imolaDef = loadJson<TrackDefinition>('public/tracks/imola.json');
const spaDef = loadJson<TrackDefinition>('public/tracks/spa.json');
const teamsData = loadJson<TeamsData>('public/teams/teams.json');

const imolaSpline = new TrackSpline(imolaDef, Math.round(Math.max(1600, imolaDef.lengthMeters * 0.32)));
const spaSpline = new TrackSpline(spaDef, Math.round(Math.max(1600, spaDef.lengthMeters * 0.32)));

let failed = 0;
function runSuite(name: string, fn: () => void): void {
  try {
    fn();
    console.log(`[PASS] ${name}`);
  } catch (err) {
    failed++;
    console.error(`[FAIL] ${name}:`, err instanceof Error ? err.message : err);
  }
}

// 1. 서킷·레코드라인·FIA 브레이킹 보드 검증
runSuite('서킷 레코드라인 최적화 & FIA 150/100/50m 보드 배치', () => {
  const refTeam = teamsData.teams[0];
  const imolaLine = computeRacingLineProfile(imolaSpline, refTeam.carStats);
  const spaLine = computeRacingLineProfile(spaSpline, refTeam.carStats);

  assert(
    imolaLine.lateralOffsets.length === imolaSpline.samples.length,
    '이몰라 레코드라인 샘플 길이 불일치'
  );
  assert(
    spaLine.lateralOffsets.length === spaSpline.samples.length,
    '스파 레코드라인 샘플 길이 불일치'
  );

  let maxCenterCurvSpa = 0;
  let maxOptCurvSpa = 0;
  for (let i = 0; i < spaSpline.samples.length; i++) {
    maxCenterCurvSpa = Math.max(maxCenterCurvSpa, Math.abs(spaSpline.samples[i].curvature * 2));
    maxOptCurvSpa = Math.max(maxOptCurvSpa, Math.abs(spaLine.lineCurvatures[i]));
  }
  assert(
    maxOptCurvSpa < maxCenterCurvSpa,
    `스파 레코드라인 최대 곡률(${maxOptCurvSpa.toFixed(4)})이 중심선(${maxCenterCurvSpa.toFixed(4)})보다 감소해야 함`
  );

  const imolaBoards = computeBrakingBoardSpecs(imolaSpline);
  const spaBoards = computeBrakingBoardSpecs(spaSpline);
  assert(imolaBoards.length >= 18 && imolaBoards.length <= 24, `이몰라 보드 수 이상: ${imolaBoards.length}`);
  assert(spaBoards.length >= 15 && spaBoards.length <= 21, `스파 보드 수 이상: ${spaBoards.length}`);
});

// 2. 2-DOF 물리 안정성 및 주행 보정 검증
runSuite('2-DOF 자전거 모델 고속 안정성 & 주행 조작 보정', () => {
  const car = new CarPhysics(imolaSpline);
  car.setCarStats(teamsData.teams[0].carStats);
  const dt = 1 / 60;

  // 1) steer=0 직진 구간에서 요 레이트 안정성 검증
  const straightStartS = imolaSpline.totalLength - 420;
  car.placeAtTrackS(straightStartS, 0, 0, 0);
  for (let i = 0; i < 150; i++) {
    car.step(dt, makeNeutralInput({ throttle: 1, steer: 0 }), { drivingAssist: 'light' });
  }
  assert(
    Math.abs(car.state.yawRate) < 0.05,
    `직선 무조향 주행 중 비정상 요 레이트 발생: ${car.state.yawRate.toFixed(4)}`
  );

  // 2) 이몰라 메인 직선에서 중심선 추종 조향으로 9초 풀가속 -> 285+ km/h 도달 및 스핀 없음 확인
  car.placeAtTrackS(straightStartS, 0, 0, 0);
  let maxKmh = 0;
  for (let i = 0; i < 540; i++) {
    const sample = imolaSpline.getSampleAt(car.state.splineIndex);
    const desiredYaw = Math.atan2(sample.tangent.x, sample.tangent.z);
    const yawErr = Math.atan2(
      Math.sin(desiredYaw - car.state.yaw),
      Math.cos(desiredYaw - car.state.yaw)
    );
    const steer = Math.max(-0.5, Math.min(0.5, -yawErr * 1.5 - car.state.lateralOffset * 0.04));
    car.step(dt, makeNeutralInput({ throttle: 1, steer }), { drivingAssist: 'light' });
    maxKmh = Math.max(maxKmh, car.state.speedMps * 3.6);
  }
  assert(maxKmh >= 285, `최고 가속 부족: ${maxKmh.toFixed(1)} km/h`);
  assert(Math.abs(car.state.yawRate) < 1.5, `고속 주행 중 스핀 발생: ${car.state.yawRate.toFixed(3)}`);

  // 고속 풀조향 비교: strong 어시스트가 off 대비 최대 조향각·과슬립(측면 미끄러짐) 억제
  const testSteer = (assist: 'off' | 'strong') => {
    const c = new CarPhysics(imolaSpline);
    c.setCarStats(teamsData.teams[0].carStats);
    c.placeAtTrackS(straightStartS, 0, 0, 0);
    for (let i = 0; i < 360; i++) {
      const sample = imolaSpline.getSampleAt(c.state.splineIndex);
      const desiredYaw = Math.atan2(sample.tangent.x, sample.tangent.z);
      const yawErr = Math.atan2(
        Math.sin(desiredYaw - c.state.yaw),
        Math.cos(desiredYaw - c.state.yaw)
      );
      const steer = Math.max(-0.5, Math.min(0.5, -yawErr * 1.5 - c.state.lateralOffset * 0.04));
      c.step(dt, makeNeutralInput({ throttle: 1, steer }), { drivingAssist: assist });
    }
    let maxSteerAbs = 0;
    let maxSlip = 0;
    for (let i = 0; i < 30; i++) {
      c.step(dt, makeNeutralInput({ throttle: 0.7, steer: 1 }), { drivingAssist: assist });
      maxSteerAbs = Math.max(maxSteerAbs, Math.abs(c.state.steerAngle));
      maxSlip = Math.max(maxSlip, c.state.slipRatio);
    }
    return { maxSteerAbs, maxSlip };
  };
  const offRes = testSteer('off');
  const strongRes = testSteer('strong');
  assert(
    strongRes.maxSteerAbs < offRes.maxSteerAbs && strongRes.maxSlip <= offRes.maxSlip + 0.01,
    `강한 어시스트(steer=${strongRes.maxSteerAbs.toFixed(3)}, slip=${strongRes.maxSlip.toFixed(3)})가 OFF(steer=${offRes.maxSteerAbs.toFixed(3)}, slip=${offRes.maxSlip.toFixed(3)}) 대비 고속 타각 제한 미작동`
  );
});

// 3. 규정 페널티(점프 스타트, 트랙 이탈, 코너 컷팅, 옐로 추월, 리셋) 검증
runSuite('FIA 규정 페널티 (점프 스타트·트랙 이탈·코너 컷팅·리셋)', () => {
  const team = teamsData.teams[0];
  const drv = team.drivers[0];
  const session = new RaceSessionManager(imolaSpline, teamsData.teams);
  session.setupQuickRace(team, drv, 'normal', 3);
  session.skipQualifying();
  session.startMainRace();

  const dt = 1 / 60;
  // 소등 전 그리드 조기 출발(Jump Start) 강화 검증 (+15s~+20s, 소등 전 54km/h 상한)
  for (let i = 0; i < 90; i++) {
    session.step(dt, makeNeutralInput({ throttle: 1 }));
  }
  assert(session.jumpStartTriggered, '신호 소등 전 출발 시 점프 스타트가 발동해야 함');
  assert(session.player.physics.state.penaltySeconds >= 15, '강화된 점프 스타트 페널티 +15s 이상 누락');
  assert(
    session.player.physics.state.speedMps * 3.6 <= 56.5,
    `소등 전 부정 출발 54km/h 상한 초과: ${(session.player.physics.state.speedMps * 3.6).toFixed(1)}`
  );

  // 퀵 레이스 중 트랙 복귀(RESET) 사용 시 완화된 +3s 페널티 누적 검증
  while (session.phase === 'GRID_LIGHTS') {
    session.step(dt, makeNeutralInput());
  }
  const penBeforeReset = session.player.physics.state.penaltySeconds;
  session.resetPlayerToTrack();
  assert(
    session.player.physics.state.penaltySeconds === penBeforeReset + 3,
    '퀵 레이스 트랙 복귀 시 완화된 +3s 페널티 누락'
  );

  // 트랙 리밋 4회 경고 후 5회차부터 완화된 +3s 부과 검증 (>15m/s, cumulativeDistance > 50 유지)
  const car = new CarPhysics(imolaSpline);
  car.setCarStats(team.carStats);
  car.placeAtTrackS(100, 0, 0, 100);
  const sampleIdx = Math.floor((100 / imolaSpline.totalLength) * imolaSpline.samples.length);
  const sample0 = imolaSpline.getSampleAt(sampleIdx);
  car.state.vx = sample0.tangent.x * 35;
  car.state.vz = sample0.tangent.z * 35;
  car.state.forwardSpeed = 35;
  car.state.speedMps = 35;
  car.state.gear = 3;

  // 좌측 화이트라인 밖으로 계속 주행하며 2.5초 쿨다운마다 총 5회 트랙 이탈 누적
  for (let step = 0; step < 1100; step++) {
    const s = car.state;
    const curSample = imolaSpline.getSampleAt(s.splineIndex);
    const targetLat = -(curSample.widthLeft + 3.2);
    const latErr = targetLat - s.lateralOffset;
    const desiredYaw = Math.atan2(curSample.tangent.x, curSample.tangent.z);
    const yawErr = Math.atan2(Math.sin(desiredYaw - s.yaw), Math.cos(desiredYaw - s.yaw));
    const steer = Math.max(-0.5, Math.min(0.5, -yawErr * 1.4 + latErr * 0.06));
    car.step(dt, makeNeutralInput({ throttle: 0.9, steer }), {
      trackLimitsEnabled: true,
      raceElapsedSec: 20 + step * dt,
    });
    if (car.state.trackLimitWarnings >= 5 && car.state.penaltySeconds >= 3) {
      break;
    }
  }
  assert(car.state.trackLimitWarnings >= 5, `트랙 리밋 카운트 누락: ${car.state.trackLimitWarnings}`);
  assert(car.state.penaltySeconds >= 3, `5회 트랙 이탈 후 +3s 페널티 누락: ${car.state.penaltySeconds}`);
});

// 4. AI 스탠딩 스타트 반응 다양성 & 근접 레이더 & 오디오 볼륨 기본값 검증
runSuite('AI 스탠딩 스타트 다양화 · 근접 레이더 · 오디오 볼륨 설정', () => {
  const vols = loadAudioVolumes();
  assert(
    vols.master === DEFAULT_AUDIO_VOLUMES.master &&
      vols.engine === DEFAULT_AUDIO_VOLUMES.engine &&
      vols.sfx === DEFAULT_AUDIO_VOLUMES.sfx,
    '브라우저 없는 환경에서 기본 오디오 볼륨 복원 실패'
  );

  const team = teamsData.teams[0];
  const drv = team.drivers[0];
  const session = new RaceSessionManager(imolaSpline, teamsData.teams);
  session.setupQuickRace(team, drv, 'normal', 3);
  session.skipQualifying();
  session.startMainRace();

  const dt = 1 / 60;
  // 소등 직후까지 GRID_LIGHTS 진행
  let guard = 0;
  while (session.phase === 'GRID_LIGHTS' && guard < 1200) {
    session.step(dt, makeNeutralInput());
    guard++;
  }
  assert(session.phase === 'RACING', 'RACING 페이즈 진입 실패');

  // 레이스 시작 직후 근접 차량 레이더 블립 존재 확인 (그리드 간격 8.5m 이므로 인접 1~2대 감지됨)
  const startSnap = session.consumeSnapshot();
  assert(
    startSnap.proximityBlips.length >= 1,
    `그리드 직후 인접 차량 레이더 블립이 감지되어야 함 (현재: ${startSnap.proximityBlips.length})`
  );

  // 소등 후 0.28s 시점에는 이미 출발한 AI와 아직 반응 대기 중인 AI가 혼재해야 함
  for (let i = 0; i < 17; i++) {
    session.step(dt, makeNeutralInput({ throttle: 1 }));
  }
  const aiSpeeds = session.racers
    .filter((r) => !r.isPlayer)
    .map((r) => r.physics.state.speedMps);
  const moving = aiSpeeds.filter((v) => v > 0.5).length;
  const waiting = aiSpeeds.filter((v) => v <= 0.5).length;
  assert(
    moving > 0 && waiting > 0,
    `소등 후 0.28s 시점 AI 출발 분산 부족 (출발=${moving}, 대기=${waiting})`
  );
});

// 5. 22대 Imola Hard 1랩 레이스크래프트 회귀 검증
runSuite('22대 Imola Hard 1랩 FIA 레이스크래프트 안정성', () => {
  const team = teamsData.teams[0];
  const drv = team.drivers[0];
  const session = new RaceSessionManager(imolaSpline, teamsData.teams);
  session.setupQuickRace(team, drv, 'hard', 1);
  session.skipQualifying();
  session.startMainRace();

  const dt = 1 / 60;
  let guard = 0;
  while (session.phase === 'GRID_LIGHTS' && guard < 1200) {
    session.step(dt, makeNeutralInput());
    guard++;
  }

  // 플레이어 차량이 중간 충돌 변수로 방해되지 않도록 AI와 함께 정상 주행 또는 후미 안전 주행
  for (let step = 0; step < 6600; step++) {
    const aiInput = session.racers
      .find((r) => r.isPlayer)!
      .physics.state;
    // 플레이어는 중립(그리드 뒤에서 천천히 이동) 대신 21대 AI의 1랩 레이스크래프트 측정
    void aiInput;
    session.step(dt, makeNeutralInput({ throttle: 0.15 }));
    const finishedAis = session.racers.filter((r) => !r.isPlayer && r.physics.state.finished);
    if (finishedAis.length >= 21) break;
  }

  const ais = session.racers.filter((r) => !r.isPlayer);
  const finishedCount = ais.filter((r) => r.physics.state.finished).length;
  const maxAiPen = Math.max(...ais.map((r) => r.physics.state.penaltySeconds));
  const bestAiFinish = Math.min(
    ...ais.map((r) => r.physics.state.finishTime ?? Infinity)
  );

  assert(finishedCount >= 20, `21대 AI 중 완주 차량 부족: ${finishedCount}/21`);
  assert(bestAiFinish < 110, `AI 선두 1랩 타임 과다 지연: ${bestAiFinish.toFixed(2)}s`);
  assert(maxAiPen <= 10, `AI 트랙 이탈 페널티 과다: 최대 +${maxAiPen}s`);
});

// 6. 풀 레이스 Q1/Q2/Q3 · S/M/H 타이어 · 4단계 피트스톱 애니메이션 회귀 검증
runSuite('풀 레이스 (Q1~Q3 · S/M/H 컴파운드 · 4단계 피트스톱 애니메이션)', () => {
  const team = teamsData.teams[0];
  const drv = team.drivers[0];
  const dt = 1 / 60;

  // 1) S/M/H 타이어 마모율 차이 검증 (Soft > Medium > Hard)
  const measureWear = (compound: 'soft' | 'medium' | 'hard') => {
    const c = new CarPhysics(imolaSpline);
    c.setCarStats(team.carStats);
    c.placeAtTrackS(100, 0, 50, 100);
    c.setTireCompound(compound);
    for (let i = 0; i < 300; i++) {
      c.step(dt, makeNeutralInput({ throttle: 0.9 }), { enableTireWear: true, tireWearScale: 1.0 });
    }
    return 1.0 - c.state.tireLife;
  };
  const wearSoft = measureWear('soft');
  const wearMed = measureWear('medium');
  const wearHard = measureWear('hard');
  assert(
    wearSoft > wearMed && wearMed > wearHard,
    `타이어 마모 순서 오류 (S=${wearSoft.toFixed(4)}, M=${wearMed.toFixed(4)}, H=${wearHard.toFixed(4)})`
  );

  // 2) Q1 -> Q2 -> Q3 녹아웃 퀄리파잉 진행 검증
  const session = new RaceSessionManager(imolaSpline, teamsData.teams);
  session.setupFullRace(team, drv, 'normal', 12, 'soft');
  assert(session.mode === 'FULL_RACE' && session.qualiRound === 1, '풀 레이스 Q1 시작 실패');
  session.player.qualiTimeSec = 78.0; // 상위권 기록으로 Q1 통과 보장
  session.skipQualifying();
  // skipQualifying이 player qualiTimeSec를 덮어쓰므로 직접 통과 여부 확인 후 진행
  const snapQ1 = session.consumeSnapshot();
  assert(snapQ1.phase === 'QUALI_RESULTS' && snapQ1.qualiRound === 1, 'Q1 결과 화면 진입 실패');
  session.proceedFromQualiResults();
  assert(
    session.phase === 'QUALIFYING' || session.phase === 'GRID_LIGHTS',
    'Q1 이후 Q2 또는 본 레이스 전환 실패'
  );

  // 본 레이스 진입
  while (session.phase === 'QUALIFYING' || session.phase === 'QUALI_RESULTS') {
    if (session.phase === 'QUALIFYING') session.skipQualifying();
    if (session.phase === 'QUALI_RESULTS') session.proceedFromQualiResults();
  }
  assert(session.phase === 'GRID_LIGHTS', '본 레이스 그리드 진입 실패');
  while (session.phase === 'GRID_LIGHTS') {
    session.step(dt, makeNeutralInput());
  }
  assert(session.phase === 'RACING', '풀 레이스 RACING 진입 실패');
  assert(session.player.physics.state.tireCompound === 'soft', '시작 타이어 SOFT 미반영');

  // 3) 4단계 피트스톱 상태 전이(ENTERING -> STOPPING -> SERVICING -> EXITING -> NONE) + 팀별 피트박스·트래픽 상호작용 검증
  // 11개 팀이 서로 다른 피트박스 위치(pitBoxS)를 가지는지 확인
  const distinctBoxes = new Set(session.racers.map((r) => r.pit.pitBoxS));
  assert(distinctBoxes.size === teamsData.teams.length, `팀별 피트박스 분배 오류: ${distinctBoxes.size}`);

  session.player.physics.placeAtTrackS(
    imolaSpline.totalLength - 245,
    getPitEntryLaneLat(imolaSpline, 245),
    30,
    1200
  );
  session.player.physics.state.tireLife = 0.4;
  session.player.physics.state.frontWingDamage = 0.25;
  session.setPlayerNextCompound('hard');
  const reqOk = session.togglePlayerPitRequest();
  assert(reqOk, '피트인 예약 실패');

  // 같은 팀 동료(AI)도 직후에 피트인시켜 더블스택 또는 트래픽 상호작용 발생 유도
  const teammate = session.racers.find((r) => !r.isPlayer && r.team.id === team.id);
  const otherTeamAi = session.racers.find((r) => !r.isPlayer && r.team.id !== team.id);
  if (teammate) {
    teammate.physics.placeAtTrackS(imolaSpline.totalLength - 250, 0, 26, 1180);
    teammate.pit.requested = true;
    teammate.pit.nextCompound = 'medium';
  }
  if (otherTeamAi) {
    otherTeamAi.physics.placeAtTrackS(imolaSpline.totalLength - 248, 0, 28, 1190);
    otherTeamAi.pit.requested = true;
    otherTeamAi.pit.nextCompound = 'hard';
  }

  const seenStages = new Set<string>();
  let sawJackLift = false;
  let sawWheelDetach = false;
  let sawCrewApproach = false;
  let sawTrafficInteraction = false;
  let wheelGunCount = 0;

  for (let i = 0; i < 2400; i++) {
    session.step(dt, makeNeutralInput({ throttle: 0.8 }));
    const snap = session.consumeSnapshot();
    const pit = snap.player.pit;
    seenStages.add(pit.stage);
    if (pit.jackLiftM > 0.1) sawJackLift = true;
    if (pit.wheelDetachM > 0.35) sawWheelDetach = true;
    if (snap.pitCrewApproach01 > 0.8) sawCrewApproach = true;
    for (const r of snap.racers) {
      if (r.pit.trafficHoldReason !== 'NONE') {
        sawTrafficInteraction = true;
      }
    }
    for (const ev of snap.sfxEvents) {
      if (ev.type === 'wheel_gun') wheelGunCount++;
    }
    if (pit.pitStopsCompleted >= 1 && pit.stage === 'NONE') {
      break;
    }
  }

  for (const stg of ['ENTERING', 'STOPPING', 'SERVICING', 'EXITING', 'NONE']) {
    assert(seenStages.has(stg), `피트스톱 단계 누락: ${stg}`);
  }
  assert(sawJackLift, '피트스톱 차체 잭업 애니메이션 미발생');
  assert(sawWheelDetach, '피트스톱 바퀴 탈거·장착 애니메이션 미발생');
  assert(sawCrewApproach, '피트 크루 접근 애니메이션 미발생');
  assert(sawTrafficInteraction, '피트레인 차량 간 트래픽/더블스택 상호작용 미발생');
  assert(wheelGunCount >= 2, `휠건 효과음 부족: ${wheelGunCount}회`);
  assert(session.player.physics.state.tireCompound === 'hard', '피트스톱 후 HARD 타이어 교체 실패');
  assert(session.player.physics.state.tireLife > 0.95, '피트스톱 후 타이어 수명 100% 복구 실패');
  assert(session.player.physics.state.frontWingDamage === 0, '피트스톱 후 프론트윙 수리 실패');
});

// 7. 물리 상호작용 4종(윙 파손 마모·타이어 절벽·더티 에어·타이어 오염) & 팀 라디오 무전 검증
runSuite('물리 상호작용 4종 & 레이스 엔지니어 팀 라디오', () => {
  const team = teamsData.teams[0];
  const drv = team.drivers[0];
  const dt = 1 / 60;

  // 1) 윙 파손 -> 타이어 마모 가속 및 더티 에어 마모/레벨 확인
  const measureWear = (wingDmg: number, slipstream: number) => {
    const c = new CarPhysics(imolaSpline);
    c.setCarStats(team.carStats);
    c.placeAtTrackS(100, 0, 58, 100);
    c.state.frontWingDamage = wingDmg;
    for (let i = 0; i < 180; i++) {
      c.step(dt, makeNeutralInput({ throttle: 0.9 }), {
        enableTireWear: true,
        enableDamage: true,
        autoHealDamage: false,
        slipstream,
        tireWearScale: 1.0,
      });
    }
    return { wear: 1.0 - c.state.tireLife, dirtyAir: c.state.dirtyAir };
  };
  const cleanWear = measureWear(0, 0);
  const wingDmgWear = measureWear(0.36, 0);
  const dirtyAirWear = measureWear(0, 0.85);
  assert(
    wingDmgWear.wear > cleanWear.wear * 1.32,
    `윙 파손 마모 가속 부족 (clean=${cleanWear.wear.toFixed(4)}, wing=${wingDmgWear.wear.toFixed(4)})`
  );
  assert(
    dirtyAirWear.dirtyAir > 0.5 && dirtyAirWear.wear > cleanWear.wear * 1.1,
    `더티 에어 마모/감지 부족 (dirtyAir=${dirtyAirWear.dirtyAir.toFixed(3)}, wear=${dirtyAirWear.wear.toFixed(4)})`
  );

  // 2) 타이어 절벽 (풀 레이스 0.18 vs 0.32 구간 아스팔트 정상 상태 선회 횡가속 차이) 검증
  const measureCornerLatG = (life: number) => {
    const c = new CarPhysics(imolaSpline);
    c.setCarStats(team.carStats);
    c.placeAtTrackS(100, -4.0, 70, 100);
    c.state.tireLife = life;
    let peakLatG = 0;
    for (let i = 0; i < 40; i++) {
      c.step(dt, makeNeutralInput({ throttle: 0.8, steer: 0.45 }), {
        enableTireWear: true,
        allowRetirement: true,
        drivingAssist: 'off',
      });
      if (i >= 18 && c.state.surface === 'asphalt') {
        peakLatG = Math.max(peakLatG, Math.abs(c.state.yawRate) * c.state.forwardSpeed);
      }
    }
    return peakLatG;
  };
  const aboveCliffLat = measureCornerLatG(0.32);
  const belowCliffLat = measureCornerLatG(0.15);
  assert(
    belowCliffLat < aboveCliffLat * 0.9,
    `타이어 절벽 그립 급감 부족 (0.32=${aboveCliffLat.toFixed(2)}, 0.15=${belowCliffLat.toFixed(2)})`
  );

  // 3) 그래블 이탈 시 tireDirt 누적 및 아스팔트 복귀 후 자연 세척 검증
  const dirtCar = new CarPhysics(imolaSpline);
  dirtCar.setCarStats(team.carStats);
  dirtCar.placeAtTrackS(450, 14, 18, 450); // 트랙 바깥 그래블/잔디 구역
  for (let i = 0; i < 60; i++) {
    dirtCar.step(dt, makeNeutralInput({ throttle: 0.5 }), {});
  }
  const peakDirt = dirtCar.state.tireDirt;
  assert(peakDirt >= 0.35, `이탈 시 타이어 오염 누적 부족: ${peakDirt.toFixed(2)}`);

  dirtCar.placeAtTrackS(imolaSpline.totalLength - 420, 0, 55, 500);
  dirtCar.state.tireDirt = peakDirt;
  for (let i = 0; i < 240; i++) {
    const sample = imolaSpline.getSampleAt(dirtCar.state.splineIndex);
    const desiredYaw = Math.atan2(sample.tangent.x, sample.tangent.z);
    const yawErr = Math.atan2(
      Math.sin(desiredYaw - dirtCar.state.yaw),
      Math.cos(desiredYaw - dirtCar.state.yaw)
    );
    const steer = Math.max(-0.5, Math.min(0.5, -yawErr * 1.5 - dirtCar.state.lateralOffset * 0.04));
    dirtCar.step(dt, makeNeutralInput({ throttle: 0.7, steer }), {});
  }
  assert(
    dirtCar.state.tireDirt < 0.05,
    `아스팔트 주행 후 타이어 오염 세척 부족: ${dirtCar.state.tireDirt.toFixed(2)}`
  );

  // 4) 팀 라디오 무전 발행 및 radio_beep SFX 확인
  const session = new RaceSessionManager(imolaSpline, teamsData.teams);
  session.setupFullRace(team, drv, 'normal', 12, 'medium');
  while (session.phase === 'QUALIFYING' || session.phase === 'QUALI_RESULTS') {
    if (session.phase === 'QUALIFYING') session.skipQualifying();
    if (session.phase === 'QUALI_RESULTS') session.proceedFromQualiResults();
  }
  while (session.phase === 'GRID_LIGHTS') {
    session.step(dt, makeNeutralInput());
  }
  session.player.physics.state.frontWingDamage = 0.24;
  session.step(dt, makeNeutralInput({ throttle: 0.8 }));
  const radioSnap = session.consumeSnapshot();
  assert(
    radioSnap.teamRadio !== null && radioSnap.teamRadio.tone === 'urgent',
    '윙 파손 시 긴급 팀 라디오 무전 미발행'
  );
  assert(
    radioSnap.sfxEvents.some((ev) => ev.type === 'radio_beep'),
    '팀 라디오 수신 비프음(radio_beep) 누락'
  );
});

// 8. 밸런스 패치(윙 +50% · 타이어 마모 +30% · 퀵 레이스 피트스톱 & 최소 1회 의무 피트) 검증
runSuite('밸런스 패치 (윙 +50% · 타이어 +30% · 퀵 레이스 피트 & 의무 피트 규칙)', () => {
  const team = teamsData.teams[0];
  const drv = team.drivers[0];
  const dt = 1 / 60;

  // 1) 프론트윙 내구도 +50% 상향 검증 (단위 충격 1.0 기준 손상량 0.16 / 1.5)
  const dmgCar = new CarPhysics(imolaSpline);
  dmgCar.setCarStats(team.carStats);
  dmgCar.applyImpactDamage(1.0);
  assert(
    Math.abs(dmgCar.state.frontWingDamage - 0.16 / 1.5) < 1e-6,
    `프론트윙 내구도 +50% 미반영: ${dmgCar.state.frontWingDamage.toFixed(4)}`
  );

  // 2) 타이어 마모 속도 +30% 상향 검증
  const wearCar = new CarPhysics(imolaSpline);
  wearCar.setCarStats(team.carStats);
  wearCar.placeAtTrackS(imolaSpline.totalLength - 420, 0, 58, 100);
  for (let i = 0; i < 300; i++) {
    wearCar.step(dt, makeNeutralInput({ throttle: 0.9 }), {
      enableTireWear: true,
      allowTireCliff: true,
      tireWearScale: 1.0,
    });
  }
  const worn = 1.0 - wearCar.state.tireLife;
  assert(worn > 0.0016, `타이어 마모 +30% 상향 부족: ${worn.toFixed(5)}`);

  // 3) 퀵 레이스 피트스톱 작동 및 의무 피트 충족 시 페널티 미부과 검증
  const quickPit = new RaceSessionManager(imolaSpline, teamsData.teams);
  quickPit.setupQuickRace(team, drv, 'normal', 3);
  quickPit.skipQualifying();
  quickPit.startMainRace();
  while (quickPit.phase === 'GRID_LIGHTS') {
    quickPit.step(dt, makeNeutralInput());
  }
  quickPit.player.physics.placeAtTrackS(
    imolaSpline.totalLength - 245,
    getPitEntryLaneLat(imolaSpline, 245),
    30,
    1200
  );
  quickPit.setPlayerNextCompound('hard');
  assert(quickPit.togglePlayerPitRequest(), '퀵 레이스 피트인 요청 실패');
  for (let i = 0; i < 2000; i++) {
    quickPit.step(dt, makeNeutralInput({ throttle: 0.8 }));
    if (quickPit.player.pit.pitStopsCompleted >= 1 && quickPit.player.pit.stage === 'NONE') {
      break;
    }
  }
  assert(
    quickPit.player.pit.pitStopsCompleted === 1 && quickPit.player.physics.state.tireCompound === 'hard',
    '퀵 레이스 피트스톱 및 타이어 교체 실패'
  );
  quickPit.player.physics.placeAtTrackS(
    imolaSpline.totalLength - 20,
    0,
    60,
    imolaSpline.totalLength * 3 - 20
  );
  for (let i = 0; i < 120; i++) {
    quickPit.step(dt, makeNeutralInput({ throttle: 1 }));
    if (quickPit.player.physics.state.finished) break;
  }
  assert(quickPit.player.physics.state.finished, '퀵 레이스 의무 피트 충족 완주 실패');
  assert(
    !quickPit.player.pit.mandatoryPitPenaltyApplied && quickPit.player.physics.state.penaltySeconds === 0,
    `의무 피트 충족 후 불필요한 페널티 부과: +${quickPit.player.physics.state.penaltySeconds}s`
  );

  // 4) 2랩 이상 레이스에서 피트스톱 미실시 완주 시 +25s 의무 피트 페널티 부과 검증
  const noPit = new RaceSessionManager(imolaSpline, teamsData.teams);
  noPit.setupQuickRace(team, drv, 'normal', 2);
  noPit.skipQualifying();
  noPit.startMainRace();
  while (noPit.phase === 'GRID_LIGHTS') {
    noPit.step(dt, makeNeutralInput());
  }
  noPit.player.physics.placeAtTrackS(
    imolaSpline.totalLength - 20,
    0,
    60,
    imolaSpline.totalLength * 2 - 20
  );
  for (let i = 0; i < 120; i++) {
    noPit.step(dt, makeNeutralInput({ throttle: 1 }));
    if (noPit.player.physics.state.finished) break;
  }
  assert(noPit.player.physics.state.finished, '노피트 완주 테스트 실패');
  assert(
    noPit.player.pit.mandatoryPitPenaltyApplied && noPit.player.physics.state.penaltySeconds >= 25,
    `의무 피트 미준수 +25s 페널티 누락: applied=${noPit.player.pit.mandatoryPitPenaltyApplied}, pen=${noPit.player.physics.state.penaltySeconds}`
  );
});

// 9. 팀 피트 전략(Plan A/B) · 1/2 선택 · H/G 수동 오버라이드 · 라디오 오디오 페이로드 검증
runSuite('팀 피트 전략(Plan A/B) · 수동 오버라이드 · 라디오 오디오 설정', () => {
  assert(
    DEFAULT_KEY_BINDINGS.strategy1 === 'Digit1' && DEFAULT_KEY_BINDINGS.strategy2 === 'Digit2',
    '전략 선택 기본 키 매핑(1/2) 누락'
  );
  const vols = loadAudioVolumes();
  assert(
    vols.radioVoice === true && DEFAULT_AUDIO_VOLUMES.radioVoice === true,
    '팀 라디오 음성 기본값(true) 누락'
  );

  const team = teamsData.teams[0];
  const drv = team.drivers[0];
  const dt = 1 / 60;
  const session = new RaceSessionManager(imolaSpline, teamsData.teams);
  session.setupQuickRace(team, drv, 'normal', 5);
  session.skipQualifying();
  session.startMainRace();
  while (session.phase === 'GRID_LIGHTS') {
    session.step(dt, makeNeutralInput());
  }

  // 레이스 시작 1.5초 이상 경과 시 팀 전략 2종 자동 제안 및 음성 텍스트 포함 라디오 이벤트 발행 확인
  let sawRadioText = false;
  for (let i = 0; i < 120; i++) {
    session.step(dt, makeNeutralInput({ throttle: 0.7 }));
    const snap = session.consumeSnapshot();
    for (const ev of snap.sfxEvents) {
      if (ev.type === 'radio_beep' && typeof ev.text === 'string' && ev.text.length > 0) {
        sawRadioText = true;
      }
    }
  }
  const stratSnap = session.consumeSnapshot();
  assert(sawRadioText, '팀 라디오 오디오 이벤트에 음성 텍스트 페이로드 누락');
  assert(
    stratSnap.pitStrategy.options !== null && stratSnap.pitStrategy.options.length === 2,
    '팀 피트 전략 2종 자동 제안 실패'
  );

  // 1번 전략 선택 시 추천 타이어 반영
  assert(session.selectPlayerStrategy(1), '전략 1 선택 실패');
  const chosenOpt = session.consumeSnapshot().pitStrategy.options![0];
  assert(
    session.player.physics.state.tireCompound === 'medium' &&
      session.player.pit.nextCompound === chosenOpt.compound,
    '전략 1 선택 후 추천 타이어 예약 실패'
  );

  // G 키(타이어 수동 변경)로 원하는 타이어('soft')로 덮어쓴 뒤 목표 랩 도달 시 자동 피트인 예약 + 선택 타이어 유지
  session.setPlayerNextCompound('soft');
  session.player.physics.state.lap = chosenOpt.targetLap;
  session.step(dt, makeNeutralInput({ throttle: 0.7 }));
  const autoSnap = session.consumeSnapshot();
  assert(
    autoSnap.player.pit.requested === true &&
      autoSnap.player.pit.nextCompound === 'soft' &&
      autoSnap.pitStrategy.customTireOverride === true,
    '목표 랩 도달 자동 피트인 예약 또는 수동 타이어 오버라이드 유지 실패'
  );

  // H 키(수동 피트 토글) 호출 시 수동 제어 상태 전환 확인
  session.togglePlayerPitRequest();
  const manualSnap = session.consumeSnapshot();
  assert(
    manualSnap.player.pit.requested === false && manualSnap.pitStrategy.manualOverride === true,
    '수동 피트인 통보(H) 오버라이드 상태 전환 실패'
  );
});

// 10. 동적 날씨 · 타이어 5종 물리 · 우천 DRS 차단 · 크로스오버 전략·AI 피트 검증
runSuite('동적 날씨 · 타이어 5종 물리 · 우천 DRS 차단 · 크로스오버 전략·AI 피트', () => {
  const team = teamsData.teams[0];
  const drv = team.drivers[0];
  const dt = 1 / 60;

  // 1) WeatherManager 프리셋별 동작 및 연속 젖음도·건조 검증
  const wm = new WeatherManager();
  wm.reset('dry', 300);
  for (let i = 0; i < 600; i++) wm.step(dt);
  assert(
    wm.getState().condition === 'DRY' && wm.getState().trackWetness === 0,
    '맑음(고정) 프리셋에서 노면 젖음도 0 유지 실패'
  );

  wm.reset('wet', 300);
  assert(
    wm.getState().trackWetness >= 0.65 && wm.getState().drsDisabledByWeather,
    '우천(고정) 프리셋 초기 젖음도 및 DRS 차단 상태 설정 실패'
  );

  wm.reset('dynamic', 240);
  wm.setManualStateForTest('HEAVY_RAIN', 0.1, 0.95);
  for (let i = 0; i < 600; i++) wm.step(dt);
  const afterRainWet = wm.getState().trackWetness;
  assert(afterRainWet > 0.25, `폭우 구간 노면 젖음도 상승 부족: ${afterRainWet.toFixed(3)}`);

  wm.setManualStateForTest('DRY', 0.4, 0);
  for (let i = 0; i < 600; i++) wm.step(dt, true);
  assert(
    wm.getState().trackWetness < 0.4,
    `건조 구간 노면 젖음도 감소 실패: ${wm.getState().trackWetness.toFixed(3)}`
  );

  // 2) 타이어 5종 물리 검증 (젖은 노면 그립 우위·수막현상, 마른 노면 웨트 급속 마모)
  assert(
    TIRE_COMPOUND_SPECS.intermediate.short === 'I' && TIRE_COMPOUND_SPECS.wet.short === 'W',
    '타이어 5종(I/W) 제원 등록 누락'
  );
  const wetSlick = computeWetTireFactors('soft', 0.85, 65);
  const wetInter = computeWetTireFactors('intermediate', 0.85, 65);
  const wetFull = computeWetTireFactors('wet', 0.85, 65);
  assert(
    wetFull.gripMult * TIRE_COMPOUND_SPECS.wet.gripMult >
      wetInter.gripMult * TIRE_COMPOUND_SPECS.intermediate.gripMult &&
      wetInter.gripMult * TIRE_COMPOUND_SPECS.intermediate.gripMult >
        wetSlick.gripMult * TIRE_COMPOUND_SPECS.soft.gripMult,
    '폭우 노면(0.85) 타이어 그립 서열(W > I > S) 불일치'
  );
  assert(wetSlick.aquaplaning > 0.3, `젖은 노면 고속 슬릭 수막현상 미발생: ${wetSlick.aquaplaning}`);

  const wearWetOnDry = new CarPhysics(imolaSpline);
  wearWetOnDry.setCarStats(team.carStats);
  wearWetOnDry.setTireCompound('wet');
  wearWetOnDry.placeAtTrackS(imolaSpline.totalLength - 420, 0, 62, 100);

  const wearMedOnDry = new CarPhysics(imolaSpline);
  wearMedOnDry.setCarStats(team.carStats);
  wearMedOnDry.setTireCompound('medium');
  wearMedOnDry.placeAtTrackS(imolaSpline.totalLength - 420, 0, 62, 100);

  for (let i = 0; i < 300; i++) {
    wearWetOnDry.step(dt, makeNeutralInput({ throttle: 0.9 }), {
      enableTireWear: true,
      trackWetness: 0,
    });
    wearMedOnDry.step(dt, makeNeutralInput({ throttle: 0.9 }), {
      enableTireWear: true,
      trackWetness: 0,
    });
  }
  const wetLost = 1 - wearWetOnDry.state.tireLife;
  const medLost = 1 - wearMedOnDry.state.tireLife;
  assert(
    wetLost > medLost * 2.5,
    `마른 노면에서 WET 타이어 과열 급속 마모 부족: wet=${wetLost.toFixed(5)}, med=${medLost.toFixed(5)}`
  );

  // 3) 우천 노면 DRS 차단 규정 검증
  const drsSession = new RaceSessionManager(imolaSpline, teamsData.teams);
  drsSession.setupQuickRace(team, drv, 'normal', 5, 'dry');
  drsSession.skipQualifying();
  drsSession.startMainRace();
  while (drsSession.phase === 'GRID_LIGHTS') {
    drsSession.step(dt, makeNeutralInput());
  }
  // 모든 AI의 스탠딩 스타트 반응 지연(최대 0.5초) 경과 후 배치해 정지 AI 추돌 방지
  for (let i = 0; i < 36; i++) {
    drsSession.step(dt, makeNeutralInput());
  }

  const total = imolaSpline.totalLength;
  // 다른 AI 차량들이 그리드/DRS 존에서 추돌·옐로우 플래그를 유발하지 않도록 트랙 반대편으로 이동
  for (const r of drsSession.racers) {
    if (!r.isPlayer) {
      r.physics.placeAtTrackS(total * 0.45, 0, 50, total + total * 0.45);
      r.prevTrackT = 0.45;
    }
  }
  // 플레이어를 2랩 DRS 감지선(0.90) 직전, AI 1대를 25m 전방에 배치해 DRS 무장->개방 확인
  drsSession.player.physics.placeAtTrackS(total * 0.895, 0, 72, total + total * 0.895);
  drsSession.player.prevTrackT = 0.895;
  const leadAi = drsSession.racers.find((r) => !r.isPlayer)!;
  leadAi.physics.placeAtTrackS(total * 0.902, -2.2, 70, total + total * 0.902);
  leadAi.prevTrackT = 0.902;

  const drsDriver = new AiDriver(imolaSpline, team, drv, 0);
  let sawDrsOpenDry = false;
  for (let i = 0; i < 360; i++) {
    const aiIn = drsDriver.computeInput(dt, drsSession.player.physics.state, [], 'normal', false, false, 0);
    drsSession.step(dt, makeNeutralInput({ steer: aiIn.steer, throttle: 1.0, brake: aiIn.brake }));
    if (drsSession.player.physics.state.drsActive) {
      sawDrsOpenDry = true;
      break;
    }
  }
  assert(
    sawDrsOpenDry,
    `건조 노면 DRS 존 진입 시 DRS 개방 확인 실패: t=${drsSession.player.physics.state.trackProgressT.toFixed(3)}, lap=${drsSession.player.physics.state.lap}, armed=${drsSession.player.physics.state.drsArmed}, speed=${drsSession.player.physics.state.speedMps.toFixed(1)}`
  );

  drsSession.setWeatherForTest('LIGHT_RAIN', 0.35, 0.45);
  drsSession.step(dt, makeNeutralInput({ throttle: 1.0 }));
  assert(
    !drsSession.player.physics.state.drsActive && !drsSession.player.physics.state.drsArmed,
    '노면 젖음도 0.35 이상에서 DRS 자동 차단 실패'
  );

  // 4) 건조 -> 폭우 전환 시 크로스오버 Plan A/B 제안 및 AI 우천 피트인 예약 검증
  const crossSession = new RaceSessionManager(imolaSpline, teamsData.teams);
  crossSession.setupQuickRace(team, drv, 'normal', 5, 'dry');
  crossSession.skipQualifying();
  crossSession.startMainRace();
  while (crossSession.phase === 'GRID_LIGHTS') {
    crossSession.step(dt, makeNeutralInput());
  }
  for (let i = 0; i < 150; i++) {
    crossSession.step(dt, makeNeutralInput({ throttle: 0.75 }));
  }
  crossSession.consumeSnapshot();

  crossSession.setWeatherForTest('HEAVY_RAIN', 0.72, 0.95);
  let sawWetStrategy = false;
  let sawAiWetPit = false;
  for (let i = 0; i < 60; i++) {
    crossSession.step(dt, makeNeutralInput({ throttle: 0.6 }));
    const snap = crossSession.consumeSnapshot();
    if (
      snap.pitStrategy.triggerReason === 'weather_wet' &&
      snap.pitStrategy.options?.some((o) => o.compound === 'wet' || o.compound === 'intermediate')
    ) {
      sawWetStrategy = true;
    }
    if (
      snap.racers.some(
        (r) =>
          !r.isPlayer &&
          (r.pit.requested || r.pit.stage !== 'NONE') &&
          (r.pit.nextCompound === 'wet' || r.pit.nextCompound === 'intermediate')
      )
    ) {
      sawAiWetPit = true;
    }
  }
  assert(sawWetStrategy, '폭우 전환 시 플레이어 크로스오버(Plan A/B) 전략 제안 실패');
  assert(sawAiWetPit, '폭우 전환 시 AI 우천 타이어 피트인 예약 실패');
});

// 11. 랩 수 비례 타이어 마모 · 내구도 그립 감소 · 퀵 윙 비회복 · 라디오 우선순위 큐 검증
runSuite('랩 수 비례 타이어 마모 · 내구도 그립 감소 · 퀵 윙 비회복 · 라디오 우선순위 큐', () => {
  const team = teamsData.teams[0];
  const drv = team.drivers[0];
  const dt = 1 / 60;

  // 1) 랩 수 감소 비례 마모 배율 & 퀵 레이스 > 풀 레이스 마모 속도 검증
  const fullLong = new RaceSessionManager(imolaSpline, teamsData.teams);
  fullLong.setupFullRace(team, drv, 'normal', 63, 'medium', 'dry');
  const fullShort = new RaceSessionManager(imolaSpline, teamsData.teams);
  fullShort.setupFullRace(team, drv, 'normal', 12, 'medium', 'dry');
  const quickSame = new RaceSessionManager(imolaSpline, teamsData.teams);
  quickSame.setupQuickRace(team, drv, 'normal', 12, 'dry');
  const quick5 = new RaceSessionManager(imolaSpline, teamsData.teams);
  quick5.setupQuickRace(team, drv, 'normal', 5, 'dry');

  assert(
    fullShort.getSessionTireWearScale() > fullLong.getSessionTireWearScale() * 4.5,
    `랩 수 축소 비례 마모 배율 부족: 12L=${fullShort.getSessionTireWearScale()}, 63L=${fullLong.getSessionTireWearScale()}`
  );
  assert(
    quickSame.getSessionTireWearScale() > fullShort.getSessionTireWearScale() * 1.15,
    `동일 랩 수에서 퀵 레이스 마모 배율이 풀 레이스보다 높지 않음: quick=${quickSame.getSessionTireWearScale()}, full=${fullShort.getSessionTireWearScale()}`
  );

  // 실제 주행 시 5랩 퀵 레이스가 63랩 풀 레이스보다 훨씬 빠르게 마모되는지 확인
  fullLong.skipQualifying();
  fullLong.startMainRace();
  while (fullLong.phase === 'GRID_LIGHTS') fullLong.step(dt, makeNeutralInput());
  fullLong.player.physics.placeAtTrackS(imolaSpline.totalLength - 420, 0, 58, 100);

  quick5.skipQualifying();
  quick5.startMainRace();
  while (quick5.phase === 'GRID_LIGHTS') quick5.step(dt, makeNeutralInput());
  quick5.player.physics.placeAtTrackS(imolaSpline.totalLength - 420, 0, 58, 100);

  for (let i = 0; i < 300; i++) {
    fullLong.step(dt, makeNeutralInput({ throttle: 0.9 }));
    quick5.step(dt, makeNeutralInput({ throttle: 0.9 }));
  }
  const fullLongWear = 1 - fullLong.player.physics.state.tireLife;
  const quick5Wear = 1 - quick5.player.physics.state.tireLife;
  assert(
    quick5Wear > fullLongWear * 6,
    `실 주행 5랩 퀵 레이스 마모가 63랩 풀 레이스 대비 충분히 빠르지 않음: quick5=${quick5Wear.toFixed(5)}, full63=${fullLongWear.toFixed(5)}`
  );

  // 2) 타이어 내구도 비례 그립 감소 및 절벽 급감 검증
  assert(computeTireLifeGrip(1.0) === 1.0, '신품 타이어(100%) 그립 배율은 1.0이어야 함');
  assert(
    computeTireLifeGrip(0.65) < 0.92 &&
      computeTireLifeGrip(0.3) <= 0.79 &&
      computeTireLifeGrip(0.15) <= 0.59,
    `타이어 내구도 비례 그립 감소 곡선 불일치: 65%=${computeTireLifeGrip(0.65).toFixed(3)}, 30%=${computeTireLifeGrip(0.3).toFixed(3)}, 15%=${computeTireLifeGrip(0.15).toFixed(3)}`
  );

  // 3) 퀵 레이스 프론트윙 손상 비회복(피트 수리 전까지 유지) 검증
  quick5.player.physics.state.frontWingDamage = 0.2;
  for (let i = 0; i < 300; i++) {
    quick5.step(dt, makeNeutralInput({ throttle: 0.85 }));
  }
  assert(
    quick5.player.physics.state.frontWingDamage >= 0.199,
    `퀵 레이스 프론트윙 손상이 자동 회복됨: ${quick5.player.physics.state.frontWingDamage.toFixed(4)}`
  );

  // 4) 팀 라디오 우선순위 큐(LOW 폐기 · 동급 대기 순차 송출 · CRITICAL 즉시 인터럽트) 검증
  const radioSession = new RaceSessionManager(imolaSpline, teamsData.teams);
  radioSession.setupQuickRace(team, drv, 'normal', 5, 'dry');
  radioSession.skipQualifying();
  radioSession.startMainRace();
  while (radioSession.phase === 'GRID_LIGHTS') radioSession.step(dt, makeNeutralInput());

  // 초기 전략 무전이 끝난 상태(약 8초 경과)까지 진행 후 큐 테스트
  for (let i = 0; i < 480; i++) {
    radioSession.step(dt, makeNeutralInput({ throttle: 0.7 }));
  }
  radioSession.consumeSnapshot();

  // HIGH(3) 송출 중 LOW(1) 주입 -> 무시(폐기), HIGH(3, weather) 주입 -> 대기 후 순차 송출
  radioSession.pushRadioForTest('높은 우선순위 메시지 1', 'warn', 0.6, 3, 'strategy');
  radioSession.pushRadioForTest('비중요 텔레메트리 메시지', 'info', 2.0, 1, 'telemetry');
  radioSession.pushRadioForTest('대기 후 송출될 날씨 메시지', 'warn', 1.2, 3, 'weather');
  assert(
    radioSession.consumeSnapshot().teamRadio?.text === '높은 우선순위 메시지 1',
    '첫 HIGH 무전 유지 실패'
  );

  // 0.6s(TTL) + 0.35s(간격) = 0.95s -> 약 65스텝 후 두 번째 HIGH 무전이 송출되어야 함
  for (let i = 0; i < 70; i++) {
    radioSession.step(dt, makeNeutralInput({ throttle: 0.7 }));
  }
  const queuedSnap = radioSession.consumeSnapshot();
  assert(
    queuedSnap.teamRadio?.text === '대기 후 송출될 날씨 메시지',
    `대기 중인 HIGH 무전 순차 송출 실패: ${queuedSnap.teamRadio?.text ?? 'null'}`
  );

  // 현재 무전이 끝날 때까지 진행한 뒤 LOW가 폐기되었는지 확인
  for (let i = 0; i < 110; i++) {
    radioSession.step(dt, makeNeutralInput({ throttle: 0.7 }));
    const s = radioSession.consumeSnapshot();
    assert(
      s.teamRadio?.text !== '비중요 텔레메트리 메시지',
      'LOW(1) 비중요 메시지가 폐기되지 않고 송출됨'
    );
  }

  // NORMAL(2) 송출 중 CRITICAL(4) 주입 -> 즉시 인터럽트 확인
  radioSession.pushRadioForTest('일반 예보 메시지', 'info', 3.0, 2, 'weather');
  radioSession.pushRadioForTest('긴급 인터럽트 메시지', 'urgent', 3.0, 4, 'damage');
  assert(
    radioSession.consumeSnapshot().teamRadio?.text === '긴급 인터럽트 메시지',
    'CRITICAL(4) 무전의 즉시 인터럽트 실패'
  );
});

// 12. 능동 피트 전략 · 마지막 랩 피트 차단 · 완주 후 관전/종료 · 포디움 전환 검증
runSuite('능동 피트 전략 · 마지막 랩 피트 차단 · 완주 후 관전/종료 · 포디움 전환', () => {
  const team = teamsData.teams[0];
  const drv = team.drivers[0];
  const dt = 1 / 60;

  // 1) 차량 특성 · 포지션 · 기상 예보별 능동 전략 분화 검증
  const baseWeather = {
    preset: 'dynamic' as const,
    condition: 'DRY' as const,
    rainIntensity: 0,
    cloudCover: 0,
    trackWetness: 0,
    drsDisabledByWeather: false,
    forecast: {
      nextCondition: null,
      etaSec: null,
      trend: 'stable' as const,
      upcoming: [],
      outlook: {
        phase: 'steady_dry' as const,
        etaSec: null,
        peakCondition: 'DRY' as const,
        rainDurationSec: null,
        summary: '맑음 지속',
      },
    },
  };
  const saverPlan = computeAdaptivePitStrategy({
    carStats: { topSpeed: 87, acceleration: 88, cornering: 91, braking: 90, tireManagement: 94 },
    weather: baseWeather,
    position: 5,
    totalRacers: 22,
    gapAheadSec: 3.5,
    gapBehindSec: 3.5,
    currentLap: 2,
    raceLaps: 21,
    currentCompound: 'medium',
    tireLife: 0.9,
    frontWingDamage: 0,
    pitStopsCompleted: 0,
    reason: 'initial',
  })!;
  const eaterPlan = computeAdaptivePitStrategy({
    carStats: { topSpeed: 94, acceleration: 94, cornering: 84, braking: 91, tireManagement: 87 },
    weather: baseWeather,
    position: 5,
    totalRacers: 22,
    gapAheadSec: 3.5,
    gapBehindSec: 3.5,
    currentLap: 2,
    raceLaps: 21,
    currentCompound: 'medium',
    tireLife: 0.9,
    frontWingDamage: 0,
    pitStopsCompleted: 0,
    reason: 'initial',
  })!;
  assert(
    saverPlan.options[0].targetLap > eaterPlan.options[0].targetLap,
    `차량 특성(타이어 절약 vs 소모형) 피트 랩 차등 실패: saver=${saverPlan.options[0].targetLap}, eater=${eaterPlan.options[0].targetLap}`
  );

  const frontCover = computeAdaptivePitStrategy({
    carStats: team.carStats,
    weather: baseWeather,
    position: 1,
    totalRacers: 22,
    gapAheadSec: null,
    gapBehindSec: 1.2,
    currentLap: 2,
    raceLaps: 21,
    currentCompound: 'medium',
    tireLife: 0.9,
    frontWingDamage: 0,
    pitStopsCompleted: 0,
    reason: 'position_shift',
  })!;
  const midUndercut = computeAdaptivePitStrategy({
    carStats: team.carStats,
    weather: baseWeather,
    position: 6,
    totalRacers: 22,
    gapAheadSec: 1.1,
    gapBehindSec: 3.8,
    currentLap: 2,
    raceLaps: 21,
    currentCompound: 'medium',
    tireLife: 0.9,
    frontWingDamage: 0,
    pitStopsCompleted: 0,
    reason: 'position_shift',
  })!;
  assert(
    frontCover.contextSummary.includes('방어') && midUndercut.contextSummary.includes('언더컷'),
    `포지션 상황 요약 불일치: front=${frontCover.contextSummary}, mid=${midUndercut.contextSummary}`
  );

  const forecastPlan = computeAdaptivePitStrategy({
    carStats: team.carStats,
    weather: {
      ...baseWeather,
      condition: 'CLOUDY',
      cloudCover: 0.6,
      forecast: {
        nextCondition: 'LIGHT_RAIN',
        etaSec: 25,
        trend: 'worsening',
        upcoming: [{ condition: 'LIGHT_RAIN', etaSec: 25, durationSec: 120 }],
        outlook: {
          phase: 'rain_approaching',
          etaSec: 25,
          peakCondition: 'LIGHT_RAIN',
          rainDurationSec: 120,
          summary: '비 접근 예보',
        },
      },
    },
    position: 4,
    totalRacers: 22,
    gapAheadSec: 2.5,
    gapBehindSec: 2.5,
    currentLap: 5,
    raceLaps: 21,
    currentCompound: 'medium',
    tireLife: 0.8,
    frontWingDamage: 0,
    pitStopsCompleted: 0,
    reason: 'weather_forecast',
  })!;
  assert(
    forecastPlan.options.some((o) => o.compound === 'intermediate'),
    '우천 예보 시 INTER 대기 전략 미제안'
  );

  // 2) 마지막 랩 피트 전략·알림 완전 차단 검증
  assert(
    computeAdaptivePitStrategy({
      carStats: team.carStats,
      weather: baseWeather,
      position: 3,
      totalRacers: 22,
      gapAheadSec: 1.5,
      gapBehindSec: 1.5,
      currentLap: 5,
      raceLaps: 5,
      currentCompound: 'medium',
      tireLife: 0.2,
      frontWingDamage: 0.25,
      pitStopsCompleted: 0,
      reason: 'tire_cliff',
    }) === null,
    '마지막 랩에서 computeAdaptivePitStrategy가 null을 반환하지 않음'
  );

  const lastLapSession = new RaceSessionManager(imolaSpline, teamsData.teams);
  lastLapSession.setupQuickRace(team, drv, 'normal', 5, 'dry');
  lastLapSession.skipQualifying();
  lastLapSession.startMainRace();
  while (lastLapSession.phase === 'GRID_LIGHTS') lastLapSession.step(dt, makeNeutralInput());

  // 5랩(마지막 랩) 진입 직후 타이어 절벽/윙 파손/폭우가 겹쳐도 피트 전략/라디오가 생성되지 않아야 함
  lastLapSession.player.physics.placeAtTrackS(
    imolaSpline.totalLength * 0.25,
    0,
    55,
    imolaSpline.totalLength * 4.25
  );
  lastLapSession.player.physics.state.tireLife = 0.22;
  lastLapSession.player.physics.state.frontWingDamage = 0.26;
  lastLapSession.consumeSnapshot();

  for (let i = 0; i < 60; i++) {
    lastLapSession.step(dt, makeNeutralInput({ throttle: 0.7 }));
  }
  const lastSnap = lastLapSession.consumeSnapshot();
  assert(
    lastSnap.player.physics.state.lap === 5 &&
      lastSnap.pitStrategy.options === null &&
      lastSnap.teamRadio === null,
    `마지막 랩 피트 전략/라디오 차단 실패: lap=${lastSnap.player.physics.state.lap}, strat=${Boolean(lastSnap.pitStrategy.options)}, radio=${lastSnap.teamRadio?.text ?? 'null'}`
  );

  // 3) 완주 후 관전(POST_RACE_SPECTATE) -> 즉시 종료(PODIUM) -> 결과표(RACE_RESULTS) 흐름 검증
  const postSession = new RaceSessionManager(imolaSpline, teamsData.teams);
  postSession.setupQuickRace(team, drv, 'normal', 2, 'dry');
  postSession.skipQualifying();
  postSession.startMainRace();
  while (postSession.phase === 'GRID_LIGHTS') postSession.step(dt, makeNeutralInput());

  postSession.player.physics.placeAtTrackS(
    imolaSpline.totalLength - 20,
    0,
    62,
    imolaSpline.totalLength * 2 - 20
  );
  for (let i = 0; i < 120; i++) {
    postSession.step(dt, makeNeutralInput({ throttle: 1 }));
    if (postSession.phase === 'POST_RACE_SPECTATE') break;
  }
  assert(
    postSession.phase === 'POST_RACE_SPECTATE' && postSession.player.physics.state.finished,
    `플레이어 완주 후 POST_RACE_SPECTATE 진입 실패: phase=${postSession.phase}`
  );

  const aiSample = postSession.racers.find((r) => !r.isPlayer && !r.physics.state.finished)!;
  const distBefore = aiSample.physics.state.cumulativeDistance;
  const specBefore = postSession.consumeSnapshot().spectateRacerId;
  postSession.cycleSpectateTarget(1);
  const specAfter = postSession.consumeSnapshot().spectateRacerId;
  assert(
    specAfter !== null && (postSession.racers.length <= 1 || specAfter !== specBefore),
    '관전 대상 차량 전환 실패'
  );

  for (let i = 0; i < 90; i++) {
    postSession.step(dt, makeNeutralInput());
  }
  assert(
    aiSample.physics.state.cumulativeDistance > distBefore + 5,
    `POST_RACE_SPECTATE 중 미완주 AI 차량 주행 지속 실패: before=${distBefore.toFixed(2)}, after=${aiSample.physics.state.cumulativeDistance.toFixed(2)}`
  );

  postSession.finishRaceToPodium();
  const podSnap = postSession.consumeSnapshot();
  assert(
    postSession.phase === 'PODIUM' &&
      podSnap.podiumEntries.length === 3 &&
      podSnap.sfxEvents.some((e) => e.type === 'podium_fanfare'),
    '포디움 세리머니 전환 및 팡파레 이벤트 발행 실패'
  );

  postSession.openRaceResultsFromPodium();
  assert(postSession.phase === 'RACE_RESULTS', '포디움 -> 최종 순위표 전환 실패');
  postSession.reopenPodiumFromResults();
  assert(postSession.phase === 'PODIUM', '최종 순위표 -> 포디움 재관람 전환 실패');
});

// 13. 피트 수동 진입 · 예약 무시 통과 · 미예약 크루 지연 · 2단계 페널티 QTE · 관전 사운드 포커스 검증
runSuite('피트 수동 진입 · 미예약 지연 · 2단계 페널티 QTE · 관전 사운드 포커스', () => {
  const team = teamsData.teams[0];
  const drv = team.drivers[0];
  const dt = 1 / 60;
  const pitEntryLat = getPitEntryLaneLat(imolaSpline, 245);

  const startQuickRacing = (laps = 3): RaceSessionManager => {
    const s = new RaceSessionManager(imolaSpline, teamsData.teams);
    s.setupQuickRace(team, drv, 'normal', laps, 'dry');
    s.skipQualifying();
    s.startMainRace();
    while (s.phase === 'GRID_LIGHTS') s.step(dt, makeNeutralInput());
    return s;
  };

  // 1) 피트 예약(requested=true) 후 본선 중앙 유지 통과 -> 피트인 미발동 + 예약 자동 해제(Stay Out)
  const stayOutSess = startQuickRacing(3);
  for (const r of stayOutSess.racers) {
    if (!r.isPlayer) {
      r.physics.placeAtTrackS(imolaSpline.totalLength * 0.35, 0, 50, 1800);
    }
  }
  stayOutSess.togglePlayerPitRequest();
  assert(stayOutSess.player.pit.requested, 'Stay Out 테스트 사전 예약 실패');
  stayOutSess.player.physics.placeAtTrackS(imolaSpline.totalLength - 256, 0, 50, 1180);
  for (let i = 0; i < 150; i++) {
    stayOutSess.step(dt, makeNeutralInput({ throttle: 0.9 }));
  }
  assert(
    stayOutSess.player.pit.stage === 'NONE',
    `본선 주행 중 피트 진입 오발동: stage=${stayOutSess.player.pit.stage}`
  );
  assert(
    !stayOutSess.player.pit.requested,
    `피트 입구 본선 통과 후 피트 예약 자동 해제(Stay Out) 실패: s=${(stayOutSess.player.physics.state.trackProgressT * imolaSpline.totalLength).toFixed(1)}, end=${(imolaSpline.totalLength - 185).toFixed(1)}`
  );

  // 2) 피트 예약 후 우측 피트 진입로 이탈 -> 정상 피트스톱(지연=0, QTE 미발동, 트랙 리미트 경고 0)
  const normalPitSess = startQuickRacing(3);
  normalPitSess.togglePlayerPitRequest();
  normalPitSess.setPlayerNextCompound('hard');
  normalPitSess.player.physics.placeAtTrackS(imolaSpline.totalLength - 245, pitEntryLat, 30, 1200);
  const tlBefore = normalPitSess.player.physics.state.trackLimitWarnings;
  normalPitSess.step(dt, makeNeutralInput({ throttle: 0.7 }));
  assert(
    normalPitSess.player.pit.stage === 'ENTERING' &&
      !normalPitSess.player.pit.unscheduled &&
      normalPitSess.player.pit.crewDelaySec === 0,
    `예약 우측 진입 정상 판정 실패: stage=${normalPitSess.player.pit.stage}, unscheduled=${normalPitSess.player.pit.unscheduled}`
  );
  assert(
    normalPitSess.player.physics.state.trackLimitWarnings === tlBefore,
    '피트 진입 램프 주행 중 트랙 리미트 경고 오발동'
  );
  for (let i = 0; i < 600; i++) {
    normalPitSess.step(dt, makeNeutralInput());
    if (normalPitSess.player.pit.stage === 'SERVICING') {
      assert(!normalPitSess.player.pit.qte.active, '정상 예약 무페널티 시 QTE가 활성화되면 안 됨');
      break;
    }
  }

  // 3) 미예약 우측 진입 -> 랜덤 지연 범위[2.5, 6.0] 확인 + 결정론 오버라이드 QTE 시퀀스/타이밍 단축
  const rndUnsched = startQuickRacing(3);
  rndUnsched.player.physics.placeAtTrackS(imolaSpline.totalLength - 245, pitEntryLat, 28, 1200);
  rndUnsched.step(dt, makeNeutralInput());
  assert(
    rndUnsched.player.pit.stage === 'ENTERING' &&
      rndUnsched.player.pit.unscheduled &&
      rndUnsched.player.pit.crewDelaySec >= 2.5 &&
      rndUnsched.player.pit.crewDelaySec <= 6.0,
    `미예약 랜덤 지연 범위 오류: ${rndUnsched.player.pit.crewDelaySec}`
  );

  const unschedSess = startQuickRacing(3);
  unschedSess.setUnscheduledPitDelayOverrideForTest(4.0);
  const fixedSeq: QteDirection[] = ['UP', 'RIGHT', 'DOWN'];
  unschedSess.setPitQteSequenceOverrideForTest(fixedSeq);
  unschedSess.setPlayerNextCompound('soft');
  unschedSess.player.physics.placeAtTrackS(imolaSpline.totalLength - 245, pitEntryLat, 28, 1200);
  unschedSess.step(dt, makeNeutralInput());
  const radioAfterEntry = unschedSess.consumeSnapshot().teamRadio;
  assert(
    radioAfterEntry !== null && radioAfterEntry.tone === 'urgent',
    '미예약 피트 진입 시 긴급 팀 라디오 미발행'
  );

  // STOPPING 동안 crewScramble01 === 0 유지 확인 후 SERVICING 진입
  let enteredServicing = false;
  for (let i = 0; i < 800; i++) {
    unschedSess.step(dt, makeNeutralInput());
    if (unschedSess.player.pit.stage === 'STOPPING') {
      assert(
        unschedSess.player.pit.crewScramble01 === 0,
        '미예약 피트 정차 전 크루가 미리 나와 있으면 안 됨'
      );
    }
    if (unschedSess.player.pit.stage === 'SERVICING') {
      enteredServicing = true;
      break;
    }
  }
  assert(enteredServicing, '미예약 피트 SERVICING 진입 실패');
  assert(
    unschedSess.player.pit.qte.active &&
      unschedSess.player.pit.qte.reason === 'UNSCHEDULED' &&
      unschedSess.player.pit.qte.sequence.length === 3,
    '미예약 QTE 초기화 실패'
  );

  const preBeforeQte = unschedSess.player.pit.preWorkDuration;
  const durBeforeQte = unschedSess.player.pit.serviceDuration;
  // 1단계 시퀀스 3연속 정답 입력
  for (const dir of fixedSeq) {
    unschedSess.step(dt, makeNeutralInput({ qteDirPressed: dir }));
  }
  assert(
    unschedSess.player.pit.qte.seqCompleted &&
      unschedSess.player.pit.qte.stage === 'TIMING' &&
      unschedSess.player.pit.preWorkDuration < preBeforeQte &&
      unschedSess.player.pit.serviceDuration < durBeforeQte - 0.5,
    '미예약 QTE 시퀀스 완료 단축 효과 미적용'
  );

  // 2단계 타이밍 바 퍼펙트 존 진입 시점에 Space/A 입력 -> PERFECT 판정
  let sawPerfect = false;
  for (let i = 0; i < 400; i++) {
    const qte = unschedSess.player.pit.qte;
    const inPerf =
      qte.stage === 'TIMING' &&
      qte.timingCursor01 >= qte.perfectStart01 &&
      qte.timingCursor01 <= qte.perfectEnd01;
    unschedSess.step(dt, makeNeutralInput({ qteActionPressed: inPerf }));
    if (inPerf && unschedSess.player.pit.qte.timingResult === 'PERFECT') {
      sawPerfect = true;
      break;
    }
  }
  assert(sawPerfect, 'QTE 2단계 타이밍 바 PERFECT 판정 실패');

  for (let i = 0; i < 600; i++) {
    unschedSess.step(dt, makeNeutralInput());
    if (unschedSess.player.pit.stage === 'EXITING' || unschedSess.player.pit.stage === 'NONE') break;
  }
  assert(
    unschedSess.player.pit.pitStopsCompleted === 1 &&
      unschedSess.player.physics.state.tireCompound === 'soft',
    '미예약 피트 QTE 완료 후 타이어 교체 실패'
  );

  // 4) 누적 페널티(3s vs 10s) 난이도 상승 + 조기 접촉(EARLY +2s) + 완료 후 페널티 차감 검증
  const lowPenSess = startQuickRacing(3);
  lowPenSess.togglePlayerPitRequest();
  lowPenSess.player.physics.placeAtTrackS(imolaSpline.totalLength - 245, pitEntryLat, 28, 1200);
  lowPenSess.player.physics.state.penaltySeconds = 3;
  while (lowPenSess.player.pit.stage !== 'SERVICING') lowPenSess.step(dt, makeNeutralInput());
  assert(
    lowPenSess.player.pit.qte.difficultyTier === 1 &&
      lowPenSess.player.pit.qte.sequence.length === 3,
    `3초 페널티 QTE 난이도 오류: tier=${lowPenSess.player.pit.qte.difficultyTier}, len=${lowPenSess.player.pit.qte.sequence.length}`
  );

  const highPenSess = startQuickRacing(3);
  highPenSess.togglePlayerPitRequest();
  highPenSess.setPitQteSequenceOverrideForTest(['UP', 'DOWN', 'LEFT', 'RIGHT', 'UP']);
  highPenSess.player.physics.placeAtTrackS(imolaSpline.totalLength - 245, pitEntryLat, 28, 1200);
  highPenSess.player.physics.state.penaltySeconds = 10;
  while (highPenSess.player.pit.stage !== 'SERVICING') highPenSess.step(dt, makeNeutralInput());
  assert(
    highPenSess.player.pit.qte.difficultyTier === 3 &&
      highPenSess.player.pit.qte.sequence.length === 5 &&
      highPenSess.player.pit.servedPenaltySec === 10,
    `10초 페널티 QTE Lv.3 스케일링 오류: tier=${highPenSess.player.pit.qte.difficultyTier}`
  );

  // 시퀀스 완료 후 즉시 조기 입력(EARLY) -> +2.0s FIA 조기 접촉 위반 추가 확인
  for (const dir of ['UP', 'DOWN', 'LEFT', 'RIGHT', 'UP'] as QteDirection[]) {
    highPenSess.step(dt, makeNeutralInput({ qteDirPressed: dir }));
  }
  const preBeforeEarly = highPenSess.player.pit.preWorkDuration;
  highPenSess.step(dt, makeNeutralInput({ qteActionPressed: true }));
  assert(
    highPenSess.player.pit.qte.timingResult === 'EARLY' &&
      highPenSess.player.pit.preWorkDuration >= preBeforeEarly + 1.9,
    `조기 접촉 위반(EARLY) +2.0s 지연 미적용: result=${highPenSess.player.pit.qte.timingResult}`
  );

  for (let i = 0; i < 1200; i++) {
    highPenSess.step(dt, makeNeutralInput());
    if (highPenSess.player.pit.penaltyApplied) break;
  }
  assert(
    highPenSess.player.pit.penaltyApplied && highPenSess.player.physics.state.penaltySeconds === 0,
    `피트 정차 페널티 차감 실패: rem=${highPenSess.player.physics.state.penaltySeconds}`
  );

  // 5) 관전(POST_RACE_SPECTATE) 중 관전 대상 AI의 피트 휠건 이산 사운드 포커스 검증
  const specSfx = startQuickRacing(2);
  const targetAi = specSfx.racers.find((r) => !r.isPlayer)!;
  targetAi.physics.placeAtTrackS(imolaSpline.totalLength - 245, pitEntryLat, 28, 1200);
  targetAi.pit.requested = true;
  targetAi.pit.nextCompound = 'hard';
  specSfx.player.physics.placeAtTrackS(
    imolaSpline.totalLength - 20,
    0,
    62,
    imolaSpline.totalLength * 2 - 20
  );
  for (let i = 0; i < 100; i++) {
    specSfx.step(dt, makeNeutralInput({ throttle: 1 }));
    if (specSfx.phase === 'POST_RACE_SPECTATE') break;
  }
  assert(specSfx.phase === 'POST_RACE_SPECTATE', '관전 사운드 테스트 진입 실패');
  // 관전 대상을 targetAi로 맞춤
  for (let c = 0; c < specSfx.racers.length; c++) {
    if (specSfx.consumeSnapshot().spectateRacerId === targetAi.id) break;
    specSfx.cycleSpectateTarget(1);
  }
  assert(specSfx.consumeSnapshot().spectateRacerId === targetAi.id, '관전 타겟 지정 실패');
  let heardSpecWheelGun = false;
  for (let i = 0; i < 900; i++) {
    specSfx.step(dt, makeNeutralInput());
    const snap = specSfx.consumeSnapshot();
    if (snap.sfxEvents.some((e) => e.type === 'wheel_gun')) {
      heardSpecWheelGun = true;
      break;
    }
  }
  assert(heardSpecWheelGun, '관전 대상 AI 차량의 피트 휠건 효과음이 포커싱되지 않음');
});

// 14. 예측형 기상 피트 전략 · 중기 전망 · 강도 변화 선제 대응 검증
runSuite('예측형 기상 피트 전략 · 중기 전망 · 강도 변화 선제 대응', () => {
  const team = teamsData.teams[0];
  const drv = team.drivers[0];
  const dt = 1 / 60;

  // 1) 맑음 -> 흐림 -> 약한 비 2단계 예보 시 DRY 구간부터 rain_approaching 포착 및 강우 랩 원스톱 제안
  const wm = new WeatherManager();
  wm.setManualForecastForTest('DRY', 0, [
    { condition: 'CLOUDY', afterSec: 30, durationSec: 40 },
    { condition: 'LIGHT_RAIN', afterSec: 70, durationSec: 140 },
  ]);
  const wDryToRain = wm.getState();
  assert(
    wDryToRain.forecast.outlook.phase === 'rain_approaching' &&
      wDryToRain.forecast.outlook.etaSec === 70,
    `다단계(맑음->흐림->비) 중기 전망 포착 실패: phase=${wDryToRain.forecast.outlook.phase}, eta=${wDryToRain.forecast.outlook.etaSec}`
  );
  const preRainPlan = computeAdaptivePitStrategy({
    carStats: team.carStats,
    weather: wDryToRain,
    position: 5,
    totalRacers: 22,
    gapAheadSec: 2.5,
    gapBehindSec: 2.5,
    currentLap: 3,
    raceLaps: 15,
    currentCompound: 'medium',
    tireLife: 0.85,
    frontWingDamage: 0,
    pitStopsCompleted: 0,
    reason: 'weather_forecast',
    estLapSec: 70,
  })!;
  assert(
    preRainPlan.options[0].compound === 'intermediate' && preRainPlan.options[0].targetLap === 4,
    `강우 도달 예상 랩(L4) 원스톱 전략 계산 실패: lap=${preRainPlan.options[0].targetLap}, comp=${preRainPlan.options[0].compound}`
  );

  // 2) 약한 비 -> 폭우 악화 예보 시 WET 선제 대응 제안
  wm.setManualForecastForTest('LIGHT_RAIN', 0.42, [
    { condition: 'HEAVY_RAIN', afterSec: 30, durationSec: 150 },
  ]);
  const wIntensify = wm.getState();
  assert(
    wIntensify.forecast.outlook.phase === 'intensifying_heavy',
    `폭우 악화 전망 인식 실패: ${wIntensify.forecast.outlook.phase}`
  );
  const heavyPlan = computeAdaptivePitStrategy({
    carStats: team.carStats,
    weather: wIntensify,
    position: 6,
    totalRacers: 22,
    gapAheadSec: 2.0,
    gapBehindSec: 3.0,
    currentLap: 4,
    raceLaps: 15,
    currentCompound: 'intermediate',
    tireLife: 0.82,
    frontWingDamage: 0,
    pitStopsCompleted: 0,
    reason: 'weather_worsening',
    estLapSec: 78,
  })!;
  assert(
    heavyPlan.options[0].compound === 'wet',
    `폭우 악화 예보 시 WET 선제 전략 미제안: ${heavyPlan.options[0].compound}`
  );

  // 3) 폭우 -> 곧 그침 예보 시 무작정 WET 대신 슬릭 직행(버티기) 전략 제안
  wm.setManualForecastForTest('HEAVY_RAIN', 0.72, [
    { condition: 'DRY', afterSec: 25, durationSec: 200 },
  ]);
  const wDrying = wm.getState();
  assert(
    wDrying.forecast.outlook.phase === 'drying_soon',
    `곧 건조 전망 인식 실패: ${wDrying.forecast.outlook.phase}`
  );
  const dryingPlan = computeAdaptivePitStrategy({
    carStats: team.carStats,
    weather: wDrying,
    position: 4,
    totalRacers: 22,
    gapAheadSec: 2.0,
    gapBehindSec: 2.0,
    currentLap: 6,
    raceLaps: 15,
    currentCompound: 'wet',
    tireLife: 0.75,
    frontWingDamage: 0,
    pitStopsCompleted: 0,
    reason: 'weather_easing',
    estLapSec: 80,
  })!;
  assert(
    dryingPlan.options[0].compound === 'soft' ||
      dryingPlan.options[0].compound === 'medium' ||
      dryingPlan.options[0].compound === 'hard',
    `곧 비 그침 예보 시 슬릭 직행 전략 미제안: ${dryingPlan.options[0].compound}`
  );

  // 4) 긴급 피트(wing_damage) + 강우 임박 시 INTER 선제 옵션 반영
  wm.setManualForecastForTest('CLOUDY', 0.05, [
    { condition: 'LIGHT_RAIN', afterSec: 35, durationSec: 120 },
  ]);
  const dmgRainPlan = computeAdaptivePitStrategy({
    carStats: team.carStats,
    weather: wm.getState(),
    position: 7,
    totalRacers: 22,
    gapAheadSec: 2.0,
    gapBehindSec: 2.0,
    currentLap: 4,
    raceLaps: 15,
    currentCompound: 'medium',
    tireLife: 0.8,
    frontWingDamage: 0.25,
    pitStopsCompleted: 0,
    reason: 'wing_damage',
    estLapSec: 80,
  })!;
  assert(
    dmgRainPlan.options.some((o) => o.compound === 'intermediate'),
    '윙 파손 긴급 피트 시 임박한 강우 예보(INTER 선제) 미반영'
  );

  // 5) 기존 PLAN A 선택 상태에서 급격한 기상 예보 전환 시 전략 자동 재제안 확인
  const reevalSess = new RaceSessionManager(imolaSpline, teamsData.teams);
  reevalSess.setupQuickRace(team, drv, 'normal', 10, 'dry');
  reevalSess.skipQualifying();
  reevalSess.startMainRace();
  while (reevalSess.phase === 'GRID_LIGHTS') reevalSess.step(dt, makeNeutralInput());

  // 초기 전략 제안 유도
  for (let i = 0; i < 120; i++) {
    reevalSess.step(dt, makeNeutralInput({ throttle: 0.7 }));
  }
  assert(reevalSess.consumeSnapshot().pitStrategy.options !== null, '초기 전략 제안 실패');
  assert(reevalSess.selectPlayerStrategy(1), '초기 PLAN A 선택 실패');
  assert(reevalSess.consumeSnapshot().pitStrategy.selectedId === 1, 'PLAN A 선택 반영 실패');

  // 35초 뒤 폭우 예보 투입 -> 기존 선택이 해제되고 폭우 선제 전략으로 재제안되어야 함
  reevalSess.setWeatherForecastForTest('LIGHT_RAIN', 0.35, [
    { condition: 'HEAVY_RAIN', afterSec: 35, durationSec: 160 },
  ]);
  for (let i = 0; i < 10; i++) {
    reevalSess.step(dt, makeNeutralInput({ throttle: 0.6 }));
  }
  const reSnap = reevalSess.consumeSnapshot();
  assert(
    reSnap.pitStrategy.selectedId === null &&
      reSnap.pitStrategy.triggerReason === 'weather_worsening' &&
      Boolean(reSnap.pitStrategy.options?.some((o) => o.compound === 'wet')),
    `기존 PLAN 선택 중 기상 예보 급변 시 재제안 실패: selected=${reSnap.pitStrategy.selectedId}, reason=${reSnap.pitStrategy.triggerReason}`
  );
});

// 15. 풀 레이스 시간제 퀄리파잉 · 주말 타이어 할당제 · 개러지 출차/복귀 검증
runSuite('풀 레이스 시간제 퀄리파잉 · 주말 타이어 할당제 · 개러지 출차/복귀', () => {
  const team = teamsData.teams[0];
  const drv = team.drivers[0];
  const dt = 1 / 60;
  const pitEntryLat = getPitEntryLaneLat(imolaSpline, 245);

  // 1) TireInventory 14세트 할당 및 중고 내구도 보존 검증
  const inv = new TireInventory();
  assert(inv.getSets().length === 14, `주말 타이어 총 수량 오류: ${inv.getSets().length}`);
  const sum0 = inv.getCompoundSummaries();
  assert(
    sum0.soft.total === 5 &&
      sum0.medium.total === 3 &&
      sum0.hard.total === 2 &&
      sum0.intermediate.total === 2 &&
      sum0.wet.total === 2,
    '컴파운드별 타이어 할당량 불일치'
  );
  inv.equipSet('soft-1', true);
  inv.syncFittedLife(0.76, true);
  const s1After = inv.getSets().find((s) => s.id === 'soft-1')!;
  assert(
    s1After.used && Math.abs(s1After.life - 0.76) < 1e-6 && s1After.lapsRun === 1,
    '중고 타이어 반납 수명/주행 랩 보존 실패'
  );
  const nextSoft = inv.equipBestAvailable('soft', true, true)!;
  assert(nextSoft.id === 'soft-2' && nextSoft.life === 1.0, '새 타이어 우선 장착 실패');

  // 2) FULL_RACE 진입 시 시간제 퀄리파잉 + 개러지 대기 + 타이어 선택 반영
  const full = new RaceSessionManager(imolaSpline, teamsData.teams);
  full.setupFullRace(team, drv, 'normal', 12, 'medium', 'dry');
  const snap0 = full.consumeSnapshot();
  assert(
    full.phase === 'QUALIFYING' &&
      snap0.qualiState.mode === 'TIMED' &&
      snap0.qualiState.subPhase === 'GARAGE' &&
      snap0.weekendTires.length === 14,
    `풀 레이스 시간제 퀄리파잉 개러지 초기 진입 실패: mode=${snap0.qualiState.mode}, sub=${snap0.qualiState.subPhase}`
  );
  assert(full.selectPlayerQualiTireSet('medium-1'), '개러지 타이어 세트 변경 실패');
  assert(
    full.player.physics.state.tireCompound === 'medium',
    `개러지 타이어 장착 즉시 반영 실패: ${full.player.physics.state.tireCompound}`
  );
  // 플레이어와 같은 팀 동료 AI 차량이 개러지 내부에서 서로 다른 베이에 분리 배치되는지 검증
  const teammate = full.racers.find((r) => !r.isPlayer && r.team.id === team.id)!;
  const garagePairDist = Math.hypot(
    full.player.physics.state.x - teammate.physics.state.x,
    full.player.physics.state.z - teammate.physics.state.z
  );
  assert(
    garagePairDist >= 4.0 && full.player.garageBaySlot !== teammate.garageBaySlot,
    `개러지 내부 플레이어-동료 차량 겹침 오류: dist=${garagePairDist.toFixed(2)}, slots=${full.player.garageBaySlot}/${teammate.garageBaySlot}`
  );

  // 3) x15 배속 대기 시 타이머 가속, 트랙 진화 상승, AI 실시간 랩타임 갱신 확인
  const timeBefore = full.consumeSnapshot().qualiState.timeRemainingSec;
  const evoBefore = full.consumeSnapshot().qualiState.trackEvolution01;
  full.setQualiTimeScale(15);
  for (let i = 0; i < 480; i++) {
    full.step(dt, makeNeutralInput());
  }
  const snapFast = full.consumeSnapshot();
  const aiTimedCount = snapFast.racers.filter((r) => !r.isPlayer && r.qualiTimeSec !== null).length;
  assert(
    snapFast.qualiState.timeRemainingSec < timeBefore - 100 &&
      snapFast.qualiState.trackEvolution01 > evoBefore &&
      aiTimedCount >= 1,
    `개러지 배속/트랙진화/AI 실시간 랩타임 갱신 실패: rem=${snapFast.qualiState.timeRemainingSec.toFixed(1)}, aiTimed=${aiTimedCount}`
  );

  // 4) 개러지 -> 피트 직접 출차(PIT_OUT -> ON_TRACK OUT_LAP -> FLYING_LAP -> 기록 확정)
  assert(full.launchPlayerFromGarage(), '개러지 피트 출차 시작 실패');
  assert(full.consumeSnapshot().qualiState.subPhase === 'PIT_OUT', 'PIT_OUT 전이 실패');
  let prevExitX = full.player.physics.state.x;
  let prevExitZ = full.player.physics.state.z;
  let prevExitYaw = full.player.physics.state.yaw;
  let maxStepYawJump = 0;
  let minHeadingAlign = 1;
  let sawMidExitProgress = false;
  for (let i = 0; i < 1200; i++) {
    full.step(dt, makeNeutralInput());
    const stepSnap = full.consumeSnapshot();
    const q = stepSnap.qualiState;
    if (q.subPhase === 'PIT_OUT') {
      if (q.garageExitProgress > 0.1 && q.garageExitProgress < 0.95) {
        sawMidExitProgress = true;
      }
      const st = full.player.physics.state;
      const yawStep = Math.abs(
        Math.atan2(Math.sin(st.yaw - prevExitYaw), Math.cos(st.yaw - prevExitYaw))
      );
      maxStepYawJump = Math.max(maxStepYawJump, yawStep);
      const dx = st.x - prevExitX;
      const dz = st.z - prevExitZ;
      if (Math.hypot(dx, dz) > 0.03 && q.garageExitProgress < 1) {
        const moveYaw = Math.atan2(dx, dz);
        const align = Math.cos(st.yaw - moveYaw);
        minHeadingAlign = Math.min(minHeadingAlign, align);
      }
      prevExitX = st.x;
      prevExitZ = st.z;
      prevExitYaw = st.yaw;
    }
    if (q.subPhase === 'ON_TRACK') break;
  }
  assert(
    sawMidExitProgress &&
      maxStepYawJump < 0.12 &&
      minHeadingAlign > 0.94 &&
      full.consumeSnapshot().qualiState.garageExitProgress === 1,
    `개러지 출차 궤적 연속성/진행도 오류: mid=${sawMidExitProgress}, yawJump=${maxStepYawJump.toFixed(4)}, align=${minHeadingAlign.toFixed(4)}`
  );
  assert(
    full.consumeSnapshot().qualiState.subPhase === 'ON_TRACK' &&
      full.consumeSnapshot().qualiState.runStage === 'OUT_LAP',
    `피트 출차 완료 후 OUT_LAP 전환 실패: sub=${full.consumeSnapshot().qualiState.subPhase}`
  );

  // 아웃랩 -> S/F 통과(1차) -> FLYING_LAP 시작
  full.player.physics.placeAtTrackS(imolaSpline.totalLength - 20, 0, 62, imolaSpline.totalLength - 20);
  full.player.physics.state.currentLapTime = 78;
  for (let i = 0; i < 60; i++) {
    full.step(dt, makeNeutralInput({ throttle: 1 }));
    if (full.consumeSnapshot().qualiState.runStage === 'FLYING_LAP') break;
  }
  assert(
    full.consumeSnapshot().qualiState.runStage === 'FLYING_LAP' &&
      full.player.qualiTimeSec === null,
    '아웃랩 통과 후 어택 랩(FLYING_LAP) 전환 실패'
  );

  // 어택 랩 -> S/F 통과(2차) -> 퀄리파잉 랩타임 기록 확정 + 타이어 마모/중고 반영
  full.player.physics.placeAtTrackS(imolaSpline.totalLength - 20, 0, 65, imolaSpline.totalLength * 2 - 20);
  full.player.physics.state.currentLapTime = 77.4;
  full.player.physics.state.tireLife = 0.88;
  for (let i = 0; i < 60; i++) {
    full.step(dt, makeNeutralInput({ throttle: 1 }));
    if (full.player.qualiTimeSec !== null) break;
  }
  assert(
    full.player.qualiTimeSec !== null && full.player.qualiTimeSec > 70,
    `어택 랩 완주 퀄리파잉 랩타임 등록 실패: ${full.player.qualiTimeSec}`
  );

  // 5) ON_TRACK 중 우측 피트 진입로 진입 -> PIT_IN -> GARAGE 복귀 및 수명 보존
  full.player.physics.placeAtTrackS(
    imolaSpline.totalLength - 245,
    pitEntryLat,
    30,
    imolaSpline.totalLength * 2 - 245
  );
  full.player.physics.state.tireLife = 0.86;
  full.step(dt, makeNeutralInput());
  assert(
    full.consumeSnapshot().qualiState.subPhase === 'PIT_IN',
    `피트 진입 시 PIT_IN 전환 실패: ${full.consumeSnapshot().qualiState.subPhase}`
  );
  for (let i = 0; i < 1200; i++) {
    full.step(dt, makeNeutralInput());
    if (full.consumeSnapshot().qualiState.subPhase === 'GARAGE') break;
  }
  const backSnap = full.consumeSnapshot();
  const fittedBack = backSnap.weekendTires.find((s) => s.id === 'medium-1')!;
  assert(
    backSnap.qualiState.subPhase === 'GARAGE' && fittedBack.used && fittedBack.life < 0.92,
    `개러지 복귀 및 중고 타이어 수명 보존 실패: sub=${backSnap.qualiState.subPhase}, life=${fittedBack.life}`
  );

  // 6) 본 레이스 진입 후 주말 타이어 인벤토리 소비 검증 (HARD 2세트 모두 소진 시 잔여 0)
  full.skipQualifying();
  full.proceedFromQualiResults();
  while (full.phase === 'GRID_LIGHTS') full.step(dt, makeNeutralInput());

  // 1차 피트: HARD-1 장착
  full.setPlayerNextCompound('hard');
  full.togglePlayerPitRequest();
  full.player.physics.placeAtTrackS(imolaSpline.totalLength - 245, pitEntryLat, 28, 1200);
  for (let i = 0; i < 1200; i++) {
    full.step(dt, makeNeutralInput());
    if (full.player.pit.pitStopsCompleted === 1 && full.player.pit.stage === 'NONE') break;
  }
  // 2차 피트: hard-1을 28%까지 소모한 뒤 HARD-2 장착 -> 이후 피트용 HARD 여분은 0이어야 함
  full.setPlayerNextCompound('hard');
  full.togglePlayerPitRequest();
  full.player.physics.placeAtTrackS(imolaSpline.totalLength - 245, pitEntryLat, 28, 2200);
  full.player.physics.state.tireLife = 0.28;
  for (let i = 0; i < 1200; i++) {
    full.step(dt, makeNeutralInput());
    if (full.player.pit.pitStopsCompleted === 2 && full.player.pit.stage === 'NONE') break;
  }
  const raceTireSum = full.consumeSnapshot().weekendTireSummary!;
  assert(
    raceTireSum.hard.availableForPit === 0,
    `HARD 2세트 소진 후 피트 잔여 수량 오류: ${raceTireSum.hard.availableForPit}`
  );
});

if (failed > 0) {
  console.error(`\n총 ${failed}개 테스트 스위트 실패`);
  process.exitCode = 1;
} else {
  console.log('\n모든 시뮬레이션 회귀 테스트 통과 (15/15 PASS)');
}
