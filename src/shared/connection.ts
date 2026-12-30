/** Every answer of a page, server function or route names the build that runs, and every page the build that made it. */
export const buildHeader = 'x-fleet-build';
export const buildMetaName = 'fleet-build';

/** What the browser gets instead of the reason, which only the log has. The browser recognizes it by this exact text. */
export const serverProblem = 'Fleet could not do this. The reason is in its log.';
