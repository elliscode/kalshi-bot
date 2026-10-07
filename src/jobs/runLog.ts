// Human-readable log for one run, printed as it goes and stored on strategy_runs.log.
export class RunLog {
  private readonly lines: string[] = [];
  private readonly echo: boolean;

  constructor(echo = true) {
    this.echo = echo;
  }

  line = (msg = ''): void => {
    this.lines.push(msg);
    if (this.echo) console.log(msg);
  };

  // Terminal-only progress for slow steps; not stored in the run log.
  progress = (msg: string): void => {
    if (this.echo) console.log(msg);
  };

  text(): string {
    return this.lines.join('\n');
  }
}
