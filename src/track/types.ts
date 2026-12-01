export type RunoffType = 'grass' | 'gravel';
export type SurfaceType = 'asphalt' | 'kerb' | 'grass' | 'gravel';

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
}

export interface TrackDefinition {
  id: string;
  name: string;
  shortName: string;
  country: string;
  direction: 'clockwise' | 'counter-clockwise';
  lengthMeters: number;
  fullLaps: number;
  quickLaps: number;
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
