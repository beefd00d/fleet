import { useEffect, useState } from 'react';
import type { UpdateState } from '../../shared';

const pollMilliseconds = 1000;
const answerLimitMilliseconds = 5000;

export interface UpdateProgress {
  state: UpdateState;
  /** False while Fleet restarts. */
  isConnected: boolean;
}

/**
 * Follows an update across the restart, and loads the page again at the end, because it then belongs to another
 * version of Fleet.
 */
export function useUpdateProgress(initialState: UpdateState): UpdateProgress {
  const [progress, setProgress] = useState<UpdateProgress | null>(null);
  const isRunning = initialState.request?.isRunning ?? false;

  useEffect(() => {
    if (!isRunning) {
      return undefined;
    }
    let isWatching = true;
    let timer: ReturnType<typeof setTimeout>;
    const ask = async () => {
      const state = await fetchProgress();
      if (!isWatching) {
        return;
      }
      if (state && !state.request?.isRunning) {
        window.location.reload();
        return;
      }
      setProgress((before) => ({ state: state ?? before?.state ?? initialState, isConnected: Boolean(state) }));
      timer = setTimeout(() => void ask(), pollMilliseconds);
    };
    void ask();
    return () => {
      isWatching = false;
      clearTimeout(timer);
    };
  }, [isRunning, initialState]);

  return isRunning && progress ? progress : { state: initialState, isConnected: true };
}

/** Null while Fleet does not answer. Tailscale Serve then answers with an error of its own. */
async function fetchProgress(): Promise<UpdateState | null> {
  try {
    const response = await fetch('/update-progress', { signal: AbortSignal.timeout(answerLimitMilliseconds) });
    return response.ok ? ((await response.json()) as UpdateState) : null;
  } catch {
    return null;
  }
}
