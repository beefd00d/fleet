import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { startOnPort, startProcessGroup, type RunningProcess } from '../startFleet';

const running: RunningProcess = { output: () => '', stop: () => Promise.resolve(0) };
const taken = new Error('listen EADDRINUSE: address already in use');

it('takes another port when the first one was taken meanwhile', async () => {
  const start = vi.fn().mockRejectedValueOnce(taken).mockResolvedValue(running);
  const findPort = vi.fn().mockResolvedValueOnce(5001).mockResolvedValueOnce(5002);
  expect(await startOnPort(undefined, start, findPort)).toEqual({ port: '5002', running });
});

it('gives up after some tries, and at once with a fixed port or for another reason', async () => {
  const start = vi.fn().mockRejectedValue(taken);
  const findPort = () => Promise.resolve(5001);
  await expect(startOnPort(undefined, start, findPort)).rejects.toThrow('EADDRINUSE');
  expect(start).toHaveBeenCalledTimes(5);
  start.mockClear();
  await expect(startOnPort('5003', start, findPort)).rejects.toThrow('EADDRINUSE');
  expect(start).toHaveBeenCalledTimes(1);
  start.mockClear().mockRejectedValue(new Error('No database'));
  await expect(startOnPort(undefined, start, findPort)).rejects.toThrow('No database');
  expect(start).toHaveBeenCalledTimes(1);
});

describe('a group of programs', () => {
  // As `pnpm dev`: the first program starts another one, which does not end with it.
  const command = ['sh', '-c', 'sleep 300 & echo "child $!"; echo ready; wait'];
  const readChild = (text: string) => Number(/child (\d+)/.exec(text)?.[1]);
  const isRunning = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const expectToEnd = async (pid: number) => {
    expect(pid).toBeGreaterThan(0);
    await expect.poll(() => isRunning(pid), { timeout: 5000 }).toBe(false);
  };

  it('ends as a whole when it is stopped', async () => {
    const group = await startProcessGroup(command, {}, { readyText: 'ready', limitMilliseconds: 5000 });
    const child = readChild(group.output());
    expect(isRunning(child)).toBe(true);
    await group.stop();
    await expectToEnd(child);
  });

  it('ends as a whole when it is not ready in time', async () => {
    const problem = await startProcessGroup(command, {}, { readyText: 'never', limitMilliseconds: 1000 }).then(
      () => '',
      (error: unknown) => String(error),
    );
    expect(problem).toContain('"never" did not appear');
    await expectToEnd(readChild(problem));
  });

  it('ends as a whole when its first program ends', async () => {
    const ending = ['sh', '-c', 'sleep 300 & echo "child $!"; exit 3'];
    const problem = await startProcessGroup(ending, {}, { readyText: 'never', limitMilliseconds: 5000 }).then(
      () => '',
      (error: unknown) => String(error),
    );
    expect(problem).toContain('Ended with code 3');
    await expectToEnd(readChild(problem));
  });

  it('ends as a whole when the test run is killed', async () => {
    const program = `
      const { startProcessGroup } = await import('./tests/startFleet.ts');
      const group = await startProcessGroup(${JSON.stringify(command)}, {}, { readyText: 'ready', limitMilliseconds: 5000 });
      console.log(group.output());
    `;
    const run = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', program]);
    const [output] = (await once(run.stdout, 'data')) as [Buffer];
    const child = readChild(output.toString());
    expect(isRunning(child)).toBe(true);
    run.kill('SIGKILL');
    await expectToEnd(child);
  });
});
