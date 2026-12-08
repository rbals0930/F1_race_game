import type { AiDifficulty } from '../ai/AiDriver';
import type { TireCompound } from '../physics/CarPhysics';
import type { WeatherPreset } from '../race/WeatherManager';
import type { TeamDef, TeamDriverDef, TrackCatalogItem } from '../track/types';

export type ScreenMode = 'lobby' | 'solo' | 'setup' | 'garage' | 'race';
export type SoloModeType = 'timetrial' | 'quick' | 'full';
export type QuickLapsMode = 'third' | 'short';
export type FullLapsMode = 'full' | 'half' | 'short';

export interface LobbyCallbacks {
  onSelectionChanged: (team: TeamDef, driver: TeamDriverDef) => void;
  onTrackChanged: (trackId: string) => void;
  onScreenModeChanged: (mode: ScreenMode) => void;
  onStartTimeTrial: (weather: WeatherPreset, startCompound: TireCompound) => void;
  onStartQuickRace: (
    difficulty: AiDifficulty,
    raceLaps: number,
    weather: WeatherPreset,
    ghostMode: boolean,
    startCompound: TireCompound
  ) => void;
  onStartFullRace: (
    difficulty: AiDifficulty,
    raceLaps: number,
    startCompound: TireCompound,
    weather: WeatherPreset,
    ghostMode: boolean
  ) => void;
  onOpenSettings: () => void;
  isSettingsOpen: () => boolean;
}

const STORAGE_KEY = 'imola_selected_garage_v1';
const QUICK_PREFS_KEY = 'imola_quick_race_prefs_v1';
export const TRACK_STORAGE_KEY = 'apex_gp_selected_track_v1';
const WEATHER_STORAGE_KEY = 'apex_gp_weather_preset_v1';
const GHOST_STORAGE_KEY = 'apex_gp_ghost_mode_v1';

const STAT_ROWS: { key: keyof TeamDef['carStats']; label: string }[] = [
  { key: 'topSpeed', label: '최고속도' },
  { key: 'acceleration', label: '가속력' },
  { key: 'cornering', label: '코너링' },
  { key: 'braking', label: '제동력' },
  { key: 'tireManagement', label: '타이어' },
];

export class LobbyController {
  private readonly menuOverlay = document.getElementById('menu-overlay')!;
  private readonly viewLobby = document.getElementById('view-lobby')!;
  private readonly viewSolo = document.getElementById('view-solo')!;
  private readonly viewSetup = document.getElementById('view-setup')!;
  private readonly viewGarage = document.getElementById('view-garage')!;
  private readonly toastEl = document.getElementById('menu-toast')!;

  private readonly selectedSwatchEl = document.getElementById('lobby-selected-swatch')!;
  private readonly selectedTeamEl = document.getElementById('lobby-selected-team')!;
  private readonly selectedDriverEl = document.getElementById('lobby-selected-driver')!;
  private readonly setupModeTagEl = document.getElementById('setup-mode-tag')!;
  private readonly setupModeTitleEl = document.getElementById('setup-mode-title')!;
  private readonly setupCircuitPillsEl = document.getElementById('setup-circuit-pills')!;
  private readonly setupTeamSwatchEl = document.getElementById('setup-team-swatch')!;
  private readonly setupTeamNameEl = document.getElementById('setup-team-name')!;
  private readonly setupTeamStatsEl = document.getElementById('setup-team-stats')!;
  private readonly setupDriverChipsEl = document.getElementById('setup-driver-chips')!;
  private readonly setupAiOptionsEl = document.getElementById('setup-ai-options')!;
  private readonly setupLapsPillsEl = document.getElementById('setup-laps-pills')!;
  private readonly setupStartTitleEl = document.getElementById('setup-start-title')!;
  private readonly setupStartDescEl = document.getElementById('setup-start-desc')!;

  private readonly garageTeamListEl = document.getElementById('garage-team-list')!;
  private readonly garageSwatchPrimaryEl = document.getElementById('garage-swatch-primary')!;
  private readonly garageSwatchSecondaryEl = document.getElementById('garage-swatch-secondary')!;
  private readonly garageTeamNameEl = document.getElementById('garage-team-name')!;
  private readonly garageTraitPillsEl = document.getElementById('garage-trait-pills')!;
  private readonly garageDriverChipsEl = document.getElementById('garage-driver-chips')!;
  private readonly garageStatBarsEl = document.getElementById('garage-stat-bars')!;

