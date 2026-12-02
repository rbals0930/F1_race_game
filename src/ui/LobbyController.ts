import type { AiDifficulty } from '../ai/AiDriver';
import type { TeamDef, TeamDriverDef } from '../track/types';

export type ScreenMode = 'lobby' | 'solo' | 'garage' | 'race';

export interface LobbyCallbacks {
  onSelectionChanged: (team: TeamDef, driver: TeamDriverDef) => void;
  onStartTimeTrial: () => void;
  onStartQuickRace: (difficulty: AiDifficulty, raceLaps: number) => void;
  onOpenSettings: () => void;
  isSettingsOpen: () => boolean;
}

const STORAGE_KEY = 'imola_selected_garage_v1';
const QUICK_PREFS_KEY = 'imola_quick_race_prefs_v1';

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
  private readonly viewGarage = document.getElementById('view-garage')!;
  private readonly toastEl = document.getElementById('menu-toast')!;

  private readonly selectedSwatchEl = document.getElementById('lobby-selected-swatch')!;
  private readonly selectedTeamEl = document.getElementById('lobby-selected-team')!;
  private readonly selectedDriverEl = document.getElementById('lobby-selected-driver')!;

  private readonly garageTeamListEl = document.getElementById('garage-team-list')!;
  private readonly garageSwatchPrimaryEl = document.getElementById('garage-swatch-primary')!;
  private readonly garageSwatchSecondaryEl = document.getElementById('garage-swatch-secondary')!;
  private readonly garageTeamNameEl = document.getElementById('garage-team-name')!;
  private readonly garageTraitPillsEl = document.getElementById('garage-trait-pills')!;
  private readonly garageDriverChipsEl = document.getElementById('garage-driver-chips')!;
  private readonly garageStatBarsEl = document.getElementById('garage-stat-bars')!;

  private readonly teams: TeamDef[];
  private readonly callbacks: LobbyCallbacks;
  private screenMode: ScreenMode = 'lobby';
  private selectedTeamIndex = 0;
  private selectedDriverIndex = 0;
  private quickDifficulty: AiDifficulty = 'normal';
  private quickRaceLaps = 21;
  private toastTimer: number | null = null;

  constructor(teams: TeamDef[], callbacks: LobbyCallbacks) {
    this.teams = teams;
    this.callbacks = callbacks;
    this.restoreSelection();
    this.restoreQuickPrefs();
    this.bindButtons();
    this.renderAll();
    this.renderQuickPrefs();
    this.setScreenMode('lobby');
  }

  private restoreQuickPrefs(): void {
    try {
      const raw = localStorage.getItem(QUICK_PREFS_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as { difficulty?: AiDifficulty; laps?: number };
      if (parsed.difficulty === 'easy' || parsed.difficulty === 'normal' || parsed.difficulty === 'hard') {
        this.quickDifficulty = parsed.difficulty;
      }
      if (parsed.laps === 21 || parsed.laps === 5) {
        this.quickRaceLaps = parsed.laps;
      }
    } catch {
      // Ignore storage errors
    }
  }

  private persistQuickPrefs(): void {
    try {
      localStorage.setItem(
        QUICK_PREFS_KEY,
        JSON.stringify({ difficulty: this.quickDifficulty, laps: this.quickRaceLaps })
      );
    } catch {
      // Ignore storage errors
    }
  }

  private renderQuickPrefs(): void {
    document.querySelectorAll<HTMLButtonElement>('#quick-diff-pills .opt-pill').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.diff === this.quickDifficulty);
    });
    document.querySelectorAll<HTMLButtonElement>('#quick-laps-pills .opt-pill').forEach((btn) => {
      btn.classList.toggle('active', Number(btn.dataset.laps) === this.quickRaceLaps);
    });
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

  public setScreenMode(mode: ScreenMode): void {
    this.screenMode = mode;
    this.menuOverlay.classList.toggle('hidden', mode === 'race');
    this.viewLobby.classList.toggle('hidden', mode !== 'lobby');
    this.viewSolo.classList.toggle('hidden', mode !== 'solo');
    this.viewGarage.classList.toggle('hidden', mode !== 'garage');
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
      this.setScreenMode('garage');
    });
    document.getElementById('btn-menu-settings')!.addEventListener('click', () => {
      this.callbacks.onOpenSettings();
    });

    // Solo Mode Selection
    document.getElementById('btn-solo-back')!.addEventListener('click', () => {
      this.setScreenMode('lobby');
    });
    document.getElementById('btn-solo-timetrial')!.addEventListener('click', () => {
      this.setScreenMode('race');
      this.callbacks.onStartTimeTrial();
    });
    document.getElementById('btn-solo-quick')!.addEventListener('click', () => {
      this.setScreenMode('race');
      this.callbacks.onStartQuickRace(this.quickDifficulty, this.quickRaceLaps);
    });
    document.querySelectorAll<HTMLButtonElement>('#quick-diff-pills .opt-pill').forEach((btn) => {
      btn.addEventListener('click', () => {
        const diff = btn.dataset.diff as AiDifficulty | undefined;
        if (diff === 'easy' || diff === 'normal' || diff === 'hard') {
          this.quickDifficulty = diff;
          this.persistQuickPrefs();
          this.renderQuickPrefs();
        }
      });
    });
    document.querySelectorAll<HTMLButtonElement>('#quick-laps-pills .opt-pill').forEach((btn) => {
      btn.addEventListener('click', () => {
        const laps = Number(btn.dataset.laps);
        if (laps === 21 || laps === 5) {
          this.quickRaceLaps = laps;
          this.persistQuickPrefs();
          this.renderQuickPrefs();
        }
      });
    });
    document.getElementById('btn-solo-full')!.addEventListener('click', () => {
      this.showToast('AI 풀 레이스 (Q1~Q3 · 피트스톱 · 63랩)는 Phase 3에서 구현 예정입니다.');
    });

    // Garage
    document.getElementById('btn-garage-back')!.addEventListener('click', () => {
      this.setScreenMode('lobby');
    });
    document.getElementById('btn-garage-confirm')!.addEventListener('click', () => {
      this.setScreenMode('lobby');
    });
    document.getElementById('btn-garage-race')!.addEventListener('click', () => {
      this.setScreenMode('race');
      this.callbacks.onStartTimeTrial();
    });

    // Escape returns from Solo/Garage back to Lobby (unless settings modal is open)
    window.addEventListener('keydown', (e) => {
      if (e.code !== 'Escape') return;
      if (this.callbacks.isSettingsOpen()) return;
      if (this.screenMode === 'solo' || this.screenMode === 'garage') {
        e.preventDefault();
        this.setScreenMode('lobby');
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
