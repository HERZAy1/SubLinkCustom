/** Hash routing for the single-page app (no router dependency). */
import { useEffect, useState } from 'react';

export type RouteName = 'subscriptions' | 'catalog' | 'profiles' | 'settings';

export interface RouteInfo {
  name: RouteName;
  params: URLSearchParams;
}

export const ROUTE_LABELS: Record<RouteName, string> = {
  subscriptions: '订阅',
  catalog: '规则库',
  profiles: '分流配置',
  settings: '设置',
};

const ROUTE_NAMES: readonly RouteName[] = ['subscriptions', 'catalog', 'profiles', 'settings'];

export const DEFAULT_ROUTE: RouteName = 'subscriptions';

export function parseHash(hash: string): RouteInfo {
  const raw = hash.replace(/^#\/?/, '');
  const [pathPart = '', queryPart = ''] = raw.split('?');
  const segment = pathPart.split('/')[0] ?? '';
  const name = ROUTE_NAMES.find((item) => item === segment) ?? DEFAULT_ROUTE;
  return { name, params: new URLSearchParams(queryPart) };
}

export function navigate(name: RouteName, params?: Record<string, string>): void {
  const search = params && Object.keys(params).length > 0 ? `?${new URLSearchParams(params).toString()}` : '';
  window.location.hash = `#/${name}${search}`;
}

export function useHashRoute(): RouteInfo {
  const [route, setRoute] = useState<RouteInfo>(() =>
    parseHash(typeof window === 'undefined' ? '' : window.location.hash),
  );

  useEffect(() => {
    const onHashChange = () => setRoute(parseHash(window.location.hash));
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  return route;
}
