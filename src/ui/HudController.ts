import {
  DEFAULT_AUDIO_VOLUMES,
  type AudioVolumeSettings,
} from '../audio/AudioEngine';
import {
  DEFAULT_DRIVING_ASSIST,
  DRIVING_ASSIST_DESCRIPTIONS,
  saveDrivingAssist,
  type DrivingAssistLevel,
} from '../input/DrivingAssistConfig';
import {
  DEFAULT_GAMEPAD_SETTINGS,
  GAMEPAD_ACTION_LABELS,
  GAMEPAD_ACTION_ORDER,
  cloneGamepadSettings,
  findActiveGamepad,
  formatGamepadButton,
  formatTriggerSource,
  saveGamepadSettings,
  type GamepadButtonAction,
  type GamepadSettings,
  type GamepadTriggerSource,
} from '../input/GamepadConfig';
import type { GamepadLiveTelemetry, TriggerCaptureBaseline } from '../input/InputManager';
import {
  DEFAULT_KEY_BINDINGS,
  KEY_ACTION_LABELS,
  KEY_ACTION_ORDER,
  formatKeyCode,
  saveKeyBindings,
  type KeyAction,
  type KeyBindings,
} from '../input/KeyBindings';
import type { NetRole, RestartVoteState } from '../net/Protocol';
import {
  TIRE_COMPOUND_SPECS,
  TIRE_TEMP_WINDOWS,
  type TireCompound,
} from '../physics/CarPhysics';
import type {
  PracticeLapRecord,
  RaceRacer,
  SectorStatus,
  SessionPhase,
  SessionSnapshot,
  WeatherCondition,
  WeatherState,
} from '../race/RaceSessionManager';
import type { CameraMode } from '../render/CameraController';
import { TrackSpline } from '../track/TrackSpline';
import type { SurfaceType } from '../track/types';

function formatTime(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  const ms = Math.floor((seconds % 1) * 1000);
  return `${mins}:${secs.toString().padStart(2, '0')}.${ms.toString().padStart(3, '0')}`;
}

function formatSector(seconds: number | null): string {
  if (seconds === null) return '--.--';
  return seconds.toFixed(2);
}

function formatDelta(deltaSec: number): string {
  if (Math.abs(deltaSec) < 0.0005) return '±0.000';
  const sign = deltaSec < 0 ? '-' : '+';
  return `${sign}${Math.abs(deltaSec).toFixed(3)}`;
}

const SURFACE_LABEL: Record<SurfaceType, { text: string; cls: string }> = {
  asphalt: { text: 'ASPHALT', cls: 'surface-asphalt' },
  kerb: { text: 'KERB', cls: 'surface-kerb' },
  grass: { text: 'GRASS', cls: 'surface-grass' },
  gravel: { text: 'GRAVEL', cls: 'surface-gravel' },
};

const WEATHER_LABELS: Record<WeatherCondition, { text: string; short: string; cls: string }> = {
  DRY: { text: '☀ 맑음', short: '맑음', cls: 'dry' },
  CLOUDY: { text: '☁ 흐림', short: '흐림', cls: 'cloudy' },
  LIGHT_RAIN: { text: '🌦 약한 비', short: '비', cls: 'light-rain' },
  HEAVY_RAIN: { text: '⛈ 폭우', short: '폭우', cls: 'heavy-rain' },
};

function lerpRgbHex(
  a: [number, number, number],
  b: [number, number, number],
  t: number
): string {
  const u = Math.max(0, Math.min(1, t));
  const r = Math.round(a[0] + (b[0] - a[0]) * u);
  const g = Math.round(a[1] + (b[1] - a[1]) * u);
  const bl = Math.round(a[2] + (b[2] - a[2]) * u);
  return `rgb(${r}, ${g}, ${bl})`;
}

/** 타이어 온도(°C)와 컴파운드 적정 창에 따른 연속 열화상 색상 계산 */
function getTireThermalColor(temp: number, compound: TireCompound): string {
  const win = TIRE_TEMP_WINDOWS[compound];
  const blue: [number, number, number] = [56, 189, 248];
  const green: [number, number, number] = [34, 197, 94];
  const amber: [number, number, number] = [245, 158, 11];
  const red: [number, number, number] = [239, 68, 68];
  if (temp < win.minOpt) {
    const t = Math.max(0, Math.min(1, (temp - (win.minOpt - 35)) / 35));
    return lerpRgbHex(blue, green, t);
  }
  if (temp <= win.maxOpt) {
    return 'rgb(34, 197, 94)';
  }
  if (temp < win.overheat) {
    return lerpRgbHex(green, amber, (temp - win.maxOpt) / Math.max(1, win.overheat - win.maxOpt));
  }
  return lerpRgbHex(amber, red, (temp - win.overheat) / 14);
}

/** 브레이크 디스크 온도(°C)에 따른 발열 색상 계산 */
function getBrakeThermalColor(temp: number): string {
  if (temp < 300) return '#64748b';
  if (temp < 620) return lerpRgbHex([100, 116, 139], [245, 158, 11], (temp - 300) / 320);
  if (temp < 820) return lerpRgbHex([245, 158, 11], [239, 68, 68], (temp - 620) / 200);
  return '#ff3b30';
}

/** 파워유닛 온도(°C)에 따른 열화상 색상 계산 */
function getEngineThermalColor(temp: number): string {
  if (temp < 107) return lerpRgbHex([56, 189, 248], [34, 197, 94], (temp - 80) / 27);
  if (temp < 118) return lerpRgbHex([34, 197, 94], [245, 158, 11], (temp - 107) / 11);
  return lerpRgbHex([245, 158, 11], [239, 68, 68], (temp - 118) / 8);
}

function formatWeatherBadge(weather: WeatherState): { label: string; cls: string } {
  const meta = WEATHER_LABELS[weather.condition];
  const wetPct = Math.round(weather.trackWetness * 100);
  const trkTemp = Math.round(weather.trackTempC);
  let label = `${meta.text} · ${wetPct}% · ${trkTemp}°C`;
  const outlook = weather.forecast.outlook;
  if (
    outlook &&
    outlook.phase !== 'steady_dry' &&
    outlook.phase !== 'steady_wet' &&
    outlook.etaSec !== null &&
    outlook.etaSec <= 120
  ) {
    label += ` (${Math.max(1, Math.ceil(outlook.etaSec))}s 후 ${outlook.summary.replace(' 예보', '')})`;
  } else if (
    weather.forecast.nextCondition &&
    weather.forecast.etaSec !== null &&
    weather.forecast.etaSec <= 45
  ) {
    const nextShort = WEATHER_LABELS[weather.forecast.nextCondition].short;
    label += ` (${Math.max(1, Math.ceil(weather.forecast.etaSec))}s 후 ${nextShort})`;
  }
  return { label, cls: meta.cls };
}

export interface HudCallbacks {
  onToggleCamera: () => void;
  onToggleLine: () => void;
  onToggleGearMode: () => void;
  onToggleMute: () => void;
  onReset: () => void;
  onRestartSession: () => void;
  onReturnToLobby: () => void;
  onSkipQualifying: () => void;
  onVoteRestart: (vote: 'propose' | 'yes' | 'no') => void;
  onStartMainRace: () => void;
  onReplayQuickRace: () => void;
  onTogglePitRequest: () => void;
  onSelectNextPitCompound: (compound: TireCompound) => void;
  onSelectPitStrategy: (choice: 1 | 2) => void;
  onSpectateCycle: (dir: -1 | 1) => void;
  onFinishToPodium: () => void;
  onOpenResultsFromPodium: () => void;
  onReopenPodium: () => void;
  onQualiSelectTireSet: (setId: string) => void;
  onQualiSetTimeScale: (scale: 1 | 5 | 15) => void;
  onQualiLaunchFromGarage: () => void;
  onBindingsChanged: (bindings: KeyBindings) => void;
  onGamepadSettingsChanged: (settings: GamepadSettings) => void;
  onDrivingAssistChanged: (level: DrivingAssistLevel) => void;
  onAudioVolumesChanged: (volumes: AudioVolumeSettings) => void;
  onTestAudio: () => void;
  onTestRadioAudio: () => void;
  onTestRumble: () => void;
  onPauseStateChanged: (paused: boolean) => void;
  isSettingsShortcutAllowed: () => boolean;
}

export class HudController {
  private readonly hudRoot = document.getElementById('hud')!;
  private readonly hudTopLeftEl = this.hudRoot.querySelector('.hud-top-left') as HTMLElement;
  private readonly hudTopRightEl = this.hudRoot.querySelector('.hud-top-right') as HTMLElement;
  private readonly hudBottomCenterEl = this.hudRoot.querySelector('.hud-bottom-center') as HTMLElement;
  private readonly lapEl = document.getElementById('hud-lap')!;
  private readonly currentLapEl = document.getElementById('hud-current-lap')!;
  private readonly hudLapInvalidEl = document.getElementById('hud-lap-invalid')!;
  private readonly deltaEl = document.getElementById('hud-delta')!;
  private readonly bestLapEl = document.getElementById('hud-best-lap')!;
  private readonly lastLapEl = document.getElementById('hud-last-lap')!;
  private readonly s1El = document.getElementById('hud-s1')!;
  private readonly s2El = document.getElementById('hud-s2')!;
  private readonly s3El = document.getElementById('hud-s3')!;
  private readonly surfaceEl = document.getElementById('hud-surface')!;
  private readonly hudSurfaceRowEl = document.getElementById('hud-surface-row')!;
  private readonly ttWeatherEl = document.getElementById('hud-tt-weather')!;
  private readonly hudTtWeatherRowEl = document.getElementById('hud-tt-weather-row')!;
  private readonly circuitTitleEl = document.getElementById('hud-circuit-title')!;
  private readonly teamPillEl = document.getElementById('hud-team-pill')!;

  private readonly statusBadgesEl = document.getElementById('hud-status-badges')!;
  private readonly garageMapHeadEl = document.getElementById('hud-garage-map-head')!;
  private readonly gmDensityEl = document.getElementById('hud-gm-density')!;
  private readonly garageMapLegendEl = document.getElementById('hud-garage-map-legend')!;
  private readonly cameraBadgeEl = document.getElementById('hud-camera-badge')!;
  private readonly inputBadgeEl = document.getElementById('hud-input-badge')!;
  private readonly speedEl = document.getElementById('hud-speed')!;
  private readonly gearEl = document.getElementById('hud-gear')!;
  private readonly gearModeEl = document.getElementById('hud-gear-mode')!;
  private readonly throttleBarEl = document.getElementById('hud-throttle-bar')!;
  private readonly brakeBarEl = document.getElementById('hud-brake-bar')!;
  private readonly rpmLedEls: HTMLDivElement[] = [];

  // Quick Race UI
  private readonly timingTowerEl = document.getElementById('hud-timing-tower')!;
  private readonly towerRowsEl = document.getElementById('hud-tower-rows')!;
  private readonly raceControlEl = document.getElementById('hud-race-control')!;
  private readonly voteBannerEl = document.getElementById('hud-vote-banner')!;
  private readonly voteTitleEl = document.getElementById('hud-vote-title')!;
  private readonly voteCountEl = document.getElementById('hud-vote-count')!;
  private readonly voteTimerEl = document.getElementById('hud-vote-timer')!;
  private readonly btnVoteYes = document.getElementById('btn-vote-yes') as HTMLButtonElement;
  private readonly btnVoteNo = document.getElementById('btn-vote-no') as HTMLButtonElement;
  private readonly rcSessionEl = document.getElementById('hud-rc-session')!;
  private readonly rcPosEl = document.getElementById('hud-rc-pos')!;
  private readonly rcFlagEl = document.getElementById('hud-rc-flag')!;
  private readonly rcWeatherEl = document.getElementById('hud-rc-weather')!;
  private readonly rcGhostEl = document.getElementById('hud-rc-ghost')!;
  private readonly rcBlueFlagEl = document.getElementById('hud-rc-blue')!;
  private readonly rcDrsEl = document.getElementById('hud-rc-drs')!;
  private readonly rcTowEl = document.getElementById('hud-rc-tow')!;
  private readonly rcAlertEl = document.getElementById('hud-rc-alert')!;
  private readonly btnSkipQuali = document.getElementById('btn-skip-quali')!;
  private readonly startLightsEl = document.getElementById('hud-start-lights')!;
  private readonly lightsCaptionEl = document.getElementById('hud-lights-caption')!;
  private readonly lightBulbs: HTMLElement[] = [1, 2, 3, 4, 5].map(
    (n) => document.getElementById(`light-pod-${n}`)!
  );
  private readonly quickTelemetryEl = document.getElementById('hud-quick-telemetry')!;
  private readonly tireLifeEl = document.getElementById('hud-tire-life')!;
  private readonly wingStatusEl = document.getElementById('hud-wing-status')!;
  private readonly trackLimitsPillEl = document.getElementById('hud-track-limits-pill')!;
  private readonly penaltyPillEl = document.getElementById('hud-penalty-pill')!;
  private readonly troublePillEl = document.getElementById('hud-trouble-pill')!;
  // 우측 레이더 상단 F1 차량 부위별 온도 다이어그램 요소
  private readonly carThermalWrapEl = document.getElementById('hud-car-thermal-wrap')!;
  private readonly ctTrkEl = document.getElementById('hud-ct-trk')!;
  private readonly ctWingEl = document.getElementById('hud-ct-wing')!;
  private readonly ctPuEl = document.getElementById('hud-ct-pu')!;
  private readonly ctGbxEl = document.getElementById('hud-ct-gbx')!;
  private readonly ctDrsEl = document.getElementById('hud-ct-drs')!;
  private readonly ctTireFlEl = document.getElementById('hud-ct-tire-fl')!;
  private readonly ctTireFrEl = document.getElementById('hud-ct-tire-fr')!;
  private readonly ctTireRlEl = document.getElementById('hud-ct-tire-rl')!;
  private readonly ctTireRrEl = document.getElementById('hud-ct-tire-rr')!;
  private readonly ctBrkFlEl = document.getElementById('hud-ct-brk-fl')!;
  private readonly ctBrkFrEl = document.getElementById('hud-ct-brk-fr')!;
  private readonly ctBrkRlEl = document.getElementById('hud-ct-brk-rl')!;
  private readonly ctBrkRrEl = document.getElementById('hud-ct-brk-rr')!;
  private readonly ctValFlEl = document.getElementById('hud-ct-val-fl')!;
  private readonly ctValFrEl = document.getElementById('hud-ct-val-fr')!;
  private readonly ctValRlEl = document.getElementById('hud-ct-val-rl')!;
  private readonly ctValRrEl = document.getElementById('hud-ct-val-rr')!;
  private readonly ctBrkValEl = document.getElementById('hud-ct-brk-val')!;
  private readonly ctPuValEl = document.getElementById('hud-ct-pu-val')!;
  private readonly radarWrapEl = document.getElementById('hud-proximity-radar-wrap')!;
  private readonly radarCanvas = document.getElementById('hud-proximity-radar') as HTMLCanvasElement;
  private readonly radarCtx = this.radarCanvas.getContext('2d')!;
  private readonly edgeCanvas = document.getElementById(
    'hud-edge-proximity-canvas'
  ) as HTMLCanvasElement;
  private readonly edgeCtx = this.edgeCanvas.getContext('2d')!;
  // 풀 레이스 피트스톱 오버레이 및 우측 상단 피트 전략 컨트롤
  private readonly pitOverlayEl = document.getElementById('hud-pit-overlay')!;
  private readonly pitStageEl = document.getElementById('hud-pit-stage')!;
  private readonly pitTimerEl = document.getElementById('hud-pit-timer')!;
  private readonly pitBarEl = document.getElementById('hud-pit-bar')!;
  private readonly pitDescEl = document.getElementById('hud-pit-desc')!;
  private readonly pitStepEls: HTMLElement[] = [1, 2, 3, 4].map(
    (n) => document.getElementById(`pit-step-${n}`)!
  );
  private readonly pitQteEl = document.getElementById('hud-pit-qte')!;
  private readonly pitQteTitleEl = document.getElementById('hud-pit-qte-title')!;
  private readonly pitQteSubEl = document.getElementById('hud-pit-qte-sub')!;
  private readonly pitQteSeqEl = document.getElementById('hud-pit-qte-seq')!;
  private readonly pitQteTimingEl = document.getElementById('hud-pit-qte-timing')!;
  private readonly pitQteGreenEl = document.getElementById('hud-pit-qte-green')!;
  private readonly pitQtePerfectEl = document.getElementById('hud-pit-qte-perfect')!;
  private readonly pitQteCursorEl = document.getElementById('hud-pit-qte-cursor')!;
  private readonly pitQteHintEl = document.getElementById('hud-pit-qte-hint')!;
  private readonly pitQteFeedbackEl = document.getElementById('hud-pit-qte-feedback')!;
  private readonly pitControlsEl = document.getElementById('hud-pit-controls')!;
  private readonly pitMandatoryEl = document.getElementById('hud-pit-mandatory')!;
  private readonly btnPitBox = document.getElementById('btn-pit-box')!;
  private readonly pitTireLabelEl = document.getElementById('hud-pit-tire-label')!;
  private readonly pitTireBtns = Array.from(
    document.querySelectorAll<HTMLButtonElement>('#hud-pit-controls .pit-tire-btn')
  );
  private readonly pitStrategyEl = document.getElementById('hud-pit-strategy')!;
  private readonly pitStratHeadEl = document.getElementById('hud-pit-strat-head')!;
  private readonly pitStratContextEl = document.getElementById('hud-pit-strat-context')!;
  private readonly btnPitStrat1 = document.getElementById('btn-pit-strat-1') as HTMLButtonElement;
  private readonly btnPitStrat2 = document.getElementById('btn-pit-strat-2') as HTMLButtonElement;

