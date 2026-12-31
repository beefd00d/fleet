import { eq, sql } from 'drizzle-orm';
import type { Database } from '../server/database/connection';
import { jobStep } from '../server/database/schema';
import { describeError, writeLog } from '../server/log';
import { hideSecrets } from '../server/secrets/hideSecrets';

const saveMilliseconds = 300;
const longestLine = 2000;
const mostCharacters = 1_000_000;
const cutNote = 'The rest of this output is not kept, because there is too much of it';

/** The output of one step. Collects lines for a moment, so that a busy step does not write to the disk for each one. */
export class StepLog {
  private waiting = '';
  private written = 0;
  private isCut = false;
  private lastProblem: string | undefined;
  private readonly timer: NodeJS.Timeout;

  constructor(
    private readonly database: Database,
    private readonly stepId: string,
    private readonly knownSecrets: ReadonlySet<string>,
  ) {
    this.timer = setInterval(() => this.trySave(), saveMilliseconds);
  }

  readonly write = (text: string) => {
    // SQLite counts the characters of a text only up to a NUL.
    for (const line of text.replaceAll('\0', '').split(/\r?\n/)) {
      if (this.isCut) return;
      // Hidden before it is cut, because a half secret would not be recognized.
      const shown = hideSecrets(line, this.knownSecrets).slice(0, longestLine);
      this.written += shown.length;
      this.isCut = this.written > mostCharacters;
      this.waiting += `${this.isCut ? cutNote : shown}\n`;
    }
  };

  /** Throws when it cannot be saved, and then keeps it. */
  save() {
    if (!this.waiting) return;
    this.database
      .update(jobStep)
      .set({ output: sql`${jobStep.output} || ${this.waiting}` })
      .where(eq(jobStep.id, this.stepId))
      .run();
    this.waiting = '';
  }

  /** Must be called once, whatever happens to the step. `save` can still be called for what did not fit. */
  close() {
    clearInterval(this.timer);
    this.trySave();
  }

  /** What cannot be saved now, such as with a full disk, waits for the next time. A job must not fail because of it. */
  private trySave() {
    try {
      this.save();
    } catch (error) {
      const problem = describeError(error);
      if (problem !== this.lastProblem)
        writeLog('warning', 'The output of a step could not be saved', { error: problem });
      this.lastProblem = problem;
    }
  }
}