  private readonly teams: TeamDef[];
  private readonly tracks: readonly TrackCatalogItem[];
  private readonly callbacks: LobbyCallbacks;
  private screenMode: ScreenMode = 'lobby';
  private pendingMode: SoloModeType = 'quick';
  private garageReturnMode: 'lobby' | 'setup' = 'lobby';
  private selectedTrackId: string;
  private selectedTeamIndex = 0;
  private selectedDriverIndex = 0;
  private quickDifficulty: AiDifficulty = 'normal';
  private quickLapsMode: QuickLapsMode = 'third';
  private fullDifficulty: AiDifficulty = 'normal';
  private fullLapsMode: FullLapsMode = 'full';
  private ttStartCompound: TireCompound = 'medium';
  private quickStartCompound: TireCompound = 'medium';
  private fullStartCompound: TireCompound = 'medium';
  private selectedWeather: WeatherPreset = 'dry';
  private ghostMode = false;
  private toastTimer: number | null = null;

  constructor(
    teams: TeamDef[],
    tracks: readonly TrackCatalogItem[],
    initialTrackId: string,
    callbacks: LobbyCallbacks
  ) {
    this.teams = teams;
    this.tracks = tracks;
    this.selectedTrackId = tracks.some((t) => t.id === initialTrackId)
      ? initialTrackId
      : tracks[0].id;
    this.callbacks = callbacks;
    this.restoreSelection();
    this.restoreQuickPrefs();
    this.restoreWeatherPreset();
    this.restoreGhostMode();
    this.bindButtons();
    this.renderAll();
    this.renderSetupView();
    this.setScreenMode('lobby', false);
  }

  /** 현재 선택된 서킷 메타데이터를 반환한다. */
  public getSelectedTrack(): TrackCatalogItem {
    return this.tracks.find((t) => t.id === this.selectedTrackId) ?? this.tracks[0];
  }

  /** 로비/설정 화면에서 서킷 선택 시 상태·UI 문구·랩 옵션을 동기화하고 콜백으로 트랙 교체를 알린다. */
  private selectTrack(trackId: string): void {
    if (this.selectedTrackId === trackId) return;
    if (!this.tracks.some((t) => t.id === trackId)) return;
    this.selectedTrackId = trackId;
    try {
      localStorage.setItem(TRACK_STORAGE_KEY, trackId);
    } catch {
      // 스토리지 오류 무시
    }
    this.renderSetupView();
    this.callbacks.onTrackChanged(trackId);
  }

  private getActiveCompound(): TireCompound {
    if (this.pendingMode === 'timetrial') return this.ttStartCompound;
    if (this.pendingMode === 'quick') return this.quickStartCompound;
    return this.fullStartCompound;
  }

  private setActiveCompound(tire: TireCompound): void {
    if (this.pendingMode === 'timetrial') {
      this.ttStartCompound = tire;
    } else if (this.pendingMode === 'quick') {
      this.quickStartCompound = tire;
    } else {
      this.fullStartCompound = tire;
    }
  }

  private getActiveDifficulty(): AiDifficulty {
    return this.pendingMode === 'full' ? this.fullDifficulty : this.quickDifficulty;
  }

