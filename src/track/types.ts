export type RunoffType = 'grass' | 'gravel';
export type SurfaceType = 'asphalt' | 'kerb' | 'grass' | 'gravel';
/** 연석 프로파일 구분 ('none' = 없음, 'low' = 공략 시 이득인 낮은 연석, 'high' = 밟으면 차가 튀어 손해인 높은 소시지 연석) */
export type KerbProfile = 'none' | 'low' | 'high';

export interface TrackControlPoint {
  x: number;
  y: number;
  z: number;
  widthLeft: number;
  widthRight: number;
  kerbLeft: boolean;
  kerbRight: boolean;
  runoffLeft: RunoffType;
  runoffRight: RunoffType;
}

export interface DrsZoneDef {
  detectAt: number;
  startAt: number;
  endAt: number;
}

export interface PitLaneDef {
  entryAt: number;
  exitAt: number;
  speedLimitKmh: number;
  /** 피트레인 배치 방향 ('right' = 본선 우측[기본], 'left' = 본선 좌측) */
  side?: 'left' | 'right';
  /** 피트 진입 램프 시작 S 좌표(m, 기본 -255, 음수는 결승선 이전) */
  entryStartS?: number;
  /** 피트월(속도제한 해제 이후 분리 벽 포함) 종료 S 좌표(m, 기본 25) */
  wallEndS?: number;
  /** 피트 출구 차선 본선 합류 종료 S 좌표(m, 기본 95) */
  exitMergeEndS?: number;
}

export type TrackEnvironmentTheme = 'imola' | 'spa' | 'redbullring' | 'lasvegas';

export interface TrackCatalogItem {
  id: 'imola' | 'spa' | 'redbullring' | 'lasvegas';
  name: string;
  shortName: string;
  country: string;
  lengthMeters: number;
  fullLaps: number;
  quickLaps: number;
  drsCount: number;
  file: string;
  subtitle: string;
}

export const TRACK_CATALOG: readonly TrackCatalogItem[] = [
  {
    id: 'imola',
    name: 'Autodromo Internazionale Enzo e Dino Ferrari',
    shortName: 'IMOLA CIRCUIT',
    country: 'Italy',
    lengthMeters: 4904,
    fullLaps: 63,
    quickLaps: 21,
    drsCount: 1,
    file: 'tracks/imola.json',
    subtitle: 'Autodromo Internazionale Enzo e Dino Ferrari — IMOLA',
  },
  {
    id: 'spa',
    name: 'Circuit de Spa-Francorchamps',
    shortName: 'SPA-FRANCORCHAMPS',
    country: 'Belgium',
    lengthMeters: 7004,
    fullLaps: 44,
    quickLaps: 15,
    drsCount: 2,
    file: 'tracks/spa.json',
    subtitle: 'Circuit de Spa-Francorchamps — BELGIUM',
  },
  {
    id: 'redbullring',
    name: 'Red Bull Ring',
    shortName: 'RED BULL RING',
    country: 'Austria',
    lengthMeters: 4318,
    fullLaps: 71,
    quickLaps: 24,
    drsCount: 3,
    file: 'tracks/redbullring.json',
    subtitle: 'Red Bull Ring — SPIELBERG, AUSTRIA',
  },
  {
    id: 'lasvegas',
    name: 'Las Vegas Strip Circuit',
    shortName: 'LAS VEGAS STRIP',
    country: 'USA',
    lengthMeters: 6201,
    fullLaps: 50,
    quickLaps: 17,
    drsCount: 2,
    file: 'tracks/lasvegas.json',
    subtitle: 'Las Vegas Strip Circuit — NEVADA, USA · NIGHT RACE',
  },
];

export interface TrackDefinition {
  id: string;
  name: string;
  shortName: string;
  country: string;
  direction: 'clockwise' | 'counter-clockwise';
  lengthMeters: number;
  fullLaps: number;
  quickLaps: number;
  referenceLapSec?: number;
  environmentTheme?: TrackEnvironmentTheme;
  sectors: [number, number, number];
  drsZones: DrsZoneDef[];
  pitLane: PitLaneDef;
  gridSlots: number;
  trackPoints: TrackControlPoint[];
}

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface TrackSample {
  index: number;
  s: number; // arc length in meters [0, totalLength)
  t: number; // normalized progress [0, 1)
  position: Vec3;
  tangent: Vec3; // unit forward vector
  right: Vec3; // unit right vector (horizontal)
  up: Vec3; // unit up vector
  curvature: number; // signed horizontal curvature (1/m)
  widthLeft: number;
  widthRight: number;
  kerbLeft: boolean;
  kerbRight: boolean;
  /** 좌측 연석 성향 ('none' | 'low' | 'high') */
  kerbProfileLeft: KerbProfile;
  /** 우측 연석 성향 ('none' | 'low' | 'high') */
  kerbProfileRight: KerbProfile;
  /** 좌측 연석 최대 높이 (m) */
  kerbHeightLeft: number;
  /** 우측 연석 최대 높이 (m) */
  kerbHeightRight: number;
  runoffLeft: RunoffType;
  runoffRight: RunoffType;
  targetSpeedMps: number;
  brakeIntensity: number; // 0 = throttle, 0.5 = lift/coast, 1 = brake
}

export interface TrackProjection {
  sampleIndex: number;
  sample: TrackSample;
  s: number;
  t: number;
  lateralOffset: number; // negative = left of centerline, positive = right
  groundY: number;
  slope: number; // dy/ds
  surface: SurfaceType;
  inTrackLimits: boolean;
}

export interface TeamDriverDef {
  name: string;
  code: string;
  number: number;
  skillDelta: number;
  aggression: number;
  consistency: number;
}

export interface TeamDef {
  id: string;
  name: string;
  shortName: string;
  colors: {
    primary: string;
    secondary: string;
  };
  carStats: {
    topSpeed: number;
    acceleration: number;
    cornering: number;
    braking: number;
    tireManagement: number;
  };
  drivers: TeamDriverDef[];
}

export interface TeamsData {
  teams: TeamDef[];
}
