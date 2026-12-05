/**
 * useNow: a coarse clock that re-renders on an interval.
 *
 * Countdown-style copy ("下次 09:30", "即将自动更新") must not be a frozen snapshot of
 * the last API response, but the UI still does not poll the backend — this only ticks
 * the local clock.
 */
import { useEffect, useState } from 'react';

export function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}
