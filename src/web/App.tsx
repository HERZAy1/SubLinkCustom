/** App: auth gate + hash-routed shell for the four pages. */
import { useCallback, useEffect, useState } from 'react';
import { api, onUnauthorized } from './lib/api';
import { toErrorMessage } from './lib/errors';
import { APP_VERSION } from './lib/version';
import { navigate, useHashRoute } from './hooks/useHashRoute';
import type { RouteName } from './hooks/useHashRoute';
import { parseSettingsTab } from './lib/settingsTabs';
import type { SettingsTab } from './lib/settingsTabs';
import { ToastProvider, useToast } from './state/toast';
import { Layout } from './components/Layout';
import { Button } from './components/Button';
import { LoadingBlock } from './components/Spinner';
import { IconAlert } from './components/Icons';
import { LoginPage } from './pages/LoginPage';
import { SubscriptionsPage } from './pages/SubscriptionsPage';
import { CatalogPage } from './pages/CatalogPage';
import { ProfilePage } from './pages/ProfilePage';
import { SettingsPage } from './pages/SettingsPage';

type AuthStatus = 'loading' | 'authenticated' | 'anonymous';

export default function App() {
  return (
    <ToastProvider>
      <AppShell />
    </ToastProvider>
  );
}

function AppShell() {
  const route = useHashRoute();
  const toast = useToast();
  const settingsTab = parseSettingsTab(route.params);
  const [status, setStatus] = useState<AuthStatus>('loading');
  const [bootError, setBootError] = useState<string>();
  const [bootAttempt, setBootAttempt] = useState(0);
  const [loggingOut, setLoggingOut] = useState(false);

  // Boot probe: is there a valid session cookie?
  useEffect(() => {
    let cancelled = false;
    setStatus('loading');
    setBootError(undefined);
    api.auth.me().then(
      (result) => {
        if (cancelled) return;
        setStatus(result.authenticated ? 'authenticated' : 'anonymous');
      },
      (cause: unknown) => {
        if (cancelled) return;
        setBootError(toErrorMessage(cause));
        setStatus('anonymous');
      },
    );
    return () => {
      cancelled = true;
    };
  }, [bootAttempt]);

  // Any 401 from a data endpoint drops us back to the login screen.
  useEffect(
    () =>
      onUnauthorized(() => {
        setStatus('anonymous');
        toast.error('登录已过期，请重新登录');
      }),
    [toast],
  );

  const handleLoggedIn = useCallback(() => {
    setStatus('authenticated');
    if (!window.location.hash) navigate('subscriptions');
  }, []);

  const handleNavigate = useCallback(
    (next: RouteName) => {
      // 设置页始终带上 `?tab=`：刷新后还停在原来那一屏。
      if (next === 'settings') navigate('settings', { tab: settingsTab });
      else navigate(next);
    },
    [settingsTab],
  );

  const handleNavigateSub = useCallback((tab: SettingsTab) => {
    navigate('settings', { tab });
  }, []);

  const handleLogout = useCallback(async () => {
    setLoggingOut(true);
    try {
      await api.auth.logout();
      setStatus('anonymous');
      toast.info('已退出登录');
    } catch (cause) {
      toast.error(toErrorMessage(cause));
    } finally {
      setLoggingOut(false);
    }
  }, [toast]);

  if (bootError) {
    return (
      <div className="boot">
        <div className="boot__card">
          <span className="boot__icon" aria-hidden="true">
            <IconAlert size={22} />
          </span>
          <h1 className="boot__title">无法连接后端服务</h1>
          <p className="boot__desc">{bootError}</p>
          <p className="boot__hint">请确认服务已启动（默认 http://127.0.0.1:8080），然后重试。</p>
          <Button variant="primary" onClick={() => setBootAttempt((value) => value + 1)}>
            重试
          </Button>
        </div>
      </div>
    );
  }

  if (status === 'loading') {
    return (
      <div className="boot">
        <LoadingBlock message="正在检查登录状态…" />
      </div>
    );
  }

  if (status === 'anonymous') {
    return <LoginPage onSuccess={handleLoggedIn} />;
  }

  return (
    <Layout
      active={route.name}
      onNavigate={handleNavigate}
      onNavigateSub={handleNavigateSub}
      onLogout={handleLogout}
      loggingOut={loggingOut}
      version={APP_VERSION}
      subTab={settingsTab}
    >
      {renderPage(route.name, settingsTab)}
    </Layout>
  );
}

function renderPage(name: RouteName, settingsTab: SettingsTab) {
  switch (name) {
    case 'subscriptions':
      return <SubscriptionsPage />;
    case 'catalog':
      return <CatalogPage />;
    case 'profiles':
      return <ProfilePage />;
    case 'settings':
      return <SettingsPage tab={settingsTab} />;
  }
}
