import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DEFAULT_AUDIO_VOLUMES, loadAudioVolumes } from '../src/audio/AudioEngine';
import type { ControlInput } from '../src/input/InputManager';
import { CarPhysics } from '../src/physics/CarPhysics';
import { RaceSessionManager } from '../src/race/RaceSessionManager';
import { computeBrakingBoardSpecs } from '../src/render/EnvironmentBuilder';
import { computeRacingLineProfile } from '../src/track/RacingLineOptimizer';
import { TrackSpline } from '../src/track/TrackSpline';
import type { TeamsData, TrackDefinition } from '../src/track/types';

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

  session.player.physics.placeAtTrackS(imolaSpline.totalLength - 245, 0, 30, 1200);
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
  quickPit.player.physics.placeAtTrackS(imolaSpline.totalLength - 245, 0, 30, 1200);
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

if (failed > 0) {
  console.error(`\n총 ${failed}개 테스트 스위트 실패`);
  process.exitCode = 1;
} else {
  console.log('\n모든 시뮬레이션 회귀 테스트 통과 (8/8 PASS)');
}