  // 완주 후 관전 선택 바 & 3D 포디움 오버레이
  private readonly postRaceBarEl = document.getElementById('hud-post-race-bar')!;
  private readonly postRaceTitleEl = document.getElementById('hud-post-race-title')!;
  private readonly postRaceProgressEl = document.getElementById('hud-post-race-progress')!;
  private readonly spectateTargetEl = document.getElementById('hud-spectate-target')!;
  private readonly btnSpectatePrev = document.getElementById('btn-spectate-prev')!;
  private readonly btnSpectateNext = document.getElementById('btn-spectate-next')!;
  private readonly btnPostRaceFinish = document.getElementById('btn-post-race-finish')!;

  private readonly podiumOverlayEl = document.getElementById('hud-podium-overlay')!;
  private readonly podiumCircuitTitleEl = document.getElementById('podium-circuit-title')!;
  private readonly podiumCardsEl = document.getElementById('hud-podium-cards')!;
  private readonly btnPodiumResults = document.getElementById('btn-podium-results')!;

  // 풀 레이스 시간제 퀄리파잉 개러지 & 트랙 주행 UI
  private readonly qualiGarageEl = document.getElementById('hud-quali-garage')!;
  private readonly qgRoundBadgeEl = document.getElementById('qg-round-badge')!;
  private readonly qgTimerEl = document.getElementById('qg-timer')!;
  private readonly qgEvoEl = document.getElementById('qg-evo')!;
  private readonly qgWeatherEl = document.getElementById('qg-weather')!;
  private readonly qgOnTrackEl = document.getElementById('qg-on-track')!;
  private readonly qgFittedLabelEl = document.getElementById('qg-fitted-label')!;
  private readonly qgTireGridEl = document.getElementById('qg-tire-grid')!;
  private readonly btnQgX1 = document.getElementById('btn-qg-x1')!;
  private readonly btnQgX5 = document.getElementById('btn-qg-x5')!;
  private readonly btnQgX15 = document.getElementById('btn-qg-x15')!;
  private readonly btnQgSkip = document.getElementById('btn-qg-skip')!;
  private readonly btnQgGoOut = document.getElementById('btn-qg-go-out')!;
  private readonly qualiTrackBarEl = document.getElementById('hud-quali-track-bar')!;
  private readonly qtRunStageEl = document.getElementById('qt-run-stage')!;
  private lastQualiTireGridKey = '';

  // Qualifying / Race Summary Modal
  private readonly summaryModal = document.getElementById('race-summary-modal')!;
  private readonly summarySubtitleEl = document.getElementById('summary-subtitle')!;
  private readonly summaryTitleEl = document.getElementById('summary-title')!;
  private readonly summaryColTimeEl = document.getElementById('summary-col-time')!;
  private readonly summaryColBestEl = document.getElementById('summary-col-best')!;
  private readonly summaryFlChipEl = document.getElementById('summary-fl-chip')!;
  private readonly summaryTbodyEl = document.getElementById('summary-tbody')!;
  private readonly btnSummaryLobby = document.getElementById('btn-summary-lobby')!;
  private readonly btnSummaryPodium = document.getElementById('btn-summary-podium')!;
  private readonly btnSummaryPrimary = document.getElementById('btn-summary-primary') as HTMLButtonElement;

  private readonly btnCam = document.getElementById('btn-cam')!;
  private readonly btnLine = document.getElementById('btn-line')!;
  private readonly btnGearMode = document.getElementById('btn-gear-mode')!;
  private readonly btnReset = document.getElementById('btn-reset')!;
  private readonly hintBanner = document.getElementById('controls-hint')!;
  private readonly hudTtAlertEl = document.getElementById('hud-tt-alert')!;
  private readonly teamRadioEl = document.getElementById('hud-team-radio')!;
  private readonly radioAccentEl = document.getElementById('hud-radio-accent')!;
  private readonly radioSpeakerEl = document.getElementById('hud-radio-speaker')!;
  private readonly radioTextEl = document.getElementById('hud-radio-text')!;

  // 일시정지 (ESC / Start) 메뉴 모달 요소
  private readonly pauseModal = document.getElementById('pause-modal')!;
  private readonly pauseCardEl = this.pauseModal.querySelector('.pause-card') as HTMLElement;
  private readonly pauseSubtitleEl = document.getElementById('pause-subtitle')!;
  private readonly pausePracticeLapsEl = document.getElementById('pause-practice-laps')!;
  private readonly pauseLapsCountEl = document.getElementById('pause-laps-count')!;
  private readonly pauseLapsBestEl = document.getElementById('pause-laps-best')!;
  private readonly pauseLapsEmptyEl = document.getElementById('pause-laps-empty')!;
  private readonly pauseLapsTableWrapEl = document.getElementById('pause-laps-table-wrap')!;
  private readonly pauseLapsTbodyEl = document.getElementById('pause-laps-tbody')!;
  private readonly btnPauseClose = document.getElementById('btn-pause-close')!;
  private readonly btnPauseResume = document.getElementById('btn-pause-resume')!;
  private readonly btnPauseRestart = document.getElementById('btn-pause-restart')!;
  private readonly pauseRestartLabelEl = document.getElementById('pause-restart-label')!;
  private readonly btnPauseSettings = document.getElementById('btn-pause-settings')!;
  private readonly btnPauseAudio = document.getElementById('btn-pause-audio')!;
  private readonly pauseAudioLabelEl = document.getElementById('pause-audio-label')!;
  private readonly btnPauseLobby = document.getElementById('btn-pause-lobby')!;

  // 조작 설정 (주행 보정 / 키보드 / 게임패드 탭) 모달 요소
  private readonly settingsModal = document.getElementById('settings-modal')!;
  private readonly assistPillButtons = Array.from(
    document.querySelectorAll<HTMLButtonElement>('#assist-pill-group .assist-pill-btn')
  );
  private readonly assistBarDescEl = document.getElementById('assist-bar-desc')!;
  private readonly tabBtnKeyboard = document.getElementById('tab-btn-keyboard')!;
  private readonly tabBtnGamepad = document.getElementById('tab-btn-gamepad')!;
  private readonly tabBtnAudio = document.getElementById('tab-btn-audio')!;
  private readonly panelKeyboard = document.getElementById('settings-panel-keyboard')!;
  private readonly panelGamepad = document.getElementById('settings-panel-gamepad')!;
  private readonly panelAudio = document.getElementById('settings-panel-audio')!;
  private readonly btnAudioMuteToggle = document.getElementById('btn-audio-mute-toggle')!;
  private readonly btnAudioTest = document.getElementById('btn-audio-test')!;
  private readonly btnAudioRadioToggle = document.getElementById('btn-audio-radio-toggle')!;
  private readonly btnAudioRadioTest = document.getElementById('btn-audio-radio-test')!;
  private readonly audioMasterInput = document.getElementById('audio-master') as HTMLInputElement;
  private readonly audioMasterValEl = document.getElementById('audio-master-val')!;
  private readonly audioEngineInput = document.getElementById('audio-engine') as HTMLInputElement;
  private readonly audioEngineValEl = document.getElementById('audio-engine-val')!;
  private readonly audioSfxInput = document.getElementById('audio-sfx') as HTMLInputElement;
  private readonly audioSfxValEl = document.getElementById('audio-sfx-val')!;
  private readonly keybindListEl = document.getElementById('keybind-list')!;
  private readonly gpStatusBadgeEl = document.getElementById('gp-status-badge')!;
  private readonly gpLiveSteerBarEl = document.getElementById('gp-live-steer-bar')!;
  private readonly gpLiveSteerValEl = document.getElementById('gp-live-steer-val')!;
  private readonly gpLiveThrBarEl = document.getElementById('gp-live-thr-bar')!;
  private readonly gpLiveThrValEl = document.getElementById('gp-live-thr-val')!;
  private readonly gpLiveBrkBarEl = document.getElementById('gp-live-brk-bar')!;
  private readonly gpLiveBrkValEl = document.getElementById('gp-live-brk-val')!;
  private readonly gpLiveRawInfoEl = document.getElementById('gp-live-raw-info')!;
  private readonly gpDeadzoneInput = document.getElementById('gp-deadzone') as HTMLInputElement;
  private readonly gpDeadzoneValEl = document.getElementById('gp-deadzone-val')!;
  private readonly gpTriggerDeadzoneInput = document.getElementById(
    'gp-trigger-deadzone'
  ) as HTMLInputElement;
  private readonly gpTriggerDeadzoneValEl = document.getElementById('gp-trigger-deadzone-val')!;
  private readonly gpExponentInput = document.getElementById('gp-exponent') as HTMLInputElement;
  private readonly gpExponentValEl = document.getElementById('gp-exponent-val')!;
  private readonly btnGpRumbleToggle = document.getElementById('btn-gp-rumble-toggle')!;
  private readonly btnGpRumbleTest = document.getElementById('btn-gp-rumble-test')!;
  private readonly btnGpDigitalSmooth = document.getElementById('btn-gp-digital-smooth')!;
  private readonly gpRumbleStrengthInput = document.getElementById(
    'gp-rumble-strength'
  ) as HTMLInputElement;
  private readonly gpRumbleStrengthValEl = document.getElementById('gp-rumble-strength-val')!;
  private readonly btnGpBindThrottle = document.getElementById(
    'btn-gp-bind-throttle'
  ) as HTMLButtonElement;
  private readonly btnGpBindBrake = document.getElementById(
    'btn-gp-bind-brake'
  ) as HTMLButtonElement;
  private readonly gpBindListEl = document.getElementById('gp-bind-list')!;
  private readonly btnSettingsClose = document.getElementById('btn-settings-close')!;
  private readonly btnKeysDefault = document.getElementById('btn-keys-default')!;
  private readonly btnKeysDone = document.getElementById('btn-keys-done')!;

  // 전역 컨트롤러 연결/해제 알림 토스트
  private readonly gamepadToastEl = document.getElementById('gamepad-toast')!;
  private gamepadToastTimer: number | null = null;

  private readonly minimapCanvas = document.getElementById('minimap-canvas') as HTMLCanvasElement;
  private readonly minimapCtx = this.minimapCanvas.getContext('2d')!;
  private readonly minimapPoints: { x: number; y: number }[] = [];
  private minimapTransform = { minX: 0, minZ: 0, scale: 1, offsetX: 0, offsetY: 0 };
  private minimapPitExitPoint: { x: number; y: number } | null = null;
  private sectors: [number, number, number] = [0, 0.33, 0.67];
  private circuitShortName: string;

  private bindings: KeyBindings;
  private gamepadSettings: GamepadSettings;
  private drivingAssist: DrivingAssistLevel;
  private audioVolumes: AudioVolumeSettings;
  private activeSettingsTab: 'keyboard' | 'gamepad' | 'audio' = 'keyboard';
  private pauseMenuOpen = false;
  private settingsOpen = false;
  private settingsOpenedFromPause = false;
  private capturingAction: KeyAction | null = null;
  private capturingGamepadAction: GamepadButtonAction | null = null;
  private capturingGamepadBaseline = new Set<number>();
  private capturingTriggerRole: 'throttle' | 'brake' | null = null;
  private capturingTriggerBaseline: TriggerCaptureBaseline | null = null;
  private keybindButtons = new Map<KeyAction, HTMLButtonElement>();
  private gpBindButtons = new Map<GamepadButtonAction, HTMLButtonElement>();
  private lastDisplayedDevice: 'keyboard' | 'gamepad' = 'keyboard';
  private latestIsTimeTrial = true;
  private latestPracticeLaps: PracticeLapRecord[] = [];
  private readonly callbacks: HudCallbacks;
  private towerTick = 0;
  private lastSummaryPhase: SessionPhase | null = null;
  private lastSummaryKey = '';
  private netRole: NetRole = 'solo';

  constructor(
    track: TrackSpline,
    teamShortName: string,
    initialBindings: KeyBindings,
    initialGamepadSettings: GamepadSettings,
    initialDrivingAssist: DrivingAssistLevel,
    initialAudioVolumes: AudioVolumeSettings,
    callbacks: HudCallbacks
  ) {
    this.bindings = { ...initialBindings };
    this.gamepadSettings = cloneGamepadSettings(initialGamepadSettings);
    this.drivingAssist = initialDrivingAssist;
    this.audioVolumes = { ...initialAudioVolumes };
    this.callbacks = callbacks;
    this.sectors = track.definition.sectors;
    this.circuitShortName = track.definition.shortName;
    this.circuitTitleEl.textContent = this.circuitShortName;
    this.teamPillEl.textContent = teamShortName;

    const rpmContainer = document.getElementById('hud-rpm-leds')!;
    rpmContainer.innerHTML = '';
    for (let i = 0; i < 15; i++) {
      const led = document.createElement('div');
      led.className = 'rpm-led';
      rpmContainer.appendChild(led);
      this.rpmLedEls.push(led);
    }

    this.prepareMinimap(track);

    this.btnCam.addEventListener('click', callbacks.onToggleCamera);
    this.btnLine.addEventListener('click', callbacks.onToggleLine);
    this.btnGearMode.addEventListener('click', callbacks.onToggleGearMode);
    this.btnReset.addEventListener('click', () => {
      this.setPauseMenuOpen(false);
      callbacks.onReset();
    });
    this.btnSkipQuali.addEventListener('click', callbacks.onSkipQualifying);
    this.btnPitBox.addEventListener('click', callbacks.onTogglePitRequest);
    this.btnPitStrat1.addEventListener('click', () => callbacks.onSelectPitStrategy(1));
    this.btnPitStrat2.addEventListener('click', () => callbacks.onSelectPitStrategy(2));
    for (const btn of this.pitTireBtns) {
      btn.addEventListener('click', () => {
        const tire = btn.dataset.pitTire as TireCompound | undefined;
        if (
          tire === 'soft' ||
          tire === 'medium' ||
          tire === 'hard' ||
          tire === 'intermediate' ||
          tire === 'wet'
        ) {
          callbacks.onSelectNextPitCompound(tire);
        }
      });
    }
    this.btnSummaryLobby.addEventListener('click', () => {
      this.hideSummaryModal();
      callbacks.onReturnToLobby();
    });
    this.btnSummaryPodium.addEventListener('click', () => {
      this.hideSummaryModal();
      callbacks.onReopenPodium();
    });
    this.btnSpectatePrev.addEventListener('click', () => callbacks.onSpectateCycle(-1));
    this.btnSpectateNext.addEventListener('click', () => callbacks.onSpectateCycle(1));
    this.btnPostRaceFinish.addEventListener('click', () => callbacks.onFinishToPodium());
    this.btnPodiumResults.addEventListener('click', () => callbacks.onOpenResultsFromPodium());
    this.btnQgX1.addEventListener('click', () => callbacks.onQualiSetTimeScale(1));
    this.btnQgX5.addEventListener('click', () => callbacks.onQualiSetTimeScale(5));
    this.btnQgX15.addEventListener('click', () => callbacks.onQualiSetTimeScale(15));
    this.btnQgSkip.addEventListener('click', callbacks.onSkipQualifying);
    this.btnQgGoOut.addEventListener('click', () => callbacks.onQualiLaunchFromGarage());
    this.btnVoteYes.addEventListener('click', () => callbacks.onVoteRestart('yes'));
    this.btnVoteNo.addEventListener('click', () => callbacks.onVoteRestart('no'));
    this.btnSummaryPrimary.addEventListener('click', () => {
      if (this.netRole === 'guest') return;
      const phase = this.lastSummaryPhase;
      this.hideSummaryModal();
      if (phase === 'QUALI_RESULTS') {
        callbacks.onStartMainRace();
      } else {
        callbacks.onReplayQuickRace();
      }
    });

    // 일시정지 (ESC / Start) 메뉴 및 조작 설정 모달 이벤트 연결
    this.btnPauseClose.addEventListener('click', () => this.setPauseMenuOpen(false));
    this.btnPauseResume.addEventListener('click', () => this.setPauseMenuOpen(false));
    this.btnPauseRestart.addEventListener('click', () => {
      this.closeAllMenus();
      callbacks.onRestartSession();
    });
    this.btnPauseSettings.addEventListener('click', () => this.openSettingsFromPause());
    this.btnPauseAudio.addEventListener('click', callbacks.onToggleMute);
    this.btnPauseLobby.addEventListener('click', () => {
      this.closeAllMenus();
      callbacks.onReturnToLobby();
    });
    this.pauseModal.addEventListener('click', (e) => {
      if (e.target === this.pauseModal) {
        this.setPauseMenuOpen(false);
      }
    });

    // 설정 모달 공용 주행 보정·탭 전환 및 게임패드 튜닝 컨트롤 연결
    for (const btn of this.assistPillButtons) {
      btn.addEventListener('click', () => {
        const level = btn.dataset.assist as DrivingAssistLevel | undefined;
        if (!level) return;
        this.drivingAssist = level;
        saveDrivingAssist(level);
        this.refreshDrivingAssistUi();
        this.callbacks.onDrivingAssistChanged(level);
      });
    }
    this.tabBtnKeyboard.addEventListener('click', () => this.setSettingsTab('keyboard'));
    this.tabBtnGamepad.addEventListener('click', () => this.setSettingsTab('gamepad'));
    this.tabBtnAudio.addEventListener('click', () => this.setSettingsTab('audio'));

    this.btnAudioMuteToggle.addEventListener('click', () => {
      this.callbacks.onToggleMute();
    });
    this.btnAudioTest.addEventListener('click', () => {
      this.callbacks.onTestAudio();
    });
    this.btnAudioRadioToggle.addEventListener('click', () => {
      this.audioVolumes.radioVoice = !this.audioVolumes.radioVoice;
      this.refreshAudioControlsDisplay();
      this.callbacks.onAudioVolumesChanged({ ...this.audioVolumes });
    });
    this.btnAudioRadioTest.addEventListener('click', () => {
      this.callbacks.onTestRadioAudio();
    });
    const bindAudioSlider = (
      inputEl: HTMLInputElement,
      key: 'master' | 'engine' | 'sfx'
    ): void => {
      inputEl.addEventListener('input', () => {
        this.audioVolumes[key] = Number(inputEl.value);
        this.refreshAudioControlsDisplay();
        this.callbacks.onAudioVolumesChanged({ ...this.audioVolumes });
      });
    };
    bindAudioSlider(this.audioMasterInput, 'master');
    bindAudioSlider(this.audioEngineInput, 'engine');
    bindAudioSlider(this.audioSfxInput, 'sfx');

    this.gpDeadzoneInput.addEventListener('input', () => {
      this.gamepadSettings.deadzone = Number(this.gpDeadzoneInput.value);
      this.commitGamepadSettings();
    });
    this.gpTriggerDeadzoneInput.addEventListener('input', () => {
      this.gamepadSettings.triggerDeadzone = Number(this.gpTriggerDeadzoneInput.value);
      this.commitGamepadSettings();
    });
    this.gpExponentInput.addEventListener('input', () => {
      this.gamepadSettings.steeringExponent = Number(this.gpExponentInput.value);
      this.commitGamepadSettings();
    });
    this.gpRumbleStrengthInput.addEventListener('input', () => {
      this.gamepadSettings.rumbleStrength = Number(this.gpRumbleStrengthInput.value);
      this.commitGamepadSettings();
    });
    this.btnGpRumbleToggle.addEventListener('click', () => {
      this.gamepadSettings.rumbleEnabled = !this.gamepadSettings.rumbleEnabled;
      this.commitGamepadSettings();
    });
    this.btnGpRumbleTest.addEventListener('click', () => {
      this.callbacks.onTestRumble();
    });
    this.btnGpDigitalSmooth.addEventListener('click', () => {
      this.gamepadSettings.digitalTriggerSmoothing = !this.gamepadSettings.digitalTriggerSmoothing;
      this.commitGamepadSettings();
    });
    this.btnGpBindThrottle.addEventListener('click', () => {
      this.toggleTriggerCapture('throttle');
    });
    this.btnGpBindBrake.addEventListener('click', () => {
      this.toggleTriggerCapture('brake');
    });

    this.btnSettingsClose.addEventListener('click', () => this.closeSettingsModal());
    this.btnKeysDone.addEventListener('click', () => this.closeSettingsModal());
    this.btnKeysDefault.addEventListener('click', () => {
      this.drivingAssist = DEFAULT_DRIVING_ASSIST;
      saveDrivingAssist(this.drivingAssist);
      this.refreshDrivingAssistUi();
      this.callbacks.onDrivingAssistChanged(this.drivingAssist);
      if (this.activeSettingsTab === 'gamepad') {
        this.resetDefaultGamepadSettings();
      } else if (this.activeSettingsTab === 'audio') {
        this.audioVolumes = { ...DEFAULT_AUDIO_VOLUMES };
        this.refreshAudioControlsDisplay();
        this.callbacks.onAudioVolumesChanged({ ...this.audioVolumes });
      } else {
        this.resetDefaultBindings();
      }
    });
    this.settingsModal.addEventListener('click', (e) => {
      if (e.target === this.settingsModal) {
        this.closeSettingsModal();
      }
    });
    window.addEventListener('keydown', this.onGlobalKeyDown, { capture: true });

    this.buildKeybindRows();
    this.buildGamepadBindRows();
    this.refreshDrivingAssistUi();
    this.refreshBindingsDisplay();
    this.refreshGamepadControlsDisplay();
    this.refreshAudioControlsDisplay();
    this.setSettingsTab('keyboard');
  }

