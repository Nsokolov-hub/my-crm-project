import { useState, useSyncExternalStore } from 'react';
import { Link } from 'react-router-dom';
import { Button, ErrorBox, Loading } from '../components/ui';
import { applyRelease, getReleaseState, refreshRelease, watchRelease } from '../lib/releaseReload';
import { BUILD_ID } from '../pwa/buildInfo';
import { reconcileWork, useWork } from '../pwa/work';
import { useAuth } from './Auth';
import './pwa-status.scss';

export function SessionStatus() {
  const auth = useAuth();
  if (auth.phase === 'ready' || auth.phase === 'signed-out') return null;
  if (auth.loading) return <Loading />;
  const title =
    auth.phase === 'offline'
      ? 'Нет связи'
      : auth.phase === 'logout'
        ? 'Выход не завершён'
        : auth.phase === 'checking'
          ? 'Проверяем сессию'
          : 'Не удалось проверить сессию';
  const message =
    auth.phase === 'logout'
      ? 'Рабочие данные скрыты. Сессия на сервере ещё может быть активна.'
      : auth.session && auth.phase !== 'checking'
        ? 'Данные могут быть неактуальны. Изменения станут доступны после проверки сессии.'
        : undefined;
  return (
    <section className={auth.session ? 'pwa-status' : 'pwa-session-screen'} aria-label={title}>
      <div role="status">
        <strong>{title}</strong>
        {message && <p>{message}</p>}
      </div>
      {auth.error != null && auth.phase !== 'offline' && <ErrorBox error={auth.error} />}
      {auth.phase === 'logout' && auth.retryLogout ? (
        <Button onClick={() => void auth.logout()}>Повторить выход</Button>
      ) : auth.phase !== 'checking' ? (
        <Button variant="secondary" onClick={auth.recheck}>
          Повторить проверку
        </Button>
      ) : null}
    </section>
  );
}

export function ReleaseStatus() {
  const release = useSyncExternalStore(watchRelease, getReleaseState, getReleaseState);
  const auth = useAuth();
  const work = useWork();
  const [later, setLater] = useState(false);
  const [recovering, setRecovering] = useState(false);
  const [error, setError] = useState<unknown>();
  const proposal = release.preloadFailed || release.available;
  if ((!proposal || later) && !work.unknown) return null;

  async function recover() {
    setRecovering(true);
    setError(undefined);
    try {
      await reconcileWork();
    } catch (error) {
      setError(error);
    } finally {
      setRecovering(false);
    }
  }

  return (
    <>
      {proposal && !later && (
        <aside className="pwa-status" aria-label="Обновление CRM">
          <div role="status">
            <strong>{release.available ? 'Доступна новая версия' : 'Раздел не загрузился'}</strong>
            {release.message && <p>{release.message}</p>}
            {release.preloadFailed && <small>Версия {BUILD_ID}</small>}
          </div>
          {release.available ? (
            <Button busy={release.updating} onClick={() => void applyRelease()}>
              Обновить
            </Button>
          ) : (
            <Button variant="secondary" onClick={() => void refreshRelease()}>
              Проверить версию
            </Button>
          )}
          <Button variant="secondary" onClick={() => setLater(true)}>
            Позже
          </Button>
        </aside>
      )}
      {work.unknown > 0 && (
        <aside className="pwa-status" aria-label="Неподтверждённая операция">
          <div role="status">
            <strong>Результат операции не подтверждён</strong>
            <p>
              Повторите исходную команду без изменений или перечитайте запись, чтобы проверить
              результат.
            </p>
          </div>
          <Button
            variant="secondary"
            disabled={auth.phase !== 'ready'}
            busy={recovering}
            onClick={() => void recover()}
          >
            Перечитать данные
          </Button>
          <ErrorBox error={error} />
        </aside>
      )}
    </>
  );
}

export function RouteUnavailable() {
  return (
    <main className="pwa-session-screen">
      <h1>Раздел недоступен</h1>
      <p>
        Проверьте подключение. Если доступна новая версия CRM, её можно применить после сохранения
        работы.
      </p>
      <p>Версия {BUILD_ID}</p>
      <Link className="text-link" to="/">
        Перейти на главную
      </Link>
    </main>
  );
}
