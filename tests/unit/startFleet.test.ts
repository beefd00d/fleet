import { expect, it, vi } from 'vitest';
import { startOnPort, type RunningProcess } from '../startFleet';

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
