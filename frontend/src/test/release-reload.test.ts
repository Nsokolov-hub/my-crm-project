import { afterEach, expect, it, vi } from 'vitest';
import { applyRelease, getReleaseState, reloadOnMissingBuild } from '../lib/releaseReload';
import { clearWork, setWork } from '../pwa/work';

afterEach(() => {
  clearWork();
  vi.unstubAllGlobals();
});

it('reports a failed chunk and checks release metadata without reloading', async () => {
  const reload = vi.fn();
  vi.spyOn(window, 'location', 'get').mockReturnValue({ ...window.location, reload });
  const request = vi.fn().mockRejectedValue(new TypeError('Offline'));
  vi.stubGlobal('fetch', request);
  const event = new Event('vite:preloadError', { cancelable: true });

  reloadOnMissingBuild(event);

  expect(event.defaultPrevented).toBe(true);
  expect(getReleaseState().preloadFailed).toBe(true);
  expect(request).toHaveBeenCalledWith(
    '/release.json',
    expect.objectContaining({ cache: 'no-store' }),
  );
  expect(reload).not.toHaveBeenCalled();
});

it('does not apply a release while an operation or form needs attention', async () => {
  const reload = vi.fn();
  vi.spyOn(window, 'location', 'get').mockReturnValue({ ...window.location, reload });
  const id = Symbol();
  setWork(id, 'dirty');
  await applyRelease();
  expect(getReleaseState().message).toContain('форму');

  setWork(id, 'pending');
  await applyRelease();
  expect(getReleaseState().message).toContain('ответа сервера');

  setWork(id, 'unknown');
  await applyRelease();
  expect(getReleaseState().message).toContain('результат');
  expect(reload).not.toHaveBeenCalled();
});