  private onGlobalKeyDown = (e: KeyboardEvent): void => {
    if (e.code === 'Escape') {
      if (this.capturingAction) {
        e.preventDefault();
        e.stopPropagation();
        this.capturingAction = null;
        this.refreshKeybindButtons();
      } else if (this.capturingGamepadAction || this.capturingTriggerRole) {
        e.preventDefault();
        e.stopPropagation();
        this.capturingGamepadAction = null;
        this.capturingTriggerRole = null;
        this.capturingTriggerBaseline = null;
        this.refreshGamepadBindButtons();
      } else if (this.settingsOpen) {
        e.preventDefault();
        e.stopPropagation();
        this.closeSettingsModal();
      } else if (this.pauseMenuOpen) {
        e.preventDefault();
        e.stopPropagation();
        this.setPauseMenuOpen(false);
      } else if (this.callbacks.isSettingsShortcutAllowed()) {
        e.preventDefault();
        e.stopPropagation();
        this.setPauseMenuOpen(true);
      }
      return;
    }

    if (this.settingsOpen && this.capturingAction) {
      e.preventDefault();
      e.stopPropagation();
      this.assignKeyToAction(this.capturingAction, e.code);
    }
  };

  public isSettingsOpen(): boolean {
    return this.settingsOpen;
  }

  public isPauseMenuOpen(): boolean {
    return this.pauseMenuOpen;
  }

  public isAnyMenuOpen(): boolean {
    return this.pauseMenuOpen || this.settingsOpen;
  }

  /** 현재 게임패드 버튼 또는 트리거 캘리브레이션 입력을 대기 중인지 반환한다. */
  public isCapturingGamepad(): boolean {
    return (
      this.settingsOpen &&
      (this.capturingGamepadAction !== null || this.capturingTriggerRole !== null)
    );
  }

  /** 패드 버튼 캡처 시작 당시 이미 눌려 있던 버튼 집합을 반환한다. */
  public getCapturingBaseline(): Set<number> {
    return this.capturingGamepadBaseline;
  }

  /** 현재 아날로그 트리거 캘리브레이션 대기 대상('throttle' | 'brake' | null)을 반환한다. */
  public getCapturingTriggerRole(): 'throttle' | 'brake' | null {
    return this.settingsOpen ? this.capturingTriggerRole : null;
  }

  /** 트리거 캘리브레이션 시작 시점의 축/버튼 기준값 스냅샷을 반환한다. */
  public getCapturingTriggerBaseline(): TriggerCaptureBaseline | null {
    return this.capturingTriggerBaseline;
  }

  /** 새로 감지된 게임패드 버튼을 현재 대기 중인 액션에 할당하고 중복을 자동 스왑한다. */
  public handleCapturedGamepadButton(buttonIndex: number): void {
    const action = this.capturingGamepadAction;
    if (!action) return;

    const prevIndex = this.gamepadSettings.buttonBindings[action];
    for (const other of GAMEPAD_ACTION_ORDER) {
      if (other !== action && this.gamepadSettings.buttonBindings[other] === buttonIndex) {
        this.gamepadSettings.buttonBindings[other] = prevIndex;
      }
    }
    this.gamepadSettings.buttonBindings[action] = buttonIndex;
    this.capturingGamepadAction = null;
    this.commitGamepadSettings();
  }

  /** 새로 감지된 아날로그 트리거(축 또는 버튼)를 가속/브레이크에 할당한다. */
  public handleCapturedTrigger(source: GamepadTriggerSource): void {
    const role = this.capturingTriggerRole;
    if (!role) return;

    if (role === 'throttle') {
      this.gamepadSettings.throttleTrigger = source;
    } else {
      this.gamepadSettings.brakeTrigger = source;
    }
    this.capturingTriggerRole = null;
    this.capturingTriggerBaseline = null;
    this.commitGamepadSettings();
  }

  /** 현재 설정 모달의 게임패드 탭이 열려 있는지 반환한다. */
  public isGamepadSettingsTabActive(): boolean {
    return this.settingsOpen && this.activeSettingsTab === 'gamepad';
  }

  /** 게임패드 탭 내 실시간 조향·가속·브레이크 입력 모니터 UI를 갱신한다. */
  public updateGamepadLiveTelemetry(telemetry: GamepadLiveTelemetry): void {
    const steerPct = 50 + telemetry.steer * 46;
    this.gpLiveSteerBarEl.style.left = `${steerPct.toFixed(1)}%`;
    this.gpLiveSteerValEl.textContent = telemetry.steer.toFixed(2);

    const thrPct = Math.round(telemetry.throttle * 100);
    this.gpLiveThrBarEl.style.width = `${thrPct}%`;
    this.gpLiveThrValEl.textContent = `${thrPct}%`;

    const brkPct = Math.round(telemetry.brake * 100);
    this.gpLiveBrkBarEl.style.width = `${brkPct}%`;
    this.gpLiveBrkValEl.textContent = `${brkPct}%`;

    if (telemetry.connected) {
      const modeTag = telemetry.isAnalogDetected
        ? '[아날로그]'
        : telemetry.isSwitchMode
          ? '[Switch 디지털]'
          : '[디지털/대기]';
      this.gpLiveRawInfoEl.textContent = `${modeTag} ${telemetry.rawTriggerInfo}`;
    } else {
      this.gpLiveRawInfoEl.textContent = telemetry.rawTriggerInfo;
    }
  }

  /** 5종 순차 진동 테스트 시퀀스의 현재 진행 단계 라벨을 버튼에 표시한다. */
  public setRumbleTestLabel(label: string | null): void {
    if (label !== null) {
      this.btnGpRumbleTest.textContent = `테스트: ${label}`;
      this.btnGpRumbleTest.classList.add('active');
    } else {
      this.btnGpRumbleTest.textContent = '진동 테스트';
      this.btnGpRumbleTest.classList.remove('active');
    }
  }

  /** 로비 등 외부 화면에서 조작 설정 모달을 직접 연다. */
  public openSettings(): void {
    this.settingsOpenedFromPause = false;
    this.setSettingsOpen(true);
  }

  /** 주행 중 일시정지 메뉴 및 조작 설정 모달을 모두 닫는다. */
  public closeAllMenus(): void {
    this.pauseMenuOpen = false;
    this.settingsOpen = false;
    this.settingsOpenedFromPause = false;
    this.capturingAction = null;
    this.capturingGamepadAction = null;
    this.capturingTriggerRole = null;
    this.capturingTriggerBaseline = null;
    this.pauseModal.classList.add('hidden');
    this.settingsModal.classList.add('hidden');
    this.refreshKeybindButtons();
    this.refreshGamepadBindButtons();
    this.callbacks.onPauseStateChanged(false);
  }

  /** 일시정지 메뉴를 토글한다 (주행 중 ESC 또는 패드 Start 버튼 공용). */
  public togglePauseMenu(): void {
    if (!this.callbacks.isSettingsShortcutAllowed() && !this.pauseMenuOpen) return;
    this.setPauseMenuOpen(!this.pauseMenuOpen);
  }

  /** 게임패드 B/○ 버튼으로 현재 열린 캡처·설정·일시정지 창을 한 단계 닫는다. */
  public handleBackAction(): boolean {
    if (this.capturingAction) {
      this.capturingAction = null;
      this.refreshKeybindButtons();
      return true;
    }
    if (this.capturingGamepadAction || this.capturingTriggerRole) {
      this.capturingGamepadAction = null;
      this.capturingTriggerRole = null;
      this.capturingTriggerBaseline = null;
      this.refreshGamepadBindButtons();
      return true;
    }
    if (this.settingsOpen) {
      this.closeSettingsModal();
      return true;
    }
    if (this.pauseMenuOpen) {
      this.setPauseMenuOpen(false);
      return true;
    }
    return false;
  }

  /** 설정 모달 내 탭('keyboard' | 'gamepad' | 'audio')을 전환한다. */
  public setSettingsTab(tab: 'keyboard' | 'gamepad' | 'audio'): void {
    this.activeSettingsTab = tab;
    this.capturingAction = null;
    this.capturingGamepadAction = null;
    this.capturingTriggerRole = null;
    this.capturingTriggerBaseline = null;
    this.tabBtnKeyboard.classList.toggle('active', tab === 'keyboard');
    this.tabBtnGamepad.classList.toggle('active', tab === 'gamepad');
    this.tabBtnAudio.classList.toggle('active', tab === 'audio');
    this.panelKeyboard.classList.toggle('hidden', tab !== 'keyboard');
    this.panelGamepad.classList.toggle('hidden', tab !== 'gamepad');
    this.panelAudio.classList.toggle('hidden', tab !== 'audio');
    this.refreshKeybindButtons();
    this.refreshGamepadBindButtons();
  }

  /** LB/RB 입력으로 설정 모달 탭을 좌우 순환 전환한다. */
  public cycleSettingsTab(dir: -1 | 1): void {
    const order: Array<'keyboard' | 'gamepad' | 'audio'> = ['keyboard', 'gamepad', 'audio'];
    const cur = order.indexOf(this.activeSettingsTab);
    const next = order[(cur + dir + order.length) % order.length];
    this.setSettingsTab(next);
  }

  /** 오디오 탭 내 슬라이더 값 및 라디오 음성 토글 표시를 최신 상태로 동기화한다. */
  private refreshAudioControlsDisplay(): void {
    this.audioMasterInput.value = this.audioVolumes.master.toFixed(2);
    this.audioMasterValEl.textContent = `${Math.round(this.audioVolumes.master * 100)}%`;

    this.audioEngineInput.value = this.audioVolumes.engine.toFixed(2);
    this.audioEngineValEl.textContent = `${Math.round(this.audioVolumes.engine * 100)}%`;

    this.audioSfxInput.value = this.audioVolumes.sfx.toFixed(2);
    this.audioSfxValEl.textContent = `${Math.round(this.audioVolumes.sfx * 100)}%`;

    this.btnAudioRadioToggle.textContent = this.audioVolumes.radioVoice ? '음성 ON' : '음성 OFF';
    this.btnAudioRadioToggle.classList.toggle('active', this.audioVolumes.radioVoice);
  }

  /** 설정 모달 내 연결된 컨트롤러 상태 배지를 갱신한다. */
  public updateGamepadStatus(connected: boolean, name: string | null, isSwitchMode = false): void {
    this.gpStatusBadgeEl.classList.toggle('connected', connected);
    if (!connected) {
      this.gpStatusBadgeEl.textContent = '연결된 컨트롤러 없음 · USB 또는 블루투스로 연결하세요';
    } else if (isSwitchMode) {
      this.gpStatusBadgeEl.textContent = `연결됨 · ${name ?? 'Switch Controller'} (Switch 모드: 디지털 트리거 · 2.4G/USB 연결 시 아날로그 지원)`;
    } else {
      this.gpStatusBadgeEl.textContent = `연결됨 · ${name ?? 'Standard Gamepad'}`;
    }
  }

  /** 로비·인게임 화면 공통으로 컨트롤러 연결/해제 알림 토스트를 표시한다. */
  public showGamepadToast(message: string, connected: boolean): void {
    this.gamepadToastEl.textContent = message;
    this.gamepadToastEl.classList.remove('hidden', 'connected', 'disconnected');
    this.gamepadToastEl.classList.add(connected ? 'connected' : 'disconnected');
    if (this.gamepadToastTimer !== null) {
      window.clearTimeout(this.gamepadToastTimer);
    }
    this.gamepadToastTimer = window.setTimeout(() => {
      this.gamepadToastEl.classList.add('hidden');
      this.gamepadToastTimer = null;
    }, 3200);
  }

  public setVisible(visible: boolean): void {
    this.hudRoot.classList.toggle('hidden', !visible);
    if (!visible) {
      this.pauseMenuOpen = false;
      this.pauseModal.classList.add('hidden');
      this.hideSummaryModal();
    }
  }

  public hideSummaryModal(): void {
    this.summaryModal.classList.add('hidden');
    this.lastSummaryPhase = null;
    this.lastSummaryKey = '';
  }

  /** 멀티플레이 역할(solo | host | guest)에 맞춰 퀄리 스킵, 배속, 재시작 투표 UI를 조정한다. */
  public setMultiplayerRole(role: NetRole): void {
    this.netRole = role;
    this.pauseRestartLabelEl.textContent = role === 'solo' ? '재시작' : '재시작 투표 제안';
    if (role === 'solo') {
      this.voteBannerEl.classList.add('hidden');
    }
  }

  /** 멀티플레이 ESC 재시작 전원 동의 투표 배너 상태를 갱신한다. */
  public updateRestartVoteBanner(vote: RestartVoteState | null, localClientId: string): void {
    if (!vote || !vote.active || this.netRole === 'solo' || !localClientId) {
      this.voteBannerEl.classList.add('hidden');
      return;
    }
    this.voteBannerEl.classList.remove('hidden');
    this.voteTitleEl.textContent = `${vote.initiatorCode}: ${vote.targetLabel} 동의 투표`;
    this.voteCountEl.textContent = `${vote.yesClientIds.length}/${vote.required}`;
    this.voteTimerEl.textContent = `${Math.max(1, Math.ceil(vote.remainingSec))}s`;
    const alreadyYes = vote.yesClientIds.includes(localClientId);
    this.btnVoteYes.disabled = alreadyYes;
    this.btnVoteYes.textContent = alreadyYes ? '동의 완료' : '찬성';
  }

  public setTeamDisplay(teamShortName: string, driverCode: string, primaryHex: string): void {
    this.teamPillEl.textContent = `${teamShortName} · ${driverCode}`;
    this.teamPillEl.style.borderColor = primaryHex;
    this.teamPillEl.style.color = '#f8fafc';
    this.teamPillEl.style.backgroundColor = `${primaryHex}44`;
  }

