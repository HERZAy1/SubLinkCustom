/** useResource: load-on-mount (and on dependency change) with loading/error/reload. */
import { useCallback, useEffect, useRef, useState } from 'react';
import { toErrorMessage } from '../lib/errors';

export type ResourceUpdater<T> = T | undefined | ((previous: T | undefined) => T | undefined);

export interface Resource<T> {
  data: T | undefined;
  error: string | undefined;
  loading: boolean;
  /** Re-run the loader (shows the loading state again). */
  reload: () => void;
  /** Local updates after mutations, without a refetch. */
  setData: (next: ResourceUpdater<T>) => void;
}

/**
 * `deps` is the caller-declared dependency list; the loader itself is kept in a ref so
 * inline arrow functions do not retrigger the request on every render.
 */
export function useResource<T>(loader: () => Promise<T>, deps: readonly unknown[]): Resource<T> {
  const loaderRef = useRef(loader);
  loaderRef.current = loader;

  const [data, setDataRaw] = useState<T | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);

  const reload = useCallback(() => setTick((value) => value + 1), []);

  const setData = useCallback((next: ResourceUpdater<T>) => {
    setDataRaw((previous) => (typeof next === 'function' ? (next as (prev: T | undefined) => T | undefined)(previous) : next));
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(undefined);
    loaderRef.current().then(
      (value) => {
        if (cancelled) return;
        setDataRaw(value);
        setLoading(false);
      },
      (cause: unknown) => {
        if (cancelled) return;
        setError(toErrorMessage(cause));
        setLoading(false);
      },
    );
    return () => {
      cancelled = true;
    };
    // `tick` forces a manual reload; `deps` are supplied by the caller.
  }, [tick, ...deps]);

  return { data, error, loading, reload, setData };
}
