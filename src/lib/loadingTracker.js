import { useEffect, useSyncExternalStore } from 'react';

const activeTokens = new Set();
const listeners = new Set();
let tokenCounter = 0;

function notify() {
  for (const listener of listeners) {
    listener();
  }
}

function subscribe(listener) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot() {
  return activeTokens.size > 0;
}

/**
 * Starts a tracked blocking load operation and returns an idempotent stop function.
 * Never use for background polling, chat signals, reactions, or silent session checks.
 */
export function beginBlockingLoad(label = 'load') {
  const id = `${String(label)}:${++tokenCounter}`;
  activeTokens.add(id);
  notify();

  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    if (activeTokens.delete(id)) {
      notify();
    }
  };
}

export function useIsBlockingLoading() {
  return useSyncExternalStore(subscribe, getSnapshot, () => false);
}

/**
 * Declaratively binds a component's blocking loading flag to the global loading bar
 * with guaranteed cleanup on unmount or state transition.
 */
export function useBlockingLoadingEffect(isLoading, label = 'view') {
  useEffect(() => {
    if (!isLoading) return undefined;
    return beginBlockingLoad(label);
  }, [isLoading, label]);
}