  private setPauseMenuOpen(open: boolean): void {
    this.pauseMenuOpen = open;
    if (open) {
      this.settingsOpen = false;
      this.settingsOpenedFromPause = false;
      this.capturingAction = null;
      this.capturingGamepadAction = null;
      this.capturingTriggerRole = null;
      this.capturingTriggerBaseline = null;
      this.settingsModal.classList.add('hidden');
      this.renderPausePracticeLaps();
    }
    this.pauseModal.classList.toggle('hidden', !open);
    this.callbacks.onPauseStateChanged(this.isAnyMenuOpen());
  }

  /** 연습세션(Time Trial) 중 ESC 일시정지 모달에 누적 랩타임 기록표를 렌더링한다. */
  private renderPausePracticeLaps(): void {
    if (!this.latestIsTimeTrial) {
      this.pausePracticeLapsEl.classList.add('hidden');
      this.pauseCardEl.classList.remove('with-laps');
      return;
    }

    this.pausePracticeLapsEl.classList.remove('hidden');
    this.pauseCardEl.classList.add('with-laps');

    const laps = this.latestPracticeLaps;
    this.pauseLapsCountEl.textContent = `${laps.length} LAPS`;

    if (laps.length === 0) {
      this.pauseLapsBestEl.textContent = 'BEST --:--.---';
      this.pauseLapsEmptyEl.classList.remove('hidden');
      this.pauseLapsTableWrapEl.classList.add('hidden');
      this.pauseLapsTbodyEl.innerHTML = '';
      return;
    }

    let bestTime = Infinity;
    let bestS1 = Infinity;
    let bestS2 = Infinity;
    let bestS3 = Infinity;
    for (const rec of laps) {
      if (!rec.valid) continue;
      if (rec.lapTime < bestTime) bestTime = rec.lapTime;
      if (rec.sectors[0] !== null && rec.sectors[0] < bestS1) bestS1 = rec.sectors[0];
      if (rec.sectors[1] !== null && rec.sectors[1] < bestS2) bestS2 = rec.sectors[1];
      if (rec.sectors[2] !== null && rec.sectors[2] < bestS3) bestS3 = rec.sectors[2];
    }

    const hasValidBest = Number.isFinite(bestTime);
    this.pauseLapsBestEl.textContent = hasValidBest
      ? `BEST ${formatTime(bestTime)}`
      : 'BEST --:--.---';
    this.pauseLapsEmptyEl.classList.add('hidden');
    this.pauseLapsTableWrapEl.classList.remove('hidden');
    this.pauseLapsTbodyEl.innerHTML = '';

    for (const rec of laps) {
      const tr = document.createElement('tr');
      const isBest = rec.valid && hasValidBest && Math.abs(rec.lapTime - bestTime) < 1e-6;
      if (!rec.valid) {
        tr.className = 'invalid-lap-row';
      } else if (isBest) {
        tr.className = 'best-lap-row';
      }

      const tdLap = document.createElement('td');
      tdLap.className = 'mono';
      tdLap.textContent = `L${rec.lap}`;

      const tdS1 = document.createElement('td');
      tdS1.className = 'mono';
      tdS1.textContent = formatSector(rec.sectors[0]);
      if (rec.valid && rec.sectors[0] !== null && Math.abs(rec.sectors[0] - bestS1) < 1e-6) {
        tdS1.classList.add('best-sector');
      }

      const tdS2 = document.createElement('td');
      tdS2.className = 'mono';
      tdS2.textContent = formatSector(rec.sectors[1]);
      if (rec.valid && rec.sectors[1] !== null && Math.abs(rec.sectors[1] - bestS2) < 1e-6) {
        tdS2.classList.add('best-sector');
      }

      const tdS3 = document.createElement('td');
      tdS3.className = 'mono';
      tdS3.textContent = formatSector(rec.sectors[2]);
      if (rec.valid && rec.sectors[2] !== null && Math.abs(rec.sectors[2] - bestS3) < 1e-6) {
        tdS3.classList.add('best-sector');
      }

      const tdTime = document.createElement('td');
      tdTime.className = rec.valid ? 'mono' : 'mono lap-time-invalid';
      tdTime.textContent = formatTime(rec.lapTime);

      const tdDelta = document.createElement('td');
      tdDelta.className = isBest ? 'mono' : 'mono delta-pos';
      tdDelta.textContent = !rec.valid
        ? 'INVALID'
        : isBest
          ? 'BEST'
          : `+${(rec.lapTime - bestTime).toFixed(3)}s`;

      tr.append(tdLap, tdS1, tdS2, tdS3, tdTime, tdDelta);
      this.pauseLapsTbodyEl.appendChild(tr);
    }

    // 방금 완료한 최신 랩이 바로 보이도록 스크롤을 하단으로 이동
    this.pauseLapsTableWrapEl.scrollTop = this.pauseLapsTableWrapEl.scrollHeight;
  }

  private openSettingsFromPause(): void {
    this.pauseMenuOpen = false;
    this.pauseModal.classList.add('hidden');
    this.settingsOpenedFromPause = true;
    this.setSettingsOpen(true);
  }

  private closeSettingsModal(): void {
    this.setSettingsOpen(false);
    if (this.settingsOpenedFromPause) {
      this.settingsOpenedFromPause = false;
      this.setPauseMenuOpen(true);
    }
  }

  private setSettingsOpen(open: boolean): void {
    this.settingsOpen = open;
    this.capturingAction = null;
    this.capturingGamepadAction = null;
    this.capturingTriggerRole = null;
    this.capturingTriggerBaseline = null;
    this.settingsModal.classList.toggle('hidden', !open);
    this.refreshKeybindButtons();
    this.refreshGamepadBindButtons();
    this.callbacks.onPauseStateChanged(this.isAnyMenuOpen());
  }

  private buildKeybindRows(): void {
    this.keybindListEl.innerHTML = '';
    this.keybindButtons.clear();

    for (const action of KEY_ACTION_ORDER) {
      const row = document.createElement('div');
      row.className = 'keybind-row';

      const label = document.createElement('span');
      label.className = 'keybind-label';
      label.textContent = KEY_ACTION_LABELS[action];

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'keybind-btn';
      btn.addEventListener('click', () => {
        this.capturingAction = this.capturingAction === action ? null : action;
        this.refreshKeybindButtons();
      });

      row.append(label, btn);
      this.keybindListEl.appendChild(row);
      this.keybindButtons.set(action, btn);
    }
  }

  /** 게임패드 7개 액션 버튼 매핑 행을 생성한다. */
  private buildGamepadBindRows(): void {
    this.gpBindListEl.innerHTML = '';
    this.gpBindButtons.clear();

    for (const action of GAMEPAD_ACTION_ORDER) {
      const row = document.createElement('div');
      row.className = 'keybind-row';

      const label = document.createElement('span');
      label.className = 'keybind-label';
      label.textContent = GAMEPAD_ACTION_LABELS[action];

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'keybind-btn';
      btn.addEventListener('click', () => {
        this.capturingTriggerRole = null;
        this.capturingTriggerBaseline = null;
        if (this.capturingGamepadAction === action) {
          this.capturingGamepadAction = null;
        } else {
          this.capturingGamepadAction = action;
          this.capturingGamepadBaseline = this.captureCurrentlyHeldGamepadButtons();
        }
        this.refreshGamepadBindButtons();
      });

      row.append(label, btn);
      this.gpBindListEl.appendChild(row);
      this.gpBindButtons.set(action, btn);
    }
  }

  /** 가속/브레이크 아날로그 트리거 캘리브레이션 대기를 시작하거나 취소한다. */
  private toggleTriggerCapture(role: 'throttle' | 'brake'): void {
    this.capturingGamepadAction = null;
    if (this.capturingTriggerRole === role) {
      this.capturingTriggerRole = null;
      this.capturingTriggerBaseline = null;
    } else {
      this.capturingTriggerRole = role;
      const gp = findActiveGamepad();
      this.capturingTriggerBaseline = gp
        ? {
            axes: gp.axes.map((v) => v ?? 0),
            buttons: gp.buttons.map((b) => b?.value ?? 0),
          }
        : { axes: [], buttons: [] };
    }
    this.refreshGamepadBindButtons();
  }

  /** 버튼 캡처 시작 시점에 이미 눌려 있는 패드 버튼(예: A 버튼 클릭)을 기준점으로 기록한다. */
  private captureCurrentlyHeldGamepadButtons(): Set<number> {
    const held = new Set<number>();
    const gp = findActiveGamepad();
    if (!gp) return held;
    for (let i = 0; i < gp.buttons.length; i++) {
      if (gp.buttons[i]?.pressed) held.add(i);
    }
    return held;
  }

  private assignKeyToAction(action: KeyAction, newCode: string): void {
    const prevCode = this.bindings[action];
    for (const other of KEY_ACTION_ORDER) {
      if (other !== action && this.bindings[other] === newCode) {
        this.bindings[other] = prevCode;
      }
    }
    this.bindings[action] = newCode;
    this.capturingAction = null;
    saveKeyBindings(this.bindings);
    this.callbacks.onBindingsChanged({ ...this.bindings });
    this.refreshBindingsDisplay();
  }

  private resetDefaultBindings(): void {
    this.bindings = { ...DEFAULT_KEY_BINDINGS };
    this.capturingAction = null;
    saveKeyBindings(this.bindings);
    this.callbacks.onBindingsChanged({ ...this.bindings });
    this.refreshBindingsDisplay();
  }

  private resetDefaultGamepadSettings(): void {
    this.gamepadSettings = cloneGamepadSettings(DEFAULT_GAMEPAD_SETTINGS);
    this.capturingGamepadAction = null;
    this.capturingTriggerRole = null;
    this.capturingTriggerBaseline = null;
    this.commitGamepadSettings();
  }

  /** 공용 주행 조작 보정 버튼 활성 상태 및 설명 문구를 동기화한다. */
  private refreshDrivingAssistUi(): void {
    for (const btn of this.assistPillButtons) {
      btn.classList.toggle('active', btn.dataset.assist === this.drivingAssist);
    }
    this.assistBarDescEl.textContent = DRIVING_ASSIST_DESCRIPTIONS[this.drivingAssist];
  }

  private commitGamepadSettings(): void {
    saveGamepadSettings(this.gamepadSettings);
    this.callbacks.onGamepadSettingsChanged(cloneGamepadSettings(this.gamepadSettings));
    this.refreshGamepadControlsDisplay();
    this.refreshHintBanner(this.lastDisplayedDevice);
  }

  private refreshKeybindButtons(): void {
    for (const action of KEY_ACTION_ORDER) {
      const btn = this.keybindButtons.get(action);
      if (!btn) continue;
      if (this.capturingAction === action) {
        btn.textContent = '키를 누르세요...';
        btn.classList.add('listening');
      } else {
        btn.textContent = formatKeyCode(this.bindings[action]);
        btn.classList.remove('listening');
      }
    }
  }

  private refreshGamepadBindButtons(): void {
    if (this.capturingTriggerRole === 'throttle') {
      this.btnGpBindThrottle.textContent = '트리거를 끝까지 밟으세요...';
      this.btnGpBindThrottle.classList.add('listening');
    } else {
      this.btnGpBindThrottle.textContent = formatTriggerSource(
        this.gamepadSettings.throttleTrigger,
        'throttle'
      );
      this.btnGpBindThrottle.classList.remove('listening');
    }

    if (this.capturingTriggerRole === 'brake') {
      this.btnGpBindBrake.textContent = '트리거를 끝까지 밟으세요...';
      this.btnGpBindBrake.classList.add('listening');
    } else {
      this.btnGpBindBrake.textContent = formatTriggerSource(
        this.gamepadSettings.brakeTrigger,
        'brake'
      );
      this.btnGpBindBrake.classList.remove('listening');
    }

    for (const action of GAMEPAD_ACTION_ORDER) {
      const btn = this.gpBindButtons.get(action);
      if (!btn) continue;
      if (this.capturingGamepadAction === action) {
        btn.textContent = '패드 버튼 입력...';
        btn.classList.add('listening');
      } else {
        btn.textContent = formatGamepadButton(this.gamepadSettings.buttonBindings[action]);
        btn.classList.remove('listening');
      }
    }
  }

  private refreshGamepadControlsDisplay(): void {
    this.gpDeadzoneInput.value = this.gamepadSettings.deadzone.toFixed(2);
    this.gpDeadzoneValEl.textContent = this.gamepadSettings.deadzone.toFixed(2);

    this.gpTriggerDeadzoneInput.value = this.gamepadSettings.triggerDeadzone.toFixed(2);
    this.gpTriggerDeadzoneValEl.textContent = this.gamepadSettings.triggerDeadzone.toFixed(2);

    this.gpExponentInput.value = this.gamepadSettings.steeringExponent.toFixed(2);
    this.gpExponentValEl.textContent = this.gamepadSettings.steeringExponent.toFixed(2);

    this.btnGpRumbleToggle.textContent = this.gamepadSettings.rumbleEnabled ? '진동 ON' : '진동 OFF';
    this.btnGpRumbleToggle.classList.toggle('active', this.gamepadSettings.rumbleEnabled);

    this.btnGpDigitalSmooth.textContent = this.gamepadSettings.digitalTriggerSmoothing
      ? '보정 ON'
      : '보정 OFF';
    this.btnGpDigitalSmooth.classList.toggle(
      'active',
      this.gamepadSettings.digitalTriggerSmoothing
    );

    this.gpRumbleStrengthInput.value = this.gamepadSettings.rumbleStrength.toFixed(2);
    this.gpRumbleStrengthValEl.textContent = `${Math.round(this.gamepadSettings.rumbleStrength * 100)}%`;

    this.refreshGamepadBindButtons();
  }

  private refreshBindingsDisplay(): void {
    this.refreshKeybindButtons();

    const k = (act: KeyAction) => formatKeyCode(this.bindings[act]);
    this.btnCam.textContent = `CAM [${k('camera')}]`;
    this.btnLine.textContent = `${this.btnLine.classList.contains('active') ? 'LINE ON' : 'LINE OFF'} [${k('brakingLine')}]`;
    this.btnReset.textContent = `RESET [${k('reset')}]`;
    this.pitTireLabelEl.textContent = `타이어 [${k('pitTire')}]`;

    this.refreshHintBanner(this.lastDisplayedDevice);
  }

  private refreshHintBanner(device: 'keyboard' | 'gamepad'): void {
    if (device === 'gamepad') {
      const gb = this.gamepadSettings.buttonBindings;
      const g = (act: GamepadButtonAction) => formatGamepadButton(gb[act]);
      const thrLabel = formatTriggerSource(this.gamepadSettings.throttleTrigger, 'throttle');
      const brkLabel = formatTriggerSource(this.gamepadSettings.brakeTrigger, 'brake');
      this.hintBanner.innerHTML =
        `<strong>GAMEPAD:</strong> ` +
        `${thrLabel} 가속 · ${brkLabel} 브레이크 · L스틱 조향 · ` +
        `${g('camera')} 시점 · ${g('brakingLine')} 라인 · ${g('gearMode')} 변속(${g('shiftUp')}/${g('shiftDown')}) · ` +
        `${g('reset')} 복귀 · ${g('pause')} 메뉴`;
      return;
    }

    const k = (act: KeyAction) => formatKeyCode(this.bindings[act]);
    this.hintBanner.innerHTML =
      `<strong>CONTROLS:</strong> ` +
      `${k('throttle')} 가속 · ${k('brake')} 브레이크 · ${k('steerLeft')}/${k('steerRight')} 조향 · ` +
      `${k('camera')} 시점 · ${k('brakingLine')} 라인 · ${k('gearMode')} 자동/수동(${k('shiftUp')}/${k('shiftDown')}) · ` +
      `${k('reset')} 복귀 · ESC 일시정지 메뉴 ` +
      `<span class="audio-hint">(아무 키나 클릭 시 엔진 사운드 활성화)</span>`;
  }

  /** 서킷 변경 시 HUD 상단 타이틀, 섹터 구분선, 미니맵 경로를 새 트랙으로 갱신한다. */
  public setTrack(track: TrackSpline): void {
    this.sectors = track.definition.sectors;
    this.circuitShortName = track.definition.shortName;
    this.circuitTitleEl.textContent = this.circuitShortName;
    this.prepareMinimap(track);
  }

  private prepareMinimap(track: TrackSpline): void {
    this.minimapPoints.length = 0;
    const w = this.minimapCanvas.width;
    const h = this.minimapCanvas.height;
    const pad = 16;

    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;

    for (const s of track.samples) {
      if (s.position.x < minX) minX = s.position.x;
      if (s.position.x > maxX) maxX = s.position.x;
      if (s.position.z < minZ) minZ = s.position.z;
      if (s.position.z > maxZ) maxZ = s.position.z;
    }

    const spanX = maxX - minX || 1;
    const spanZ = maxZ - minZ || 1;
    const scale = Math.min((w - pad * 2) / spanX, (h - pad * 2) / spanZ);
    const offsetX = (w - spanX * scale) / 2;
    const offsetY = (h - spanZ * scale) / 2;

    this.minimapTransform = { minX, minZ, scale, offsetX, offsetY };
    for (let i = 0; i < track.samples.length; i += 4) {
      const p = track.samples[i].position;
      this.minimapPoints.push({
        x: offsetX + (p.x - minX) * scale,
        y: offsetY + (p.z - minZ) * scale,
      });
    }
    // 피트 출구 합류 지점(s = +95m) 좌표 저장
    const pitExitIdx = Math.min(
      track.samples.length - 1,
      Math.max(0, Math.round((95 / track.totalLength) * track.samples.length))
    );
    const pe = track.samples[pitExitIdx]?.position;
    this.minimapPitExitPoint = pe
      ? { x: offsetX + (pe.x - minX) * scale, y: offsetY + (pe.z - minZ) * scale }
      : null;
  }