  /** 2단계 세션 상세 설정 화면(#view-setup)의 트랙·차량·타이어·날씨·AI 옵션 UI를 현재 상태에 맞춰 렌더링한다. */
  private renderSetupView(): void {
    const activeTrack = this.getSelectedTrack();
    const team = this.getSelectedTeam();
    const driver = this.getSelectedDriver();

    if (this.pendingMode === 'timetrial') {
      this.setupModeTagEl.textContent = 'STEP 2 · TIME TRIAL';
      this.setupModeTitleEl.textContent = '개인 랩타임 설정';
      this.setupStartTitleEl.textContent = '랩타임 주행 시작 →';
      this.setupStartDescEl.textContent = `${activeTrack.shortName} · ${driver.code} · ${this.getActiveCompound().toUpperCase()} 타이어`;
    } else if (this.pendingMode === 'quick') {
      this.setupModeTagEl.textContent = 'STEP 2 · AI QUICK RACE';
      this.setupModeTitleEl.textContent = 'AI 퀵 레이스 설정';
      this.setupStartTitleEl.textContent = '퀵 레이스 출발 →';
      this.setupStartDescEl.textContent = `${activeTrack.shortName} · ${this.getResolvedQuickLaps()}랩 · 원샷 퀄리 후 22대 스타트`;
    } else {
      this.setupModeTagEl.textContent = 'STEP 2 · AI FULL RACE';
      this.setupModeTitleEl.textContent = 'AI 풀 레이스 설정';
      this.setupStartTitleEl.textContent = '풀 레이스 출발 →';
      this.setupStartDescEl.textContent = `${activeTrack.shortName} · ${this.getResolvedFullLaps()}랩 · Q1~Q3 시간제 퀄리파잉`;
    }

    // 1) 서킷 버튼
    this.setupCircuitPillsEl.innerHTML = '';
    for (const track of this.tracks) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `circuit-pill${track.id === this.selectedTrackId ? ' active' : ''}`;

      const nameEl = document.createElement('span');
      nameEl.className = 'circuit-pill-name';
      nameEl.textContent = track.shortName.replace(' CIRCUIT', '');

      const metaEl = document.createElement('span');
      metaEl.className = 'circuit-pill-meta';
      metaEl.textContent = `${(track.lengthMeters / 1000).toFixed(2)}km · ${track.drsCount} DRS`;

      btn.append(nameEl, metaEl);
      btn.addEventListener('click', () => {
        this.selectTrack(track.id);
      });
      this.setupCircuitPillsEl.appendChild(btn);
    }

    // 2) 선택된 차량 & 드라이버 빠른 선택 바
    this.setupTeamSwatchEl.style.background = `linear-gradient(180deg, ${team.colors.primary}, ${team.colors.secondary})`;
    this.setupTeamNameEl.textContent = team.name;
    this.setupTeamStatsEl.textContent = `최고속도 ${team.carStats.topSpeed} · 코너링 ${team.carStats.cornering} · 제동 ${team.carStats.braking}`;

