// Loaded before a process of Fleet, so that a test need not wait for what it repeats each minute.
const minuteMilliseconds = 60_000;
const shortMilliseconds = 200;
const { setInterval: repeat } = globalThis;
globalThis.setInterval = (callback, milliseconds, ...rest) =>
  repeat(callback, milliseconds === minuteMilliseconds ? shortMilliseconds : milliseconds, ...rest);
