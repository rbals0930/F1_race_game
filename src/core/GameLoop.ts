export class GameLoop {
  private readonly fixedDt = 1 / 60;
  private readonly maxFrameDt = 0.05;
  private accumulator = 0;
  private lastTime = 0;
  private rafId: number | null = null;
  private running = false;

  constructor(
    private readonly onStep: (dt: number) => void,
    private readonly onRender: (alpha: number, renderDt: number) => void
  ) {}

  public start(): void {
    if (this.running) return;
    this.running = true;
    this.lastTime = performance.now();
    this.rafId = requestAnimationFrame(this.tick);
  }

  public stop(): void {
    this.running = false;
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private tick = (now: number): void => {
    if (!this.running) return;
    const rawDt = Math.min(this.maxFrameDt, Math.max(0, (now - this.lastTime) / 1000));
    this.lastTime = now;
    this.accumulator += rawDt;

    while (this.accumulator >= this.fixedDt) {
      this.onStep(this.fixedDt);
      this.accumulator -= this.fixedDt;
    }

    const alpha = this.accumulator / this.fixedDt;
    this.onRender(alpha, rawDt);
    this.rafId = requestAnimationFrame(this.tick);
  };
}