  public fadeHintBanner(): void {
    this.hintBanner.classList.add('faded');
  }

  public setLineButtonActive(active: boolean): void {
    this.btnLine.classList.toggle('active', active);
    this.btnLine.textContent = `${active ? 'LINE ON' : 'LINE OFF'} [${formatKeyCode(this.bindings.brakingLine)}]`;
  }

  public setMuteButtonState(muted: boolean): void {
    this.pauseAudioLabelEl.textContent = muted ? '사운드: OFF' : '사운드: ON';
    this.btnAudioMuteToggle.textContent = muted ? '사운드 OFF (음소거)' : '사운드 ON';
    this.btnAudioMuteToggle.classList.toggle('active', !muted);
  }

  public update(
    snapshot: SessionSnapshot,
    cameraMode: CameraMode,
    activeDevice: 'keyboard' | 'gamepad'
  ): void {
    const car = snapshot.player.physics.state;
    const isFullRace = snapshot.mode === 'FULL_RACE';
    const isQuick = snapshot.mode === 'QUICK_RACE' || isFullRace;
    const modeLabel = isFullRace ? 'FULL RACE' : 'QUICK RACE';
    this.latestIsTimeTrial = !isQuick;
    this.latestPracticeLaps = snapshot.practiceLaps;

    // 일시정지 메뉴 내 현재 세션 표시 및 재시작 버튼 문구 동기화
    if (!isQuick) {
      this.pauseSubtitleEl.textContent = `TIME TRIAL · ${this.circuitShortName}`;
      this.pauseRestartLabelEl.textContent = '타임 트라이얼 재시작';
    } else if (snapshot.phase === 'QUALIFYING') {
      const qLabel = snapshot.qualiRound > 0 ? `Q${snapshot.qualiRound}` : 'QUALI';
      this.pauseSubtitleEl.textContent = `${modeLabel} · ${this.circuitShortName} · ${qLabel}`;
      this.pauseRestartLabelEl.textContent = '퀄리파잉 재시작';
    } else {
      this.pauseSubtitleEl.textContent = `${modeLabel} · ${this.circuitShortName} · LAP ${Math.min(car.lap, snapshot.raceLaps)}/${snapshot.raceLaps}`;
      this.pauseRestartLabelEl.textContent = '본 레이스 재시작';
    }

    this.lapEl.textContent =
      isQuick && snapshot.phase === 'RACING'
        ? `${Math.min(car.lap, snapshot.raceLaps)}/${snapshot.raceLaps}`
        : String(car.lap);
    this.currentLapEl.textContent = formatTime(car.currentLapTime);
    const showInvalid = !isQuick && car.currentLapInvalid;
    this.hudLapInvalidEl.classList.toggle('hidden', !showInvalid);
    this.currentLapEl.classList.toggle('invalid-lap-time', showInvalid);
    this.bestLapEl.textContent = car.bestLapTime !== null ? formatTime(car.bestLapTime) : '--:--.---';
    this.lastLapEl.textContent = car.lastLapTime !== null ? formatTime(car.lastLapTime) : '--:--.---';

    const deltaSec = snapshot.playerLiveDeltaSec;
    if (deltaSec !== null) {
      const toneCls =
        deltaSec <= -0.005
          ? 'delta-faster'
          : deltaSec >= 0.005
            ? 'delta-slower'
            : 'delta-neutral';
      this.deltaEl.textContent = formatDelta(deltaSec);
      this.deltaEl.className = `delta-badge mono ${toneCls}`;
    } else {
      this.deltaEl.textContent = '--.---';
      this.deltaEl.className = 'delta-badge mono delta-neutral';
    }

    this.updateSectorPill(
      this.s1El,
      1,
      snapshot.playerSectorTimes[0],
      snapshot.playerSectorStatuses[0]
    );
    this.updateSectorPill(
      this.s2El,
      2,
      snapshot.playerSectorTimes[1],
      snapshot.playerSectorStatuses[1]
    );
    this.updateSectorPill(
      this.s3El,
      3,
      snapshot.playerSectorTimes[2],
      snapshot.playerSectorStatuses[2]
    );

    const surf = SURFACE_LABEL[car.surface];
    this.surfaceEl.textContent = surf.text;
    this.surfaceEl.className = `surface-badge ${surf.cls}`;
    // 레이스 모드에서는 좌측 중복 날씨·정상 아스팔트 노면 표기를 숨겨 HUD 겹침/소음을 줄인다 (이탈 시에만 노면 경고 표시)
    this.hudSurfaceRowEl.classList.toggle('hidden', isQuick && car.surface === 'asphalt');
    this.hudTtWeatherRowEl.classList.toggle('hidden', isQuick);

    const wBadge = formatWeatherBadge(snapshot.weather);
    this.ttWeatherEl.textContent = wBadge.label;
    this.ttWeatherEl.className = `weather-badge ${wBadge.cls}`;

    this.cameraBadgeEl.textContent = `CAM: ${cameraMode === 'TOP' ? 'TOP VIEW' : cameraMode === 'TCAM' ? 'T-CAM' : 'CHASE'}`;
    this.inputBadgeEl.textContent = activeDevice === 'gamepad' ? 'GAMEPAD' : 'KEYBOARD';
    this.inputBadgeEl.classList.toggle('gamepad-active', activeDevice === 'gamepad');

    if (activeDevice !== this.lastDisplayedDevice) {
      this.lastDisplayedDevice = activeDevice;
      this.refreshHintBanner(activeDevice);
    }

    this.speedEl.textContent = String(Math.round(car.speedMps * 3.6));
    this.gearEl.textContent = car.gear === -1 ? 'R' : car.gear === 0 ? 'N' : String(car.gear);
    this.gearModeEl.textContent = car.autoGear ? 'AUTO' : 'MANUAL';
    this.btnGearMode.textContent = `${car.autoGear ? 'AUTO' : 'MANUAL'} [${formatKeyCode(this.bindings.gearMode)}]`;
    this.btnGearMode.classList.toggle('active', !car.autoGear);

    this.throttleBarEl.style.height = `${Math.round(car.throttle * 100)}%`;
    this.brakeBarEl.style.height = `${Math.round(car.brake * 100)}%`;

    const rpmFrac = Math.max(0, Math.min(1, (car.rpm - 4500) / 9000));
    const litCount = Math.round(rpmFrac * 15);
    for (let i = 0; i < 15; i++) {
      const led = this.rpmLedEls[i];
      if (i < litCount) {
        led.className =
          i < 5 ? 'rpm-led on-green' : i < 10 ? 'rpm-led on-red' : 'rpm-led on-blue';
      } else {
        led.className = 'rpm-led';
      }
    }

    // Quick Race specific panels & Time Trial 알림
    this.hintBanner.classList.toggle('hidden', isQuick);
    if (!isQuick && snapshot.alert) {
      this.hudTtAlertEl.textContent = snapshot.alert.text;
      this.hudTtAlertEl.className = `tt-alert ${snapshot.alert.tone}`;
    } else {
      this.hudTtAlertEl.className = 'tt-alert hidden';
    }
    const isPodium = snapshot.phase === 'PODIUM';
    const isSpectate = snapshot.phase === 'POST_RACE_SPECTATE';
    const isTimedQuali =
      snapshot.mode === 'FULL_RACE' &&
      snapshot.phase === 'QUALIFYING' &&
      snapshot.qualiState.mode === 'TIMED';
    const inQualiGarage = isTimedQuali && snapshot.qualiState.subPhase === 'GARAGE';
    const inQualiTrack = isTimedQuali && !inQualiGarage;

    this.hudTopLeftEl.classList.toggle('hidden', isPodium || inQualiGarage);
    // 개러지 대기 중에도 트랙 상황 확인용 라이브 맵을 표시한다
    this.hudTopRightEl.classList.toggle('hidden', isPodium);
    this.hudTopRightEl.classList.toggle('garage-map', inQualiGarage);
    this.statusBadgesEl.classList.toggle('hidden', inQualiGarage);
    this.garageMapHeadEl.classList.toggle('hidden', !inQualiGarage);
    this.garageMapLegendEl.classList.toggle('hidden', !inQualiGarage);
    if (inQualiGarage) {
      const cnt = snapshot.qualiState.carsOnTrackCount;
      this.gmDensityEl.textContent =
        cnt <= 2 ? `클린 에어 · ${cnt}대` : cnt <= 6 ? `보통 · ${cnt}대` : `트래픽 혼잡 · ${cnt}대`;
      this.gmDensityEl.className = `gm-density ${cnt <= 2 ? 'clean' : cnt <= 6 ? 'moderate' : 'busy'}`;
    }
    this.hudBottomCenterEl.classList.toggle('hidden', isPodium || isSpectate || inQualiGarage);
    this.qualiGarageEl.classList.toggle('hidden', !inQualiGarage);
    this.qualiTrackBarEl.classList.toggle('hidden', !inQualiTrack);

    if (inQualiGarage) {
      const qs = snapshot.qualiState;
      const mins = Math.floor(qs.timeRemainingSec / 60);
      const secs = Math.floor(qs.timeRemainingSec % 60);
      this.qgRoundBadgeEl.textContent = `Q${qs.round}`;
      this.qgTimerEl.textContent = `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
      this.qgEvoEl.textContent = `트랙 진화 +${(qs.trackEvolution01 * 1.8).toFixed(1)}%`;
      this.qgWeatherEl.textContent = formatWeatherBadge(snapshot.weather).label;
      this.qgOnTrackEl.textContent = `트랙 주행 ${qs.carsOnTrackCount}대`;
      const isMulti = this.netRole !== 'solo';
      this.btnQgX1.classList.toggle('hidden', isMulti);
      this.btnQgX5.classList.toggle('hidden', isMulti);
      this.btnQgX15.classList.toggle('hidden', isMulti);
      this.btnQgX1.classList.toggle('active', qs.timeScale === 1);
      this.btnQgX5.classList.toggle('active', qs.timeScale === 5);
      this.btnQgX15.classList.toggle('active', qs.timeScale === 15);
      const isEliminated = snapshot.player.qualiEliminatedRound > 0;
      (this.btnQgGoOut as HTMLButtonElement).disabled = isEliminated;
      this.btnQgGoOut.textContent = isEliminated
        ? `❌ Q${snapshot.player.qualiEliminatedRound} 탈락 · 다음 라운드 대기 중`
        : '🚦 피트 출차 · 트랙 진입';
      if (isMulti) {
        (this.btnQgSkip as HTMLButtonElement).disabled = isEliminated;
        this.btnQgSkip.classList.toggle('active', snapshot.playerVotedQualiSkip);
        this.btnQgSkip.textContent = `${snapshot.playerVotedQualiSkip ? '스킵 동의 취소' : '퀄리 스킵 동의'} (${snapshot.qualiSkipVoteCount}/${snapshot.qualiSkipRequired})`;
      } else {
        (this.btnQgSkip as HTMLButtonElement).disabled = false;
        this.btnQgSkip.classList.remove('active');
        this.btnQgSkip.textContent = '라운드 종료';
      }

      const fitted = snapshot.weekendTires.find((s) => s.fitted);
      this.qgFittedLabelEl.textContent = fitted
        ? `장착: ${fitted.label} ${TIRE_COMPOUND_SPECS[fitted.compound].label} (${fitted.used ? `${Math.round(fitted.life * 100)}%` : 'NEW'})`
        : '타이어 선택';

      const gridKey = snapshot.weekendTires
        .map((s) => `${s.id}:${s.fitted ? 1 : 0}:${s.used ? 1 : 0}:${Math.round(s.life * 100)}`)
        .join('|');
      if (gridKey !== this.lastQualiTireGridKey) {
        this.lastQualiTireGridKey = gridKey;
        const frag = document.createDocumentFragment();
        for (const s of snapshot.weekendTires) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = `qg-tire-chip ${s.compound}${s.fitted ? ' fitted' : ''}${s.used ? ' used' : ''}`;
          btn.textContent = s.used ? `${s.label} ${Math.round(s.life * 100)}%` : `${s.label} NEW`;
          btn.addEventListener('click', () => this.callbacks.onQualiSelectTireSet(s.id));
          frag.appendChild(btn);
        }
        this.qgTireGridEl.replaceChildren(frag);
      }
    } else if (inQualiTrack) {
      const qs = snapshot.qualiState;
      this.qtRunStageEl.textContent =
        qs.subPhase === 'PIT_OUT'
          ? 'PIT EXIT'
          : qs.subPhase === 'PIT_IN'
            ? 'PIT IN'
            : qs.subPhase === 'CHECKERED'
              ? 'CHECKERED · FINAL LAP'
              : qs.runStage === 'OUT_LAP'
                ? 'OUT LAP'
                : 'HOT LAP';
    }

    this.raceControlEl.classList.toggle(
      'hidden',
      !isQuick ||
        inQualiGarage ||
        snapshot.phase === 'QUALI_RESULTS' ||
        snapshot.phase === 'PODIUM' ||
        snapshot.phase === 'RACE_RESULTS'
    );

    const showTower =
      isQuick &&
      (snapshot.phase === 'GRID_LIGHTS' ||
        snapshot.phase === 'RACING' ||
        isSpectate ||
        isTimedQuali);
    this.timingTowerEl.classList.toggle('hidden', !showTower);
    if (showTower) {
      if (this.towerTick % 6 === 0) {
        this.renderTimingTower(snapshot.racers, isQuick, isTimedQuali);
      }
      this.towerTick++;
    }

    // 5 Red Lights Overlay
    const showLights = isQuick && snapshot.phase === 'GRID_LIGHTS';
    this.startLightsEl.classList.toggle('hidden', !showLights);
    if (showLights) {
      for (let i = 0; i < 5; i++) {
        this.lightBulbs[i].classList.toggle('lit', i < snapshot.lightsCount);
      }
      this.lightsCaptionEl.textContent = snapshot.jumpStartTriggered
        ? `JUMP START! +${snapshot.jumpStartPenaltySec}.0s · 출력 제한`
        : snapshot.lightsCount === 5
          ? 'READY FOR LIGHTS OUT...'
          : 'HOLD FOR LIGHTS OUT';
    }

    // Race Control Banner
    if (isQuick) {
      this.updateRaceControlBanner(snapshot);
    }

    // 우측 레이더 상단 F1 차량 부위별 온도/상태 다이어그램 갱신
    const showCarThermal =
      isQuick &&
      !inQualiGarage &&
      !isPodium &&
      !isSpectate &&
      (snapshot.phase === 'QUALIFYING' ||
        snapshot.phase === 'GRID_LIGHTS' ||
        snapshot.phase === 'RACING');
    this.carThermalWrapEl.classList.toggle('hidden', !showCarThermal);
    if (showCarThermal) {
      const trkC = Math.round(snapshot.weather.trackTempC);
      this.ctTrkEl.textContent = `TRK ${trkC}°C`;
      this.ctTrkEl.className = `car-thermal-trk${trkC >= 42 ? ' warm' : trkC <= 20 ? ' cold' : ''}`;

      const updateWheelDiagram = (rectEl: HTMLElement, textEl: HTMLElement, temp: number): void => {
        rectEl.setAttribute('fill', getTireThermalColor(temp, car.tireCompound));
        textEl.textContent = `${Math.round(temp)}°`;
      };
      updateWheelDiagram(this.ctTireFlEl, this.ctValFlEl, car.wheelTemps.fl);
      updateWheelDiagram(this.ctTireFrEl, this.ctValFrEl, car.wheelTemps.fr);
      updateWheelDiagram(this.ctTireRlEl, this.ctValRlEl, car.wheelTemps.rl);
      updateWheelDiagram(this.ctTireRrEl, this.ctValRrEl, car.wheelTemps.rr);

      const brkC = Math.round(car.brakeTempC);
      const brkColor = getBrakeThermalColor(car.brakeTempC);
      this.ctBrkFlEl.setAttribute('fill', brkColor);
      this.ctBrkFrEl.setAttribute('fill', brkColor);
      this.ctBrkRlEl.setAttribute('fill', brkColor);
      this.ctBrkRrEl.setAttribute('fill', brkColor);
      this.ctBrkFlEl.classList.toggle('ct-fault-pulse', brkC >= 820 || car.machineTrouble.kind === 'brake_fade');
      this.ctBrkFrEl.classList.toggle('ct-fault-pulse', brkC >= 820 || car.machineTrouble.kind === 'brake_fade');
      this.ctBrkValEl.textContent = `BRK ${brkC}°`;
      this.ctBrkValEl.className =
        brkC >= 820 || car.machineTrouble.kind === 'brake_fade'
          ? 'danger'
          : brkC >= 700
            ? 'warn'
            : '';

      const engC = Math.round(car.engineTempC);
      const puColor = getEngineThermalColor(car.engineTempC);
      this.ctPuEl.setAttribute('fill', puColor);
      this.ctPuEl.classList.toggle('ct-fault-pulse', engC >= 122 || car.machineTrouble.kind === 'engine_overheat');
      this.ctPuValEl.textContent = `PU ${engC}°`;
      this.ctPuValEl.className =
        engC >= 122 || car.machineTrouble.kind === 'engine_overheat'
          ? 'danger'
          : engC >= 114
            ? 'warn'
            : '';

      const gbxFault = car.machineTrouble.kind === 'gearbox_stuck';
      this.ctGbxEl.setAttribute('fill', gbxFault ? '#ef4444' : '#475569');
      this.ctGbxEl.classList.toggle('ct-fault-pulse', gbxFault);

      const wingRatio = Math.min(1, car.frontWingDamage / 0.4);
      this.ctWingEl.setAttribute(
        'fill',
        car.retired || wingRatio >= 0.5 ? '#ef4444' : wingRatio > 0.05 ? '#f59e0b' : '#22c55e'
      );

      const drsFault =
        car.machineTrouble.kind === 'drs_stuck_open' ||
        car.machineTrouble.kind === 'drs_stuck_closed';
      this.ctDrsEl.setAttribute(
        'fill',
        drsFault ? '#ef4444' : car.drsActive ? '#22d3ee' : '#475569'
      );
      this.ctDrsEl.classList.toggle('ct-fault-pulse', drsFault);
    }

    // Quick/Full Race Tire / Wing / Track Limits / Penalty / Trouble telemetry
    const showQuickTel =
      isQuick &&
      (snapshot.phase === 'QUALIFYING' ||
        snapshot.phase === 'GRID_LIGHTS' ||
        snapshot.phase === 'RACING');
    this.quickTelemetryEl.classList.toggle('hidden', !showQuickTel);
    if (showQuickTel) {
      const tr = car.machineTrouble;
      if (tr.kind !== 'none') {
        const rem = Math.max(0, Math.ceil(tr.remainingSec));
        const label =
          tr.kind === 'gearbox_stuck'
            ? `미션 ${tr.stuckGear}단 고착 (리프트/수동변속)`
            : tr.kind === 'brake_fade'
              ? '브레이크 과열 (제동력 저하)'
              : tr.kind === 'engine_overheat'
                ? '파워유닛 과열 (출력 제한)'
                : tr.kind === 'drs_stuck_open'
                  ? 'DRS 개방 고착 (강제제동 복구)'
                  : 'DRS 일시 불량';
        this.troublePillEl.textContent = `${label} ${rem}s`;
        this.troublePillEl.classList.remove('hidden');
      } else {
        this.troublePillEl.classList.add('hidden');
      }

      const tirePct = Math.round(car.tireLife * 100);
      const compShort = TIRE_COMPOUND_SPECS[car.tireCompound].short;
      const baseTireText = `[${compShort}] TIRE ${tirePct}%`;
      const stateTag =
        car.aquaplaning >= 0.25
          ? ' · AQUA'
          : car.tireDirt >= 0.25
            ? ' · DIRTY'
            : tirePct <= 30
              ? ' · CLIFF'
              : '';
      this.tireLifeEl.textContent = `${baseTireText}${stateTag}`;
      this.tireLifeEl.className = `qt-pill${
        tirePct <= 30 || car.aquaplaning >= 0.25
          ? ' danger'
          : tirePct <= 60 || car.tireDirt >= 0.25
            ? ' warn'
            : ''
      }`;

      const dmgPct = Math.round((car.frontWingDamage / 0.4) * 100);
      this.wingStatusEl.textContent = car.retired
        ? 'DNF'
        : dmgPct <= 5
          ? 'WING OK'
          : `WING -${dmgPct}%`;
      this.wingStatusEl.className = `qt-pill${car.retired || dmgPct >= 50 ? ' danger' : dmgPct > 5 ? ' warn' : ''}`;

      const tlWarn = car.trackLimitWarnings;
      this.trackLimitsPillEl.textContent = tlWarn > 4 ? `TL ${tlWarn} (PEN)` : `TL ${tlWarn}/4`;
      this.trackLimitsPillEl.className =
        tlWarn >= 5
          ? 'qt-pill danger'
          : tlWarn === 4
            ? 'qt-pill caution'
            : tlWarn >= 1
              ? 'qt-pill warn'
              : 'qt-pill';

      const slowRem = snapshot.penaltySlowdownRemainingSec;
      if (slowRem > 0.05) {
        this.penaltyPillEl.textContent =
          car.penaltySeconds > 0
            ? `LIMIT ${slowRem.toFixed(1)}s · PEN +${car.penaltySeconds}s`
            : `POWER LIMIT ${slowRem.toFixed(1)}s`;
        this.penaltyPillEl.className = 'qt-pill danger';
      } else {
        this.penaltyPillEl.textContent = `PEN +${car.penaltySeconds}s`;
        this.penaltyPillEl.className = `qt-pill${car.penaltySeconds > 0 ? ' danger' : ''}`;
      }
    }

    // 퀵·풀 레이스 피트 전략 컨트롤(우측 상단 미니맵 하단) & 4단계 피트스톱 오버레이 갱신
    const showPitControls = isQuick && snapshot.phase === 'RACING' && !car.retired;
    this.pitControlsEl.classList.toggle('hidden', !showPitControls);
    if (showPitControls) {
      const pit = snapshot.player.pit;
      const inPit = pit.stage !== 'NONE';
      const mandatoryActive = snapshot.raceLaps >= 2;
      this.pitMandatoryEl.classList.toggle('hidden', !mandatoryActive);
      if (mandatoryActive) {
        const done = pit.pitStopsCompleted >= 1;
        const remLaps = Math.max(0, snapshot.raceLaps - car.lap);
        this.pitMandatoryEl.textContent = done
          ? `의무 피트 완료 (${pit.pitStopsCompleted}회)`
          : '의무 피트 0/1';
        this.pitMandatoryEl.className = `pit-mandatory-badge${
          done ? ' done' : remLaps <= 1 ? ' urgent' : ''
        }`;
      }
      const boxKey = formatKeyCode(this.bindings.pitBox);
      this.btnPitBox.textContent = inPit
        ? 'IN PIT'
        : pit.requested
          ? `BOX 예약됨 [${boxKey}]`
          : `BOX [${boxKey}]`;
      this.btnPitBox.classList.toggle('box-active', pit.requested || inPit);
      this.pitTireLabelEl.textContent = `타이어 [${formatKeyCode(this.bindings.pitTire)}]`;
      for (const btn of this.pitTireBtns) {
        const comp = btn.dataset.pitTire as TireCompound | undefined;
        btn.classList.toggle('active', comp === pit.nextCompound);
        if (comp && snapshot.weekendTireSummary) {
          const avail = snapshot.weekendTireSummary[comp]?.availableForPit ?? 0;
          btn.textContent = `${TIRE_COMPOUND_SPECS[comp].short}${avail}`;
          btn.classList.toggle('depleted', avail === 0);
        } else if (comp) {
          btn.textContent = TIRE_COMPOUND_SPECS[comp].short;
          btn.classList.remove('depleted');
        }
      }

      const strat = snapshot.pitStrategy;
      const showStrat = Boolean(strat.options && !inPit && snapshot.raceLaps >= 2);
      this.pitStrategyEl.classList.toggle('hidden', !showStrat);
      if (showStrat && strat.options) {
        const [opt1, opt2] = strat.options;
        const k1 = formatKeyCode(this.bindings.strategy1);
        const k2 = formatKeyCode(this.bindings.strategy2);
        const isUrgent =
          strat.triggerReason !== 'initial' && strat.triggerReason !== 'position_shift';

        this.pitStratHeadEl.textContent = strat.manualOverride
          ? '수동 제어 (MANUAL)'
          : strat.selectedId !== null
            ? `PLAN ${strat.selectedId === 1 ? 'A' : 'B'} 예약됨${strat.customTireOverride ? ' · 타이어 변경' : ''}`
            : isUrgent
              ? '긴급 전략 제안'
              : '팀 전략 제안';
        this.pitStratHeadEl.className = `pit-strat-head${strat.manualOverride ? ' manual' : ''}`;

        const cliffSuffix =
          strat.predictedCliffLap !== null &&
          strat.predictedCliffLap !== undefined &&
          strat.predictedCliffLap < snapshot.raceLaps
            ? ` · 절벽 ~L${strat.predictedCliffLap}`
            : '';
        const contextText = strat.contextSummary
          ? `${strat.contextSummary}${cliffSuffix}`
          : cliffSuffix.replace(/^ · /, '');

        if (contextText) {
          this.pitStratContextEl.textContent = contextText;
          this.pitStratContextEl.classList.remove('hidden');
        } else {
          this.pitStratContextEl.classList.add('hidden');
        }

        const renderStrategyBtn = (
          btn: HTMLButtonElement,
          keyLabel: string,
          opt: typeof opt1,
          selected: boolean
        ): void => {
          const short = TIRE_COMPOUND_SPECS[opt.compound].short;
          const codeShort = opt.code === 'PLAN A' ? 'A' : 'B';
          const mainSpan = document.createElement('span');
          mainSpan.className = 'pit-strat-main';
          mainSpan.textContent = `[${keyLabel}] ${codeShort} · L${opt.targetLap} ${short} (${opt.label})`;

          const metaParts: HTMLElement[] = [];
          if (opt.rejoinPos !== undefined) {
            const rejoinSpan = document.createElement('span');
            const trafficTag = opt.rejoinTraffic ?? 'clean';
            const trafficKo =
              trafficTag === 'clean' ? '클린' : trafficTag === 'moderate' ? '보통' : '트래픽';
            rejoinSpan.className = `strat-traffic-${trafficTag}`;
            rejoinSpan.textContent = `→ P${opt.rejoinPos} ${trafficKo}`;
            metaParts.push(rejoinSpan);
          }
          if (opt.stopsHint) {
            const stopSpan = document.createElement('span');
            stopSpan.textContent = opt.stopsHint;
            metaParts.push(stopSpan);
          }
          if (opt.tireStockTag) {
            const stockSpan = document.createElement('span');
            stockSpan.className = opt.tireStockTag === 'USED' ? 'strat-stock-used' : 'strat-stock-new';
            stockSpan.textContent = opt.tireStockTag;
            metaParts.push(stockSpan);
          }

          if (metaParts.length > 0) {
            const metaSpan = document.createElement('span');
            metaSpan.className = 'pit-strat-meta';
            metaParts.forEach((node, idx) => {
              if (idx > 0) {
                metaSpan.appendChild(document.createTextNode(' · '));
              }
              metaSpan.appendChild(node);
            });
            btn.replaceChildren(mainSpan, metaSpan);
          } else {
            btn.replaceChildren(mainSpan);
          }
          btn.className = `pit-strat-btn${selected ? ' selected' : ''}${isUrgent ? ' urgent' : ''}`;
        };

        renderStrategyBtn(this.btnPitStrat1, k1, opt1, strat.selectedId === 1);
        renderStrategyBtn(this.btnPitStrat2, k2, opt2, strat.selectedId === 2);
      }
    }
    this.updatePitOverlay(snapshot);

    // 완주 후 관전/종료 선택 바 & 3D 포디움 오버레이 갱신
    this.postRaceBarEl.classList.toggle('hidden', !isSpectate);
    if (isSpectate) {
      this.postRaceTitleEl.textContent = `P${snapshot.player.position} 완주!`;
      this.postRaceProgressEl.textContent = `완주 ${snapshot.finishedCount} / ${snapshot.activeRacersCount}`;
      const targetRacer =
        snapshot.racers.find((r) => r.id === snapshot.spectateRacerId) ?? snapshot.player;
      this.spectateTargetEl.textContent = `관전: P${targetRacer.position} ${targetRacer.driver.code}`;
    }

    this.podiumOverlayEl.classList.toggle('hidden', !isPodium);
    if (isPodium) {
      this.podiumCircuitTitleEl.textContent = this.circuitShortName;
      this.renderPodiumCards(snapshot);
    }

    // Qualifying / Race Results Summary Modal
    if (snapshot.phase === 'QUALI_RESULTS' || snapshot.phase === 'RACE_RESULTS') {
      const summaryKey = `${snapshot.phase}_${snapshot.qualiRound}_${snapshot.racers
        .slice(0, 5)
        .map((r) => `${r.id}:${r.qualiTimeSec ?? ''}`)
        .join(',')}`;
      if (this.lastSummaryPhase !== snapshot.phase || this.lastSummaryKey !== summaryKey) {
        this.lastSummaryKey = summaryKey;
        this.openSummaryModal(snapshot);
      }
    } else if (this.lastSummaryPhase !== null) {
      this.hideSummaryModal();
    }

    this.drawProximityRadar(snapshot);
    this.updateEdgeProximityIndicators(snapshot);
    this.updateTeamRadioCard(snapshot);
    this.drawMinimap(snapshot);
  }

  /** 레이스 엔지니어 팀 라디오 무전 카드를 좌측 하단에 표시한다. */
  private updateTeamRadioCard(snapshot: SessionSnapshot): void {
    const radio = snapshot.teamRadio;
    const show =
      radio !== null &&
      snapshot.phase !== 'QUALI_RESULTS' &&
      snapshot.phase !== 'PODIUM' &&
      snapshot.phase !== 'RACE_RESULTS';
    if (!show || !radio) {
      this.teamRadioEl.className = 'team-radio-card hidden';
      return;
    }
    this.teamRadioEl.className = `team-radio-card ${radio.tone}`;
    this.radioAccentEl.style.backgroundColor = snapshot.player.team.colors.primary;
    this.radioSpeakerEl.textContent = radio.speaker;
    this.radioTextEl.textContent = radio.text;
  }

  /** 측방·후측방·후방 주변 차량의 연속 방위각을 화면 테두리에 투영해 끊김 없는 반투명 글로우로 렌더링한다. */
  private updateEdgeProximityIndicators(snapshot: SessionSnapshot): void {
    const ctx = this.edgeCtx;
    const w = this.edgeCanvas.width;
    const h = this.edgeCanvas.height;
    ctx.clearRect(0, 0, w, h);

    const active =
      (snapshot.mode === 'QUICK_RACE' || snapshot.mode === 'FULL_RACE') &&
      ((snapshot.phase === 'RACING' && snapshot.player.pit.stage === 'NONE') ||
        (snapshot.phase === 'QUALIFYING' &&
          snapshot.qualiState.mode === 'TIMED' &&
          snapshot.qualiState.subPhase !== 'GARAGE' &&
          snapshot.qualiState.subPhase !== 'PIT_IN'));
    if (!active || snapshot.proximityBlips.length === 0) return;

    const cx = w * 0.5;
    const cy = h * 0.5;

    ctx.save();
    ctx.globalCompositeOperation = 'screen';

    for (const b of snapshot.proximityBlips) {
      // 전방 시야를 가리지 않도록 순수 전방 차량은 제외하고 측방·후측방·후방만 표시
      if (b.aheadM > 7.5 || b.aheadM < -22.5) continue;
      if (b.aheadM > 2.8 && Math.abs(b.rightM) < 1.8) continue;

      // 차체 실제 간격(m) 산출 및 방향별 최대 감지 거리
      const latGap = Math.max(0, Math.abs(b.rightM) - 1.1);
      const longGap = Math.max(0, Math.abs(b.aheadM) - 2.6);
      const effDist = Math.hypot(latGap, longGap);
      const maxRange = b.aheadM < -2.0 ? 19.5 : 13.0;
      if (effDist > maxRange) continue;

      const closeness = Math.max(0, Math.min(1, 1 - effDist / maxRange));
      // 전방(+aheadM)으로 치우칠수록 부드럽게 페이드아웃해 상단 진입 시 끊김 방지
      const frontFade =
        b.aheadM > 3.0 ? Math.max(0, Math.min(1, (7.5 - b.aheadM) / 4.5)) : 1.0;
      const intensity = Math.max(0, Math.min(1, closeness * frontFade));
      if (intensity <= 0.02) continue;

      // 연속 방위 벡터(우측=+X, 후방=+Y)를 화면 테두리(좌·하·우 U자 경계)에 정확히 투영
      const vx = b.rightM;
      const vy = -b.aheadM;
      const vLen = Math.hypot(vx, vy);
      if (vLen < 1e-3) continue;
      const dx = vx / vLen;
      const dy = vy / vLen;

      // 중심(cx, cy)에서 좌/우(x=0, w) 또는 하단(y=h) 경계까지의 최소 레이 교점 계산
      let tEdge = Infinity;
      if (Math.abs(dx) > 1e-4) {
        const tx = dx > 0 ? (w - cx) / dx : (0 - cx) / dx;
        if (tx > 0 && tx < tEdge) tEdge = tx;
      }
      if (dy > 1e-4) {
        const ty = (h - cy) / dy;
        if (ty > 0 && ty < tEdge) tEdge = ty;
      }
      if (!Number.isFinite(tEdge)) continue;

      const ex = Math.max(0, Math.min(w, cx + dx * tEdge));
      const ey = Math.max(h * 0.2, Math.min(h, cy + dy * tEdge));

      // 거리별 연속 RGB 색상 보간: 노랑(250,204,21) -> 주황(249,115,22) -> 빨강(239,68,68)
      const danger = b.isOverlap ? Math.max(0.85, intensity) : intensity;
      let r: number;
      let g: number;
      let bl: number;
      if (danger < 0.5) {
        const u = danger / 0.5;
        r = Math.round(250 + (249 - 250) * u);
        g = Math.round(204 + (115 - 204) * u);
        bl = Math.round(21 + (22 - 21) * u);
      } else {
        const u = (danger - 0.5) / 0.5;
        r = Math.round(249 + (239 - 249) * u);
        g = Math.round(115 + (68 - 115) * u);
        bl = Math.round(22 + (68 - 22) * u);
      }

      const alphaCore = 0.16 + danger * 0.44;
      const alphaMid = alphaCore * 0.36;
      const radius = 58 + danger * 44;

      const grad = ctx.createRadialGradient(ex, ey, 0, ex, ey, radius);
      grad.addColorStop(0, `rgba(${r}, ${g}, ${bl}, ${alphaCore.toFixed(3)})`);
      grad.addColorStop(0.45, `rgba(${r}, ${g}, ${bl}, ${alphaMid.toFixed(3)})`);
      grad.addColorStop(1, `rgba(${r}, ${g}, ${bl}, 0)`);

      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(ex, ey, radius, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.restore();
  }

  /** 퀵·풀 레이스 4단계 피트스톱 진행 오버레이(진입 -> 정차 -> 타이어 교체 -> 출발)를 갱신한다. */
  private updatePitOverlay(snapshot: SessionSnapshot): void {
    const pit = snapshot.player.pit;
    const active =
      (snapshot.mode === 'QUICK_RACE' || snapshot.mode === 'FULL_RACE') &&
      snapshot.phase === 'RACING' &&
      pit.stage !== 'NONE';
    this.pitOverlayEl.classList.toggle('hidden', !active);
    if (!active) return;

    const stageIdx =
      pit.stage === 'ENTERING'
        ? 0
        : pit.stage === 'STOPPING'
          ? 1
          : pit.stage === 'SERVICING'
            ? 2
            : 3;

    this.pitStepEls.forEach((el, i) => {
      el.classList.toggle('done', i < stageIdx);
      el.classList.toggle('active', i === stageIdx);
    });

    if (pit.stage === 'ENTERING') {
      this.pitQteEl.classList.add('hidden');
      this.pitStageEl.textContent = pit.unscheduled
        ? 'UNSCHEDULED PIT ENTRY!'
        : pit.trafficHoldReason === 'AHEAD_CAR'
          ? 'PIT ENTRY · TRAFFIC HOLD'
          : 'PIT LANE ENTRY · 80 KM/H';
      this.pitTimerEl.textContent = `${Math.round(pit.speedMps * 3.6)} KM/H`;
      const pct = Math.max(5, Math.min(25, ((pit.sPos + 255) / 70) * 25));
      this.pitBarEl.style.width = `${pct.toFixed(0)}%`;
      this.pitDescEl.textContent = pit.unscheduled
        ? `미예약 피트 진입! 크루 긴급 출동 지연 (+${pit.crewDelaySec.toFixed(1)}s)`
        : pit.trafficHoldReason === 'AHEAD_CAR'
          ? '앞차 피트 진입 대기 · 안전 간격 유지 중'
          : '피트레인 진입 중 · 80 km/h 속도 리미터 자동 제어';
    } else if (pit.stage === 'STOPPING') {
      this.pitQteEl.classList.add('hidden');
      const remToBox = Math.max(0, pit.pitBoxS - pit.sPos);
      this.pitStageEl.textContent =
        pit.trafficHoldReason === 'DOUBLE_STACK'
          ? 'DOUBLE STACK · BOX WAIT'
          : pit.trafficHoldReason === 'AHEAD_CAR'
            ? 'PIT LANE · TRAFFIC WAIT'
            : pit.unscheduled
              ? 'UNSCHEDULED · BOX APPROACH'
              : 'APPROACHING TEAM PIT BOX';
      this.pitTimerEl.textContent = `${remToBox.toFixed(0)}m`;
      const span = Math.max(15, pit.pitBoxS + 185);
      const pct = 25 + Math.max(0, Math.min(25, ((pit.sPos + 185) / span) * 25));
      this.pitBarEl.style.width = `${pct.toFixed(0)}%`;
      this.pitDescEl.textContent =
        pit.trafficHoldReason === 'DOUBLE_STACK'
          ? '동료 차량 피트박스 작업 중 · 더블 스택 대기'
          : pit.trafficHoldReason === 'AHEAD_CAR'
            ? '전방 피트 차량 정체 · 감속 대기 중'
            : pit.unscheduled
              ? '팀원 미배치 상태 · 정차 후 긴급 출동 QTE 시작!'
              : '소속 팀 피트박스 정차 위치로 진입 중...';
    } else if (pit.stage === 'SERVICING') {
      const holdRelease = pit.trafficHoldReason === 'RELEASE_TRAFFIC';
      const inPreWait = pit.serviceTimer < pit.preWorkDuration;
      const remPre = Math.max(0, pit.preWorkDuration - pit.serviceTimer);

      this.pitStageEl.textContent = holdRelease
        ? 'HOLD FOR TRAFFIC · 출발 대기'
        : inPreWait
          ? pit.servedPenaltySec > 0
            ? `PENALTY SERVE · ${pit.servedPenaltySec.toFixed(0)}s 정차 소화`
            : 'UNSCHEDULED PIT · 크루 지각 출동'
          : pit.repairWing
            ? 'SERVICING · 타이어 교체 + 윙 수리'
            : `SERVICING · ${pit.nextCompound.toUpperCase()} 타이어 교체`;
      this.pitTimerEl.textContent = inPreWait
        ? `-${remPre.toFixed(1)}s`
        : `${pit.serviceTimer.toFixed(1)}s`;
      const totalBar = Math.max(0.5, pit.serviceDuration);
      const uAll = Math.min(1, pit.serviceTimer / totalBar);
      this.pitBarEl.style.width = `${(50 + uAll * 35).toFixed(0)}%`;

      if (holdRelease) {
        this.pitDescEl.textContent = '패스트 레인 통과 차량 감지 · 안전 릴리즈 대기 중!';
      } else if (inPreWait) {
        this.pitDescEl.textContent =
          pit.servedPenaltySec > 0
            ? `FIA 규정: 카운트다운 종료 전 차체 접촉 금지 (QTE로 작업 대비)`
            : `팀원 개러지 출동 중 (+${remPre.toFixed(1)}s) · QTE 입력으로 가속!`;
      } else {
        const workDur = Math.max(0.5, pit.serviceDuration - pit.preWorkDuration);
        const uWork = Math.min(1, Math.max(0, pit.serviceTimer - pit.preWorkDuration) / workDur);
        this.pitDescEl.textContent =
          uWork < 0.2
            ? '잭업(Jack-up) · 크루 작업 위치 정렬'
            : uWork < 0.5
              ? '휠건 작동 · 기존 타이어 탈거 중'
              : uWork < 0.85
                ? `신규 ${pit.nextCompound.toUpperCase()} 타이어 장착 완료`
                : '잭 다운 · 출발 신호 대기 (GREEN LIGHT!)';
      }

      this.renderPitQtePanel(snapshot);
    } else {
      this.pitQteEl.classList.add('hidden');
      this.pitStageEl.textContent =
        pit.trafficHoldReason === 'AHEAD_CAR'
          ? 'PIT EXIT · TRAFFIC WAIT'
          : 'PIT EXIT · GO! GO! GO!';
      this.pitTimerEl.textContent = `${Math.round(pit.speedMps * 3.6)} KM/H`;
      const span = Math.max(20, 95 - pit.pitBoxS);
      const u = Math.max(0, Math.min(1, (pit.sPos - pit.pitBoxS) / span));
      this.pitBarEl.style.width = `${(85 + u * 15).toFixed(0)}%`;
      this.pitDescEl.textContent =
        pit.trafficHoldReason === 'AHEAD_CAR'
          ? '전방 피트 탈출 차량 대기 · 간격 조절 중'
          : '패스트 레인 합류 후 본선 트랙 복귀 중';
    }
  }

  /** 피트스톱 2단계 QTE(1단계 방향 시퀀스 + 2단계 타이밍 바) UI를 갱신한다. */
  private renderPitQtePanel(snapshot: SessionSnapshot): void {
    const pit = snapshot.player.pit;
    const qte = pit.qte;
    if (!qte.active) {
      this.pitQteEl.classList.add('hidden');
      return;
    }

    this.pitQteEl.classList.remove('hidden');
    const reasonLabel =
      qte.reason === 'BOTH'
        ? '미예약 + 페널티 QTE'
        : qte.reason === 'PENALTY'
          ? '페널티 정차 QTE'
          : '미예약 긴급 QTE';
    this.pitQteTitleEl.textContent = `${reasonLabel} · Lv.${qte.difficultyTier}`;
    const remPre = Math.max(0, pit.preWorkDuration - pit.serviceTimer);
    this.pitQteSubEl.textContent =
      remPre > 0.05 ? `대기 -${remPre.toFixed(1)}s` : '작업 개시!';

    const dirLabelMap: Record<'UP' | 'DOWN' | 'LEFT' | 'RIGHT', string> = {
      UP: '↑ W',
      DOWN: '↓ S',
      LEFT: '← A',
      RIGHT: '→ D',
    };
    this.pitQteSeqEl.replaceChildren();
    qte.sequence.forEach((dir, idx) => {
      const chip = document.createElement('span');
      const isDone = qte.seqCompleted || idx < qte.seqIndex;
      const isCur = qte.stage === 'SEQUENCE' && idx === qte.seqIndex;
      const isErr = isCur && qte.seqLockoutTimer > 0;
      chip.className = `pit-qte-key${isDone ? ' done' : isErr ? ' error' : isCur ? ' current' : ''}`;
      chip.textContent = dirLabelMap[dir];
      this.pitQteSeqEl.appendChild(chip);
    });

    const showTiming = qte.stage === 'TIMING' || qte.timingResult !== 'NONE';
    this.pitQteTimingEl.classList.toggle('hidden', !showTiming);
    if (showTiming) {
      const gLeft = Math.max(0, qte.greenStart01 * 100);
      const gWidth = Math.max(2, (qte.greenEnd01 - qte.greenStart01) * 100);
      const pLeft = Math.max(0, qte.perfectStart01 * 100);
      const pWidth = Math.max(1, (qte.perfectEnd01 - qte.perfectStart01) * 100);
      const cursorPct = Math.max(0, Math.min(100, qte.timingCursor01 * 100));

      this.pitQteGreenEl.style.left = `${gLeft.toFixed(1)}%`;
      this.pitQteGreenEl.style.width = `${gWidth.toFixed(1)}%`;
      this.pitQtePerfectEl.style.left = `${pLeft.toFixed(1)}%`;
      this.pitQtePerfectEl.style.width = `${pWidth.toFixed(1)}%`;
      this.pitQteCursorEl.style.left = `${cursorPct.toFixed(1)}%`;
      this.pitQteHintEl.textContent =
        remPre > 1.55
          ? `카운트다운 대기 (-${remPre.toFixed(1)}s) · 미리 누르면 반칙!`
          : '[SPACE / 패드 A] 그린 존에 맞춰 작업 개시!';
    }

    if (qte.feedbackText) {
      this.pitQteFeedbackEl.className = `pit-qte-feedback ${qte.feedbackTone}`;
      this.pitQteFeedbackEl.textContent = qte.feedbackText;
    } else {
      this.pitQteFeedbackEl.className = 'pit-qte-feedback hidden';
    }
  }

  /** 레이스 중 우측 하단 근접 차량 레이더를 상시 표시하고 확장된 반경(20m) 내 차량과 겹침 경고를 그린다. */
  private drawProximityRadar(snapshot: SessionSnapshot): void {
    const inActiveRace =
      (snapshot.mode === 'QUICK_RACE' || snapshot.mode === 'FULL_RACE') &&
      (snapshot.phase === 'RACING' ||
        snapshot.phase === 'GRID_LIGHTS' ||
        (snapshot.phase === 'QUALIFYING' &&
          snapshot.qualiState.mode === 'TIMED' &&
          snapshot.qualiState.subPhase !== 'GARAGE' &&
          snapshot.qualiState.subPhase !== 'PIT_IN'));
    if (!inActiveRace) {
      this.radarWrapEl.classList.remove('visible');
      this.radarWrapEl.classList.add('hidden');
      return;
    }

    this.radarWrapEl.classList.remove('hidden');
    const blips = snapshot.proximityBlips;
    this.radarWrapEl.classList.toggle('visible', blips.length > 0);

    const ctx = this.radarCtx;
    const w = this.radarCanvas.width;
    const h = this.radarCanvas.height;
    const cx = w * 0.5;
    const cy = h * 0.5;
    // 확장된 감지 거리(전방 20m / 후방 24m / 좌우 ±14m)를 수용하는 스케일
    const pxPerM = 3.2;

    ctx.clearRect(0, 0, w, h);

    // 반투명 동심원(10m, 20m) 및 십자 가이드선
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.24)';
    ctx.lineWidth = 1;
    for (const ringM of [10, 20]) {
      ctx.beginPath();
      ctx.arc(cx, cy, ringM * pxPerM, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.beginPath();
    ctx.moveTo(cx, cy - 22 * pxPerM);
    ctx.lineTo(cx, cy + 22 * pxPerM);
    ctx.moveTo(cx - 22 * pxPerM, cy);
    ctx.lineTo(cx + 22 * pxPerM, cy);
    ctx.stroke();

    // 좌/우 측면 겹침 경고 아크 (Overlap 발생 시 주황/적색 강조)
    let leftOverlapDist = Infinity;
    let rightOverlapDist = Infinity;
    for (const b of blips) {
      if (!b.isOverlap) continue;
      const absR = Math.abs(b.rightM);
      if (b.rightM < 0) leftOverlapDist = Math.min(leftOverlapDist, absR);
      else rightOverlapDist = Math.min(rightOverlapDist, absR);
    }
    const drawSideArc = (isLeft: boolean, dist: number): void => {
      if (!Number.isFinite(dist)) return;
      ctx.save();
      ctx.beginPath();
      const startAng = isLeft ? Math.PI * 0.65 : -Math.PI * 0.35;
      const endAng = isLeft ? Math.PI * 1.35 : Math.PI * 0.35;
      ctx.arc(cx, cy, 20.6 * pxPerM, startAng, endAng);
      ctx.lineWidth = 4;
      ctx.strokeStyle = dist < 2.6 ? 'rgba(239, 68, 68, 0.92)' : 'rgba(249, 115, 22, 0.85)';
      ctx.stroke();
      ctx.restore();
    };
    drawSideArc(true, leftOverlapDist);
    drawSideArc(false, rightOverlapDist);

    // 플레이어 차체 실루엣 (중앙 고정)
    const carW = Math.max(7.5, 2.3 * pxPerM);
    const carL = Math.max(17, 5.2 * pxPerM);
    ctx.save();
    ctx.fillStyle = '#f8fafc';
    ctx.strokeStyle = snapshot.player.team.colors.primary;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.roundRect(cx - carW * 0.5, cy - carL * 0.5, carW, carL, 2.5);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = snapshot.player.team.colors.primary;
    ctx.fillRect(cx - 2.2, cy - carL * 0.5 + 1.2, 4.4, 2.5);
    ctx.restore();

    // 주변 AI 차량 블립 렌더링
    for (const b of blips) {
      const bx = cx + b.rightM * pxPerM;
      const by = cy - b.aheadM * pxPerM;
      if (Math.hypot(bx - cx, by - cy) > w * 0.48) continue;
      ctx.save();
      ctx.translate(bx, by);
      ctx.rotate(-b.relYaw);
      ctx.fillStyle = b.teamColor;
      ctx.strokeStyle = b.isOverlap
        ? Math.abs(b.rightM) < 2.6
          ? '#ef4444'
          : '#facc15'
        : 'rgba(255, 255, 255, 0.72)';
      ctx.lineWidth = b.isOverlap ? 1.8 : 1.1;
      ctx.beginPath();
      ctx.roundRect(-carW * 0.5, -carL * 0.5, carW, carL, 2);
      ctx.fill();
      ctx.stroke();
      ctx.restore();
    }
  }

  /** 3D 포디움 화면 상에 2위-1위-3위 시상대 카드를 렌더링한다. */
  private renderPodiumCards(snapshot: SessionSnapshot): void {
    const entries = snapshot.podiumEntries;
    const ordered = [entries[1], entries[0], entries[2]].filter(
      (e): e is NonNullable<typeof e> => Boolean(e)
    );
    this.podiumCardsEl.innerHTML = '';
    for (const e of ordered) {
      const card = document.createElement('div');
      card.className = `podium-card pos-${e.position}${e.isPlayer ? ' is-player' : ''}`;
      card.style.borderTop = `3px solid ${e.primaryColor}`;

      const rank = document.createElement('span');
      rank.className = 'podium-card-rank';
      rank.textContent = e.position === 1 ? '🥇 P1 WINNER' : e.position === 2 ? '🥈 P2' : '🥉 P3';

      const drv = document.createElement('strong');
      drv.className = 'podium-card-driver';
      drv.textContent = `#${e.driverNumber} ${e.driverName}`;

      const tm = document.createElement('span');
      tm.className = 'podium-card-team';
      tm.textContent = e.teamShortName;

      card.append(rank, drv, tm);
      this.podiumCardsEl.appendChild(card);
    }
  }