    this.setupDriverChipsEl.innerHTML = '';
    team.drivers.forEach((drv, dIdx) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = `opt-pill${dIdx === this.selectedDriverIndex ? ' active' : ''}`;
      chip.textContent = `#${drv.number} ${drv.name} (${drv.code})`;
      chip.addEventListener('click', () => {
        this.selectedDriverIndex = dIdx;
        this.persistSelection();
        this.renderAll();
        this.renderSetupView();
        this.callbacks.onSelectionChanged(this.getSelectedTeam(), this.getSelectedDriver());
      });
      this.setupDriverChipsEl.appendChild(chip);
    });

    // 3) 시작 타이어 & 날씨
    const activeCompound = this.getActiveCompound();
    document.querySelectorAll<HTMLButtonElement>('#setup-tire-pills .opt-pill').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.tire === activeCompound);
    });
    document.querySelectorAll<HTMLButtonElement>('#setup-weather-pills .opt-pill').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.weather === this.selectedWeather);
    });

    // 4) AI 레이스 옵션 (랩타임 모드에서는 자동 숨김)
    const isAiRace = this.pendingMode !== 'timetrial';
    this.setupAiOptionsEl.classList.toggle('hidden', !isAiRace);
    if (isAiRace) {
      const activeDiff = this.getActiveDifficulty();
      document.querySelectorAll<HTMLButtonElement>('#setup-diff-pills .opt-pill').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.diff === activeDiff);
      });
      document.querySelectorAll<HTMLButtonElement>('#setup-ghost-pills .opt-pill').forEach((btn) => {
        btn.classList.toggle('active', (btn.dataset.ghost === 'on') === this.ghostMode);
      });

      this.setupLapsPillsEl.innerHTML = '';
      if (this.pendingMode === 'quick') {
        const quickOpts: Array<{ mode: QuickLapsMode; label: string }> = [
          { mode: 'third', label: `${activeTrack.quickLaps}랩 (1/3)` },
          { mode: 'short', label: '5랩 (단축)' },
        ];
        for (const opt of quickOpts) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = `opt-pill${this.quickLapsMode === opt.mode ? ' active' : ''}`;
          btn.textContent = opt.label;
          btn.addEventListener('click', () => {
            this.quickLapsMode = opt.mode;
            this.persistQuickPrefs();
            this.renderSetupView();
          });
          this.setupLapsPillsEl.appendChild(btn);
        }
      } else {
        const halfLaps = Math.max(15, Math.round(activeTrack.fullLaps * 0.5));
        const fullOpts: Array<{ mode: FullLapsMode; label: string }> = [
          { mode: 'full', label: `${activeTrack.fullLaps}랩 (풀)` },
          { mode: 'half', label: `${halfLaps}랩 (1/2)` },
          { mode: 'short', label: '12랩 (단축)' },
        ];
        for (const opt of fullOpts) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = `opt-pill${this.fullLapsMode === opt.mode ? ' active' : ''}`;
          btn.textContent = opt.label;
          btn.addEventListener('click', () => {
            this.fullLapsMode = opt.mode;
            this.renderSetupView();
          });
          this.setupLapsPillsEl.appendChild(btn);
        }
      }
    }
  }

  private getResolvedQuickLaps(): number {
    return this.quickLapsMode === 'short' ? 5 : this.getSelectedTrack().quickLaps;
  }

  private getResolvedFullLaps(): number {
    const full = this.getSelectedTrack().fullLaps;
    if (this.fullLapsMode === 'short') return 12;
    if (this.fullLapsMode === 'half') return Math.max(15, Math.round(full * 0.5));
    return full;
  }

  private restoreQuickPrefs(): void {
    try {
      const raw = localStorage.getItem(QUICK_PREFS_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as {
        difficulty?: AiDifficulty;
        lapsMode?: QuickLapsMode;
        laps?: number;
      };
      if (parsed.difficulty === 'easy' || parsed.difficulty === 'normal' || parsed.difficulty === 'hard') {
        this.quickDifficulty = parsed.difficulty;
      }
      if (parsed.lapsMode === 'third' || parsed.lapsMode === 'short') {
        this.quickLapsMode = parsed.lapsMode;
      } else if (parsed.laps === 5) {
        this.quickLapsMode = 'short';
      } else if (typeof parsed.laps === 'number') {
        this.quickLapsMode = 'third';
      }
    } catch {
      // Ignore storage errors
    }
  }

  private persistQuickPrefs(): void {
    try {
      localStorage.setItem(
        QUICK_PREFS_KEY,
        JSON.stringify({ difficulty: this.quickDifficulty, lapsMode: this.quickLapsMode })
      );
    } catch {
      // Ignore storage errors
    }
  }

  private restoreWeatherPreset(): void {
    try {
      const saved = localStorage.getItem(WEATHER_STORAGE_KEY);
      if (saved === 'dry' || saved === 'wet' || saved === 'dynamic') {
        this.selectedWeather = saved;
      }
    } catch {
      // 스토리지 오류 무시
    }
  }

  private persistWeatherPreset(): void {
    try {
      localStorage.setItem(WEATHER_STORAGE_KEY, this.selectedWeather);
    } catch {
      // 스토리지 오류 무시
    }
  }

  private restoreGhostMode(): void {
    try {
      this.ghostMode = localStorage.getItem(GHOST_STORAGE_KEY) === 'on';
    } catch {
      this.ghostMode = false;
    }
  }

  private persistGhostMode(): void {
    try {
      localStorage.setItem(GHOST_STORAGE_KEY, this.ghostMode ? 'on' : 'off');
    } catch {
      // 스토리지 오류 무시
    }
  }

  private restoreSelection(): void {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as { teamId?: string; driverIndex?: number };
      const idx = this.teams.findIndex((t) => t.id === parsed.teamId);
      if (idx >= 0) {
        this.selectedTeamIndex = idx;
      }
      if (parsed.driverIndex === 0 || parsed.driverIndex === 1) {
        this.selectedDriverIndex = parsed.driverIndex;
      }
    } catch {
      // Fallback to first team/driver
    }
  }

  private persistSelection(): void {
    try {
      const team = this.getSelectedTeam();
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ teamId: team.id, driverIndex: this.selectedDriverIndex })
      );
    } catch {
      // Ignore storage errors
    }
  }

  public getSelectedTeam(): TeamDef {
    return this.teams[this.selectedTeamIndex] ?? this.teams[0];
  }

  public getSelectedDriver(): TeamDriverDef {
    const team = this.getSelectedTeam();
    return team.drivers[this.selectedDriverIndex] ?? team.drivers[0];
  }

  public getScreenMode(): ScreenMode {
    return this.screenMode;
  }

  public setScreenMode(mode: ScreenMode, notify = true): void {
    this.screenMode = mode;
    this.menuOverlay.classList.toggle('hidden', mode === 'race');
    this.viewLobby.classList.toggle('hidden', mode !== 'lobby');
    this.viewSolo.classList.toggle('hidden', mode !== 'solo');
    this.viewSetup.classList.toggle('hidden', mode !== 'setup');
    this.viewGarage.classList.toggle('hidden', mode !== 'garage');
    if (mode === 'setup') {
      this.renderSetupView();
    }
    if (notify) {
      this.callbacks.onScreenModeChanged(mode);
    }
  }

  private bindButtons(): void {
    // Main Lobby
    document.getElementById('btn-menu-solo')!.addEventListener('click', () => {
      this.setScreenMode('solo');
    });
    document.getElementById('btn-menu-multi')!.addEventListener('click', () => {
      this.showToast('멀티플레이 모드는 추후 Phase 4에서 지원 예정입니다.');
    });
    document.getElementById('btn-menu-garage')!.addEventListener('click', () => {
      this.garageReturnMode = 'lobby';
      this.setScreenMode('garage');
    });
    document.getElementById('btn-menu-settings')!.addEventListener('click', () => {
      this.callbacks.onOpenSettings();
    });

    // Step 1: Solo Mode Selection (모드 선택 후 2단계 설정 뷰로 이동)
    document.getElementById('btn-solo-back')!.addEventListener('click', () => {
      this.setScreenMode('lobby');
    });
    document.getElementById('btn-solo-timetrial')!.addEventListener('click', () => {
      this.pendingMode = 'timetrial';
      this.setScreenMode('setup');
    });
    document.getElementById('btn-solo-quick')!.addEventListener('click', () => {
      this.pendingMode = 'quick';
      this.setScreenMode('setup');
    });
    document.getElementById('btn-solo-full')!.addEventListener('click', () => {
      this.pendingMode = 'full';
      this.setScreenMode('setup');
    });

    // Step 2: Session Setup View (트랙 · 차량 · 타이어 · 날씨 · 랩 수 · 난이도 선택 후 출발)
    document.getElementById('btn-setup-back')!.addEventListener('click', () => {
      this.setScreenMode('solo');
    });
    document.getElementById('btn-setup-garage')!.addEventListener('click', () => {
      this.garageReturnMode = 'setup';
      this.setScreenMode('garage');
    });
    document.getElementById('btn-setup-team-prev')!.addEventListener('click', () => {
      this.selectedTeamIndex = (this.selectedTeamIndex - 1 + this.teams.length) % this.teams.length;
      this.persistSelection();
      this.renderAll();
      this.renderSetupView();
      this.callbacks.onSelectionChanged(this.getSelectedTeam(), this.getSelectedDriver());
    });
    document.getElementById('btn-setup-team-next')!.addEventListener('click', () => {
      this.selectedTeamIndex = (this.selectedTeamIndex + 1) % this.teams.length;
      this.persistSelection();
      this.renderAll();
      this.renderSetupView();
      this.callbacks.onSelectionChanged(this.getSelectedTeam(), this.getSelectedDriver());
    });
    document.querySelectorAll<HTMLButtonElement>('#setup-tire-pills .opt-pill').forEach((btn) => {
      btn.addEventListener('click', () => {
        const tire = btn.dataset.tire as TireCompound | undefined;
        if (
          tire === 'soft' ||
          tire === 'medium' ||
          tire === 'hard' ||
          tire === 'intermediate' ||
          tire === 'wet'
        ) {
          this.setActiveCompound(tire);
          this.renderSetupView();
        }
      });
    });
    document.querySelectorAll<HTMLButtonElement>('#setup-weather-pills .opt-pill').forEach((btn) => {
      btn.addEventListener('click', () => {
        const w = btn.dataset.weather as WeatherPreset | undefined;
        if (w === 'dry' || w === 'wet' || w === 'dynamic') {
          this.selectedWeather = w;
          this.persistWeatherPreset();
          this.renderSetupView();
        }
      });
    });
    document.querySelectorAll<HTMLButtonElement>('#setup-diff-pills .opt-pill').forEach((btn) => {
      btn.addEventListener('click', () => {
        const diff = btn.dataset.diff as AiDifficulty | undefined;
        if (diff === 'easy' || diff === 'normal' || diff === 'hard') {
          if (this.pendingMode === 'full') {
            this.fullDifficulty = diff;
          } else {
            this.quickDifficulty = diff;
            this.persistQuickPrefs();
          }
          this.renderSetupView();
        }
      });
    });
    document.querySelectorAll<HTMLButtonElement>('#setup-ghost-pills .opt-pill').forEach((btn) => {
      btn.addEventListener('click', () => {
        const g = btn.dataset.ghost;
        if (g === 'on' || g === 'off') {
          this.ghostMode = g === 'on';
          this.persistGhostMode();
          this.renderSetupView();
        }
      });
    });
    document.getElementById('btn-setup-start')!.addEventListener('click', () => {
      if (this.pendingMode === 'timetrial') {
        this.callbacks.onStartTimeTrial(this.selectedWeather, this.ttStartCompound);
      } else if (this.pendingMode === 'quick') {
        this.callbacks.onStartQuickRace(
          this.quickDifficulty,
          this.getResolvedQuickLaps(),
          this.selectedWeather,
          this.ghostMode,
          this.quickStartCompound
        );
      } else {
        this.callbacks.onStartFullRace(
          this.fullDifficulty,
          this.getResolvedFullLaps(),
          this.fullStartCompound,
          this.selectedWeather,
          this.ghostMode
        );
      }
    });

    // Garage
    document.getElementById('btn-garage-back')!.addEventListener('click', () => {
      this.setScreenMode(this.garageReturnMode);
    });
    document.getElementById('btn-garage-confirm')!.addEventListener('click', () => {
      this.setScreenMode(this.garageReturnMode);
    });
    document.getElementById('btn-garage-race')!.addEventListener('click', () => {
      this.setScreenMode(this.garageReturnMode === 'setup' ? 'setup' : 'solo');
    });

    // Escape returns one step up: setup -> solo -> lobby, garage -> garageReturnMode
    window.addEventListener('keydown', (e) => {
      if (e.code !== 'Escape') return;
      if (this.callbacks.isSettingsOpen()) return;
      if (this.screenMode === 'setup') {
        e.preventDefault();
        this.setScreenMode('solo');
      } else if (this.screenMode === 'solo') {
        e.preventDefault();
        this.setScreenMode('lobby');
      } else if (this.screenMode === 'garage') {
        e.preventDefault();
        this.setScreenMode(this.garageReturnMode);
      }
    });
  }

  private showToast(message: string): void {
    this.toastEl.textContent = message;
    this.toastEl.classList.remove('hidden');
    if (this.toastTimer !== null) {
      window.clearTimeout(this.toastTimer);
    }
    this.toastTimer = window.setTimeout(() => {
      this.toastEl.classList.add('hidden');
      this.toastTimer = null;
    }, 2600);
  }

  private renderAll(): void {
    this.renderSelectedBanner();
    this.renderGarageTeamList();
    this.renderGarageDetails();
  }

  private renderSelectedBanner(): void {
    const team = this.getSelectedTeam();
    const driver = this.getSelectedDriver();
    this.selectedSwatchEl.style.background = `linear-gradient(180deg, ${team.colors.primary}, ${team.colors.secondary})`;
    this.selectedTeamEl.textContent = team.name;
    this.selectedDriverEl.textContent = `#${driver.number} ${driver.name} (${driver.code})`;
  }

  private renderGarageTeamList(): void {
    this.garageTeamListEl.innerHTML = '';
    this.teams.forEach((team, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `team-item${idx === this.selectedTeamIndex ? ' selected' : ''}`;

      const bar = document.createElement('span');
      bar.className = 'team-item-bar';
      bar.style.background = `linear-gradient(180deg, ${team.colors.primary}, ${team.colors.secondary})`;

      const meta = document.createElement('div');
      meta.className = 'team-item-meta';

      const name = document.createElement('span');
      name.className = 'team-item-name';
      name.textContent = team.name;

      const drivers = document.createElement('span');
      drivers.className = 'team-item-drivers';
      drivers.textContent = `${team.drivers[0].code} · ${team.drivers[1].code}`;

      meta.append(name, drivers);
      btn.append(bar, meta);
      btn.addEventListener('click', () => {
        this.selectedTeamIndex = idx;
        this.persistSelection();
        this.renderAll();
        this.callbacks.onSelectionChanged(this.getSelectedTeam(), this.getSelectedDriver());
      });
      this.garageTeamListEl.appendChild(btn);
    });
  }

  private renderGarageDetails(): void {
    const team = this.getSelectedTeam();
    this.garageSwatchPrimaryEl.style.backgroundColor = team.colors.primary;
    this.garageSwatchSecondaryEl.style.backgroundColor = team.colors.secondary;
    this.garageTeamNameEl.textContent = team.name;

    // Strength / Weakness / Balanced trait pills
    const sortedStats = [...STAT_ROWS].sort(
      (a, b) => team.carStats[b.key] - team.carStats[a.key]
    );
    const best = sortedStats[0];
    const worst = sortedStats[sortedStats.length - 1];
    const total = STAT_ROWS.reduce((sum, r) => sum + team.carStats[r.key], 0);
    this.garageTraitPillsEl.innerHTML = '';

    const balancedPill = document.createElement('span');
    balancedPill.className = 'trait-pill neutral';
    balancedPill.textContent = `BALANCED ${total}`;

    const strengthPill = document.createElement('span');
    strengthPill.className = 'trait-pill strength';
    strengthPill.textContent = `강점: ${best.label} ${team.carStats[best.key]}`;

    const weaknessPill = document.createElement('span');
    weaknessPill.className = 'trait-pill weakness';
    weaknessPill.textContent = `약점: ${worst.label} ${team.carStats[worst.key]}`;

    this.garageTraitPillsEl.append(balancedPill, strengthPill, weaknessPill);

    // Driver chips
    this.garageDriverChipsEl.innerHTML = '';
    team.drivers.forEach((driver, dIdx) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = `driver-chip${dIdx === this.selectedDriverIndex ? ' selected' : ''}`;

      const code = document.createElement('span');
      code.className = 'driver-chip-code';
      code.textContent = `#${driver.number} · ${driver.code}`;

      const name = document.createElement('span');
      name.className = 'driver-chip-name';
      name.textContent = driver.name;

      chip.append(code, name);
      chip.addEventListener('click', () => {
        this.selectedDriverIndex = dIdx;
        this.persistSelection();
        this.renderSelectedBanner();
        this.renderGarageDetails();
        this.callbacks.onSelectionChanged(this.getSelectedTeam(), this.getSelectedDriver());
      });
      this.garageDriverChipsEl.appendChild(chip);
    });

    // 5 Car Performance Stat Bars (scale 78..100 for crisp balanced contrast)
    this.garageStatBarsEl.innerHTML = '';
    for (const rowDef of STAT_ROWS) {
      const val = team.carStats[rowDef.key];
      const pct = Math.max(12, Math.min(100, ((val - 78) / 22) * 100));

      const row = document.createElement('div');
      row.className = 'stat-row';

      const nameEl = document.createElement('span');
      nameEl.className = 'stat-name';
      nameEl.textContent = rowDef.label;

      const track = document.createElement('div');
      track.className = 'stat-track';
      const fill = document.createElement('div');
      fill.className = 'stat-fill';
      fill.style.width = `${pct.toFixed(0)}%`;
      track.appendChild(fill);

      const valEl = document.createElement('span');
      valEl.className = 'stat-val';
      valEl.textContent = String(val);

      row.append(nameEl, track, valEl);
      this.garageStatBarsEl.appendChild(row);
    }
  }
}
