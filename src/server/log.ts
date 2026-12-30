type LogLevel = 'info' | 'warning' | 'error';

/** One line of JSON for each message. Never pass a secret or a whole request. */
export function writeLog(level: LogLevel, message: string, details: Record<string, unknown> = {}) {
  process.stdout.write(`${JSON.stringify({ time: new Date().toISOString(), level, message, ...details })}\n`);
}

export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