  private updateRaceControlBanner(snapshot: SessionSnapshot): void {
    const car = snapshot.player.physics.state;
    const isQuali = snapshot.phase === 'QUALIFYING';
    const isFull = snapshot.mode === 'FULL_RACE';

    if (isQuali) {
      if (isFull && snapshot.qualiState.mode === 'TIMED' && snapshot.qualiRound > 0) {
        const mins = Math.floor(snapshot.qualiState.timeRemainingSec / 60);
        const secs = Math.floor(snapshot.qualiState.timeRemainingSec % 60);
        this.rcSessionEl.textContent = `Q${snapshot.qualiRound} · ${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
      } else {
        this.rcSessionEl.textContent =
          isFull && snapshot.qualiRound > 0
            ? `FULL RACE · Q${snapshot.qualiRound} QUALIFYING`
            : 'ONE-SHOT QUALIFYING';
      }
    } else {
      this.rcSessionEl.textContent = `${isFull ? 'FULL RACE' : 'QUICK RACE'} · LAP ${Math.min(car.lap, snapshot.raceLaps)}/${snapshot.raceLaps}`;
    }
    const isMulti = this.netRole !== 'solo';
    const isEliminated = snapshot.player.qualiEliminatedRound > 0;
    this.btnSkipQuali.classList.toggle('hidden', !isQuali);
    if (isMulti && isQuali) {
      (this.btnSkipQuali as HTMLButtonElement).disabled = isEliminated;
      this.btnSkipQuali.classList.toggle('active', snapshot.playerVotedQualiSkip);
      this.btnSkipQuali.textContent = `${snapshot.playerVotedQualiSkip ? '스킵 동의 취소' : '퀄리 스킵 동의'} (${snapshot.qualiSkipVoteCount}/${snapshot.qualiSkipRequired})`;
    } else {
      (this.btnSkipQuali as HTMLButtonElement).disabled = false;
      this.btnSkipQuali.classList.remove('active');
      this.btnSkipQuali.textContent = 'SKIP QUALI →';
    }
    this.rcGhostEl.classList.toggle('hidden', !snapshot.ghostMode);
    this.rcBlueFlagEl.classList.toggle('hidden', !snapshot.playerBlueFlag);

    const wInfo = formatWeatherBadge(snapshot.weather);
    this.rcWeatherEl.textContent = wInfo.label;
    this.rcWeatherEl.className = `rc-chip rc-weather ${wInfo.cls}`;

    this.rcPosEl.classList.toggle('hidden', isQuali);
    if (!isQuali) {
      this.rcPosEl.textContent = `P${snapshot.player.position} / ${snapshot.racers.length}`;
    }

    const yellowSectors: string[] = [];
    snapshot.sectorYellowFlags.forEach((y, idx) => {
      if (y) yellowSectors.push(`S${idx + 1}`);
    });
    if (yellowSectors.length > 0) {
      this.rcFlagEl.textContent = `YELLOW ${yellowSectors.join(' ')}`;
      this.rcFlagEl.className = 'rc-chip rc-flag-yellow';
    } else {
      this.rcFlagEl.textContent = 'GREEN FLAG';
      this.rcFlagEl.className = 'rc-chip rc-flag-green';
    }

    if (snapshot.weather.drsDisabledByWeather) {
      this.rcDrsEl.textContent = 'DRS WET';
      this.rcDrsEl.className = 'rc-chip rc-drs wet-off';
    } else if (car.drsActive) {
      this.rcDrsEl.textContent = 'DRS OPEN';
      this.rcDrsEl.className = 'rc-chip rc-drs open';
    } else if (car.drsArmed) {
      this.rcDrsEl.textContent = 'DRS ARMED';
      this.rcDrsEl.className = 'rc-chip rc-drs armed';
    } else {
      this.rcDrsEl.textContent = 'DRS';
      this.rcDrsEl.className = 'rc-chip rc-drs off';
    }

    this.rcTowEl.classList.toggle('hidden', car.slipstream < 0.15);

    if (snapshot.alert) {
      this.rcAlertEl.textContent = snapshot.alert.text;
      this.rcAlertEl.className = `rc-alert ${snapshot.alert.tone}`;
      this.rcAlertEl.classList.remove('hidden');
    } else {
      this.rcAlertEl.classList.add('hidden');
    }
  }

  private renderTimingTower(
    racers: RaceRacer[],
    showTireCompound = false,
    isTimedQuali = false
  ): void {
    const frag = document.createDocumentFragment();
    const playerIdx = racers.findIndex((r) => r.isPlayer);
    const total = racers.length;

    // 주행 시야 확보를 위해 선두(P1) + 플레이어 주변 ±2위(최대 6행)만 간소화 표시
    const indices: number[] = [];
    if (total > 0) {
      if (playerIdx <= 3 || total <= 6) {
        const end = Math.min(total - 1, 5);
        for (let i = 0; i <= end; i++) indices.push(i);
      } else {
        indices.push(0);
        const start = Math.max(1, Math.min(playerIdx - 2, total - 5));
        const end = Math.min(total - 1, start + 4);
        for (let i = start; i <= end; i++) indices.push(i);
      }
    }

    let prevIdx = -1;
    for (const i of indices) {
      if (prevIdx >= 0 && i > prevIdx + 1) {
        const sep = document.createElement('div');
        sep.className = 'tower-sep';
        sep.textContent = '···';
        frag.appendChild(sep);
      }
      prevIdx = i;

      const r = racers[i];
      const row = document.createElement('div');
      row.className = `tower-row${r.isPlayer ? ' player' : ''}`;

      const posEl = document.createElement('span');
      posEl.textContent = String(r.position);

      const barEl = document.createElement('span');
      barEl.className = 'tower-color';
      barEl.style.backgroundColor = r.team.colors.primary;

      const drvEl = document.createElement('span');
      drvEl.className = 'tower-driver';
      drvEl.textContent = r.driver.code;
      if (showTireCompound) {
        const comp = r.physics.state.tireCompound;
        const tireBadge = document.createElement('span');
        tireBadge.className = `tower-tire ${comp}`;
        tireBadge.textContent = TIRE_COMPOUND_SPECS[comp].short;
        drvEl.appendChild(tireBadge);
      }
      if (r.physics.state.retired) {
        const dnf = document.createElement('span');
        dnf.className = 'tower-status-tag dnf';
        dnf.textContent = 'DNF';
        drvEl.appendChild(dnf);
      } else if (r.pit.stage !== 'NONE') {
        const pitTag = document.createElement('span');
        pitTag.className = 'tower-status-tag pit';
        pitTag.textContent = 'PIT';
        drvEl.appendChild(pitTag);
      } else if (r.physics.state.penaltySeconds > 0) {
        const pen = document.createElement('span');
        pen.className = 'tower-pen';
        pen.textContent = `+${r.physics.state.penaltySeconds}s`;
        drvEl.appendChild(pen);
      }

      const gapEl = document.createElement('span');
      gapEl.className = 'tower-gap';
      if (isTimedQuali) {
        if (r.qualiEliminatedRound > 0) {
          gapEl.textContent = `Q${r.qualiEliminatedRound} OUT`;
        } else if (r.qualiTimeSec !== null) {
          gapEl.textContent = formatTime(r.qualiTimeSec);
        } else {
          gapEl.textContent = r.qualiOnTrack ? 'RUN' : 'PIT';
        }
      } else {
        gapEl.textContent = r.physics.state.retired
          ? 'OUT'
          : i === 0
            ? 'LEADER'
            : `+${r.gapToLeaderSec.toFixed(1)}s`;
      }

      row.append(posEl, barEl, drvEl, gapEl);
      frag.appendChild(row);
    }
    this.towerRowsEl.innerHTML = '';
    this.towerRowsEl.appendChild(frag);
  }

  private openSummaryModal(snapshot: SessionSnapshot): void {
    this.lastSummaryPhase = snapshot.phase;
    const isQuali = snapshot.phase === 'QUALI_RESULTS';
    const isFull = snapshot.mode === 'FULL_RACE';
    this.summarySubtitleEl.textContent = `${this.circuitShortName} · ${snapshot.racers.length} CARS · ${snapshot.difficulty.toUpperCase()}`;
    if (isQuali) {
      if (isFull && snapshot.qualiRound > 0) {
        this.summaryTitleEl.textContent =
          snapshot.qualiRound === 1
            ? 'FULL RACE · Q1 RESULTS (TOP 16 진출)'
            : snapshot.qualiRound === 2
              ? 'FULL RACE · Q2 RESULTS (TOP 10 진출)'
              : 'FULL RACE · Q3 FINAL STARTING GRID';
      } else {
        this.summaryTitleEl.textContent = 'ONE-SHOT QUALIFYING GRID';
      }
    } else {
      this.summaryTitleEl.textContent = `${isFull ? 'FULL RACE' : 'QUICK RACE'} RESULTS (${snapshot.raceLaps} LAPS)`;
    }
    this.summaryColTimeEl.textContent = isQuali ? 'QUALI TIME' : 'GAP / TIME';
    this.summaryColBestEl.classList.toggle('hidden', isQuali);
    this.btnSummaryPodium.classList.toggle('hidden', isQuali);
    if (this.netRole === 'guest') {
      this.btnSummaryPrimary.disabled = true;
      this.btnSummaryPrimary.textContent = isQuali
        ? '방장이 다음 세션을 시작할 때까지 대기 중...'
        : '방장이 다음 레이스를 시작할 때까지 대기 중...';
    } else {
      this.btnSummaryPrimary.disabled = false;
      if (isQuali) {
        this.btnSummaryPrimary.textContent =
          isFull && snapshot.playerCanAdvanceQuali && snapshot.qualiRound < 3
            ? `Q${snapshot.qualiRound + 1} 진출 →`
            : '본 레이스 출발 →';
      } else {
        this.btnSummaryPrimary.textContent = isFull ? '풀 레이스 다시 도전' : '다시 레이스';
      }
    }

    // 본 레이스 전체 차량 중 최단 베스트랩(Fastest Lap) 탐색
    let fastestLap = Infinity;
    let fastestRacerId: string | null = null;
    let fastestRacer: RaceRacer | null = null;
    if (!isQuali) {
      for (const r of snapshot.racers) {
        const best = r.physics.state.bestLapTime;
        if (best !== null && best > 0 && best < fastestLap) {
          fastestLap = best;
          fastestRacerId = r.id;
          fastestRacer = r;
        }
      }
    }

    if (!isQuali && fastestRacer !== null && Number.isFinite(fastestLap)) {
      this.summaryFlChipEl.textContent = `FL · ${fastestRacer.driver.code} ${formatTime(fastestLap)}`;
      this.summaryFlChipEl.classList.remove('hidden');
    } else {
      this.summaryFlChipEl.classList.add('hidden');
    }

    this.summaryTbodyEl.innerHTML = '';
    snapshot.racers.forEach((r, idx) => {
      const tr = document.createElement('tr');
      if (r.isPlayer) tr.classList.add('player-row');
      if (isQuali && isFull) {
        if ((snapshot.qualiRound === 1 && idx === 15) || (snapshot.qualiRound === 2 && idx === 9)) {
          tr.classList.add('quali-cutoff-row');
        }
        if (r.qualiEliminatedRound > 0) {
          tr.classList.add('quali-eliminated');
        }
      }

      const tdPos = document.createElement('td');
      tdPos.textContent = `P${idx + 1}`;

      const tdDrv = document.createElement('td');
      tdDrv.textContent = `#${r.driver.number} ${r.driver.name} (${r.driver.code})`;

      const tdTeam = document.createElement('td');
      const teamWrap = document.createElement('div');
      teamWrap.className = 'summary-team-cell';
      const sw = document.createElement('span');
      sw.className = 'summary-swatch';
      sw.style.backgroundColor = r.team.colors.primary;
      const tName = document.createElement('span');
      tName.textContent = r.team.shortName;
      teamWrap.append(sw, tName);
      tdTeam.appendChild(teamWrap);

      const tdTime = document.createElement('td');
      tdTime.className = 'mono';
      if (isQuali) {
        tdTime.textContent = r.qualiTimeSec !== null ? formatTime(r.qualiTimeSec) : '--:--.---';
      } else if (r.physics.state.retired) {
        tdTime.textContent = 'DNF';
      } else {
        tdTime.textContent =
          idx === 0
            ? formatTime(r.estimatedFinishSec ?? snapshot.raceElapsedSec)
            : `+${r.gapToLeaderSec.toFixed(2)}s`;
      }

      const tdPen = document.createElement('td');
      tdPen.className = 'mono';
      const pen = r.physics.state.penaltySeconds;
      tdPen.textContent =
        pen > 0 ? `+${pen}s${r.pit.mandatoryPitPenaltyApplied ? ' (NO PIT)' : ''}` : '-';

      if (isQuali) {
        tr.append(tdPos, tdDrv, tdTeam, tdTime, tdPen);
      } else {
        const tdBest = document.createElement('td');
        tdBest.className = 'mono';
        const bestLap = r.physics.state.bestLapTime;
        tdBest.textContent = bestLap !== null ? formatTime(bestLap) : '--:--.---';
        if (r.id === fastestRacerId) {
          tdBest.classList.add('fastest-lap-cell');
          const flTag = document.createElement('span');
          flTag.className = 'fl-tag';
          flTag.textContent = 'FL';
          tdBest.appendChild(flTag);
        }
        tr.append(tdPos, tdDrv, tdTeam, tdTime, tdBest, tdPen);
      }

      this.summaryTbodyEl.appendChild(tr);
    });

    this.summaryModal.classList.remove('hidden');
  }

