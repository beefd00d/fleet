import { execFileSync } from 'node:child_process';

/** These tests run against what is shipped, so they build it first. */
export default function buildFleet() {
  execFileSync('pnpm', ['build'], { stdio: 'pipe', env: { ...process.env, NODE_ENV: 'production' } });
}