  private updateSectorPill(
    el: HTMLElement,
    idx: number,
    time: number | null,
    status: SectorStatus
  ): void {
    el.textContent = `S${idx} ${formatSector(time)}`;
    el.className =
      time !== null && status !== 'none' ? `sector-pill sector-${status}` : 'sector-pill';
  }

  private drawMinimap(snapshot: SessionSnapshot): void {
    const ctx = this.minimapCtx;
    const w = this.minimapCanvas.width;
    const h = this.minimapCanvas.height;
    ctx.clearRect(0, 0, w, h);

    if (this.minimapPoints.length === 0) return;

    // Draw base track outline
    ctx.beginPath();
    ctx.moveTo(this.minimapPoints[0].x, this.minimapPoints[0].y);
    for (let i = 1; i < this.minimapPoints.length; i++) {
      ctx.lineTo(this.minimapPoints[i].x, this.minimapPoints[i].y);
    }
    ctx.closePath();
    ctx.lineWidth = 4;
    ctx.strokeStyle = 'rgba(226, 232, 240, 0.52)';
    ctx.stroke();

    // Highlight yellow flag sector(s) on minimap
    const totalPts = this.minimapPoints.length;
    snapshot.sectorYellowFlags.forEach((yellow, secIdx) => {
      if (!yellow) return;
      const startT = this.sectors[secIdx];
      const endT = secIdx < 2 ? this.sectors[secIdx + 1] : 1.0;
      const i0 = Math.floor(startT * totalPts);
      const i1 = Math.min(totalPts - 1, Math.floor(endT * totalPts));
      ctx.beginPath();
      ctx.moveTo(this.minimapPoints[i0].x, this.minimapPoints[i0].y);
      for (let k = i0 + 1; k <= i1; k++) {
        ctx.lineTo(this.minimapPoints[k].x, this.minimapPoints[k].y);
      }
      ctx.lineWidth = 4.5;
      ctx.strokeStyle = '#facc15';
      ctx.stroke();
    });

    // Start/Finish marker
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(this.minimapPoints[0].x - 2.5, this.minimapPoints[0].y - 2.5, 5, 5);

    const inTimedQuali =
      snapshot.phase === 'QUALIFYING' && snapshot.qualiState.mode === 'TIMED';

    // 시간제 퀄리파잉 중 피트 출구 합류 지점(+95m) 청록색 다이아몬드 마커 표시
    if (inTimedQuali && this.minimapPitExitPoint) {
      const pe = this.minimapPitExitPoint;
      ctx.save();
      ctx.translate(pe.x, pe.y);
      ctx.rotate(Math.PI / 4);
      ctx.fillStyle = '#22d3ee';
      ctx.strokeStyle = '#0f172a';
      ctx.lineWidth = 1;
      ctx.fillRect(-3.2, -3.2, 6.4, 6.4);
      ctx.strokeRect(-3.2, -3.2, 6.4, 6.4);
      ctx.restore();
    }

    const { minX, minZ, scale, offsetX, offsetY } = this.minimapTransform;

    const inMultiShootout =
      snapshot.phase === 'QUALIFYING' && !inTimedQuali && this.netRole !== 'solo';

    // 본 레이스, 시간제 퀄리파잉, 및 멀티 동시 퀄리파잉 차량 마커 표시
    if (
      snapshot.mode !== 'TIME_TRIAL' &&
      (snapshot.phase !== 'QUALIFYING' || inTimedQuali || inMultiShootout)
    ) {
      for (const r of snapshot.racers) {
        if (r.isPlayer || r.retiredCleared) continue;
        if (inMultiShootout && (r.id.startsWith('ai_') || r.qualiEliminatedRound > 0)) continue;
        if (inTimedQuali && !r.qualiOnTrack && !r.qualiInPitExit) continue;
        const px = offsetX + (r.physics.state.x - minX) * scale;
        const py = offsetY + (r.physics.state.z - minZ) * scale;
        ctx.beginPath();
        if (inTimedQuali) {
          const isFlying = r.qualiRunStage === 'FLYING_LAP' && !r.qualiInPitExit;
          ctx.arc(px, py, isFlying ? 3.8 : 3.0, 0, Math.PI * 2);
          ctx.fillStyle = r.qualiInPitExit ? '#38bdf8' : r.team.colors.primary;
          ctx.fill();
          ctx.lineWidth = isFlying ? 1.7 : 1.0;
          ctx.strokeStyle = isFlying ? '#facc15' : 'rgba(248, 250, 252, 0.85)';
          ctx.stroke();
        } else {
          ctx.arc(px, py, 2.8, 0, Math.PI * 2);
          ctx.fillStyle = r.team.colors.primary;
          ctx.fill();
        }
      }
    }

    // Draw player dot on top (DNF 후 철수 완료 시 숨김)
    if (!snapshot.player.retiredCleared) {
      const pCar = snapshot.player.physics.state;
      const ppx = offsetX + (pCar.x - minX) * scale;
      const ppy = offsetY + (pCar.z - minZ) * scale;
      ctx.beginPath();
      ctx.arc(ppx, ppy, 5, 0, Math.PI * 2);
      ctx.fillStyle = snapshot.player.team.colors.primary;
      ctx.fill();
      ctx.lineWidth = 1.6;
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();
    }
  }
}
