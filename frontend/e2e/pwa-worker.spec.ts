import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { createServer, request as proxyRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { expect, test, type Page } from '@playwright/test';
import { VERSION_CACHE_PREFIX } from '../src/pwa/workerPolicy';

const run = promisify(execFile);

async function startDisconnectableOrigin(baseURL: string) {
  const upstream = new URL(baseURL);
  const server = createServer((incoming, outgoing) => {
    const request = proxyRequest(
      upstream,
      {
        path: incoming.url,
        method: incoming.method,
        headers: { ...incoming.headers, host: upstream.host },
      },
      (response) => {
        outgoing.writeHead(response.statusCode ?? 502, response.headers);
        response.pipe(outgoing);
      },
    );
    request.on('error', () => {
      if (!outgoing.headersSent) outgoing.writeHead(502);
      outgoing.end();
    });
    incoming.pipe(request);
  });
  await new Promise<void>((done, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', done);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Could not resolve test origin');
  return {
    url: `http://127.0.0.1:${address.port}`,
    async disconnect() {
      if (!server.listening) return;
      await new Promise<void>((done, fail) => {
        server.close((error) => (error ? fail(error) : done()));
        server.closeAllConnections();
      });
    },
  };
}

function currentWorker(page: Page) {
  return page.evaluate(() => {
    const worker = navigator.serviceWorker.controller;
    if (!worker) return null;
    return new Promise<string | null>((done) => {
      const channel = new MessageChannel();
      const timeout = window.setTimeout(() => {
        channel.port1.close();
        done(null);
      }, 1000);
      channel.port1.onmessage = ({ data }) => {
        clearTimeout(timeout);
        channel.port1.close();
        done(data.buildId ?? null);
      };
      worker.postMessage({ type: 'CRM_BUILD_ID' }, [channel.port2]);
    });
  });
}

function installNextWorker(page: Page) {
  return page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready;
    if (registration.waiting) return registration.waiting.state;
    return new Promise<ServiceWorkerState>((done, reject) => {
      const timeout = window.setTimeout(() => reject(new Error('No new worker installed')), 10000);

      function watchInstalling() {
        const worker = registration.installing;
        if (!worker) return;
        function onState() {
          if (worker?.state === 'installed' || worker?.state === 'redundant') {
            clearTimeout(timeout);
            worker.removeEventListener('statechange', onState);
            done(worker.state);
          }
        }
        worker.addEventListener('statechange', onState);
        onState();
      }

      registration.addEventListener('updatefound', watchInstalling, { once: true });
      if (registration.installing) watchInstalling();
      else void registration.update().catch(reject);
    });
  });
}

test('caches only public files and launches the shell without private data offline', async ({
  baseURL,
  context,
  page,
  request,
}) => {
  const release = await request.get('/release.json');
  const { build_id: buildId } = await release.json();
  expect(release.headers()['cache-control']).toBe('no-store');
  const manifest = await request.get('/manifest.webmanifest');
  expect(manifest.headers()['content-type']).toContain('application/manifest+json');
  expect(await manifest.json()).toMatchObject({
    id: '/',
    name: 'Реактив CRM',
    scope: '/',
    start_url: '/',
    display: 'standalone',
  });
  expect((await request.get('/sw.js')).headers()['content-type']).toContain('javascript');
  expect((await request.get('/assets/missing-chunk-12345678.js')).status()).toBe(404);
  expect((await request.get('/unknown-pwa-resource')).status()).toBe(404);

  const origin = await startDisconnectableOrigin(baseURL!);
  try {
    await page.route('**/api/v1/auth/me', (route) => route.fulfill({ status: 401, json: {} }));
    await page.goto(`${origin.url}/requests/synthetic-details?tab=documents`);
    await expect(page.getByLabel('Рабочая почта')).toBeVisible();
    await expect.poll(() => currentWorker(page)).toBe(buildId);

    const filePath = '/api/v1/files/synthetic-public-cache-test';
    const networkResponse = await request.get(`${origin.url}${filePath}`);
    expect(
      await page.evaluate(async (path) => {
        const response = await fetch(path, { cache: 'no-store' });
        return { status: response.status, cacheControl: response.headers.get('cache-control') };
      }, filePath),
    ).toEqual({
      status: networkResponse.status(),
      cacheControl: networkResponse.headers()['cache-control'] ?? null,
    });

    const cached = await page.evaluate(async (prefix) => {
      const names = (await caches.keys()).filter((name) => name.startsWith(prefix));
      const resources = await Promise.all(
        names.map(async (name) =>
          (await (await caches.open(name)).keys()).map(({ url }) => new URL(url).pathname),
        ),
      );
      return { names, paths: resources.flat() };
    }, VERSION_CACHE_PREFIX);
    expect(cached.names).toEqual([`${VERSION_CACHE_PREFIX}${buildId}`]);
    expect(cached.paths).toContain('/index.html');
    expect(cached.paths).toContain('/icons/apple-touch-icon.png');
    expect(cached.paths.some((path) => /\/assets\/RequestDetail-.*\.js$/.test(path))).toBe(true);
    expect(cached.paths.every((path) => /^(\/index\.html|\/assets\/|\/icons\/)/.test(path))).toBe(
      true,
    );

    // The origin must actually disappear. WebKit's offline emulation aborts the navigation
    // internally before the installed worker can answer.
    await origin.disconnect();
    const offlinePage = await context.newPage();
    const response = await offlinePage.goto(
      `${origin.url}/requests/synthetic-cold-open?tab=documents`,
    );
    expect(response?.fromServiceWorker()).toBe(true);
    await expect(offlinePage.getByText('Нет связи', { exact: true })).toBeVisible();
    await expect(offlinePage.getByLabel('Рабочая почта')).toHaveCount(0);
    expect(
      await offlinePage.evaluate(async () => {
        const paths = [
          '/api/v1/auth/me',
          '/api/v1/events',
          '/api/v1/files/synthetic-doc',
          '/release.json',
        ];
        return Promise.all(
          paths.map((path) =>
            fetch(path, { cache: 'no-store' }).then(
              () => true,
              () => false,
            ),
          ),
        );
      }),
    ).toEqual([false, false, false, false]);
  } finally {
    await origin.disconnect();
  }
});

test.describe('without a usable worker API', () => {
  test.use({ serviceWorkers: 'block' });

  test('opens a deep link and displays sign-in', async ({ page }) => {
    await page.route('**/api/v1/auth/me', (route) => route.fulfill({ status: 401, json: {} }));
    await page.goto('/requests/synthetic?tab=documents');
    await expect(page.getByLabel('Рабочая почта')).toBeVisible();
    await expect(page).toHaveURL(/\/requests\/synthetic\?tab=documents$/);
  });
});

test.describe('same-origin production release switch', () => {
  test.describe.configure({ mode: 'serial' });
  const pointer = process.env.CRM_E2E_DIST_FILE;
  const suffix = randomUUID();
  const nextId = `pwa-e2e-${suffix}`;
  let initialPointer: string;
  let initialDirectory: string;
  let directory: string;
  let complete: string;
  let partial: string;
  let disabled: string;
  let initialId: string;
  let previousLazyChunk: string;

  async function pointTo(value: string) {
    const replacement = `${pointer}.${suffix}`;
    await writeFile(replacement, value);
    await rename(replacement, pointer!);
  }

  async function build(outDir: string, id: string, disableWorker: boolean) {
    await run(process.execPath, ['node_modules/vite/bin/vite.js', 'build', '--outDir', outDir], {
      env: {
        ...process.env,
        CRM_BUILD_ID: id,
        CRM_DISABLE_SERVICE_WORKER: disableWorker ? '1' : '0',
      },
    });
  }

  test.beforeAll(async ({ baseURL }, info) => {
    test.skip(
      info.project.name !== 'desktop-chromium' || !pointer || !baseURL,
      'Requires a mutable production origin',
    );
    info.setTimeout(60000);
    initialPointer = await readFile(pointer!, 'utf8');
    initialDirectory = resolve(initialPointer.trim());
    initialId = JSON.parse(await readFile(join(initialDirectory, 'release.json'), 'utf8')).build_id;
    const aAssets = await readdir(join(initialDirectory, 'assets'));
    previousLazyChunk = aAssets.find((file) => /^Settings-.*\.js$/.test(file))!;
    expect(previousLazyChunk).toBeTruthy();

    directory = await mkdtemp(join(tmpdir(), 'reaktiv-e2e-releases-'));
    complete = join(directory, 'B');
    partial = join(directory, 'partial-B');
    disabled = join(directory, 'disabled');
    await build(complete, nextId, false);
    await build(disabled, `disabled-${suffix}`, true);
    await cp(complete, partial, { recursive: true });
    const bAssets = await readdir(join(partial, 'assets'));
    const missing = bAssets.find((file) => /^Settings-.*\.js$/.test(file))!;
    expect(missing).toBeTruthy();
    expect(missing).not.toBe(previousLazyChunk);
    await rm(join(partial, 'assets', missing));
  });

  test.afterEach(async () => {
    if (initialPointer) await pointTo(initialPointer);
  });

  test.afterAll(async () => {
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  test('keeps the previous release active after an incomplete install and rollback', async ({
    page,
    request,
  }) => {
    await page.route('**/api/v1/auth/me', (route) => route.fulfill({ status: 401, json: {} }));
    await page.goto('/');
    await expect.poll(() => currentWorker(page)).toBe(initialId);
    await pointTo(partial);
    expect(await installNextWorker(page)).toBe('redundant');
    await expect.poll(() => currentWorker(page)).toBe(initialId);
    await expect
      .poll(() => page.evaluate(() => caches.keys()))
      .not.toContain(`${VERSION_CACHE_PREFIX}${nextId}`);
    await pointTo(initialDirectory);
    expect(await (await request.get('/release.json')).json()).toEqual({ build_id: initialId });
    await page.reload();
    await expect(page.getByLabel('Рабочая почта')).toBeVisible();
  });

  test('serves a previous lazy section and keeps the other window’s unsaved input', async ({
    context,
    page,
    request,
  }) => {
    await context.route('**/api/v1/**', (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/auth/me')) {
        return route.fulfill({
          json: {
            user: { id: 'pwa-e2e-user', name: 'Тест PWA', email: 'pwa@example.test' },
            csrf_token: 'synthetic-csrf',
            permissions: { 'requests.read': true, 'requests.write': true },
          },
        });
      }
      if (path.endsWith('/events'))
        return route.fulfill({ contentType: 'text/event-stream', body: ': pong\n\n' });
      return route.fulfill({ json: { items: [], total: 0, page: 1, page_size: 1 } });
    });
    const lazyPath = `/assets/${previousLazyChunk}`;
    const previousRequests: string[] = [];
    page.on('request', (event) => previousRequests.push(new URL(event.url()).pathname));
    await page.goto('/');
    await expect.poll(() => currentWorker(page)).toBe(initialId);
    expect(previousRequests).not.toContain(lazyPath);
    const other = await context.newPage();
    await other.goto('/requests?new=1');
    await expect.poll(() => currentWorker(other)).toBe(initialId);
    const title = other.getByLabel(/^Тема заявки/);
    const draft = 'Черновик заявки на проверку обновления';
    await expect(title).toBeVisible();
    await title.fill(draft);
    const draftNavigations: string[] = [];
    other.on('framenavigated', (frame) => {
      if (frame === other.mainFrame()) draftNavigations.push(frame.url());
    });

    await pointTo(complete);
    expect(await (await request.get('/release.json')).json()).toEqual({ build_id: nextId });
    expect((await request.get(lazyPath)).status()).toBe(404);
    expect(await installNextWorker(page)).toBe('installed');
    await expect(
      other
        .getByRole('dialog', { name: 'Новая заявка' })
        .getByText('Доступна новая версия. Сохраните или закройте форму, чтобы обновить CRM.'),
    ).toBeVisible();
    const lazyResponse = page.waitForResponse(
      (response) => new URL(response.url()).pathname === lazyPath,
    );
    await page.getByRole('link', { name: 'Помощь и процессы' }).click();
    await expect(page.getByRole('heading', { name: 'Начало работы' })).toBeVisible();
    expect((await lazyResponse).fromServiceWorker()).toBe(true);

    const update = page.getByRole('button', { name: 'Обновить', exact: true });
    await update.click();
    await expect(
      page.getByText('Закройте другие окна CRM и попробуйте обновить ещё раз.'),
    ).toBeVisible();
    await expect.poll(() => currentWorker(page)).toBe(initialId);
    await expect(title).toHaveValue(draft);
    await expect.poll(() => currentWorker(other)).toBe(initialId);
    expect(draftNavigations).toHaveLength(0);
    other.once('dialog', (dialog) => void dialog.accept());
    await other.getByRole('button', { name: 'Отмена', exact: true }).click();
    await expect(title).toHaveCount(0);
    await other.close();

    const navigations: string[] = [];
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) navigations.push(frame.url());
    });
    const reloaded = page.waitForEvent('framenavigated', (frame) => frame === page.mainFrame());
    await update.click();
    await reloaded;
    await page.waitForLoadState('domcontentloaded');
    await expect.poll(() => currentWorker(page)).toBe(nextId);
    await expect(page.getByRole('heading', { name: 'Начало работы' })).toBeVisible();
    await expect(update).toHaveCount(0);
    expect(navigations).toHaveLength(1);
    await expect(page).toHaveURL(/\/guide$/);
  });

  test('unregisters the worker without reloading or touching another app cache', async ({
    page,
  }) => {
    await page.route('**/api/v1/auth/me', (route) => route.fulfill({ status: 401, json: {} }));
    await page.goto('/');
    await expect.poll(() => currentWorker(page)).toBe(initialId);
    await page.evaluate(async () => {
      await caches.open('another-application');
    });
    await pointTo(disabled);
    expect(await installNextWorker(page)).toBe('installed');
    const navigations: string[] = [];
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame()) navigations.push(frame.url());
    });
    const accepted = await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.ready;
      const channel = new MessageChannel();
      return new Promise<boolean>((done) => {
        channel.port1.onmessage = ({ data }) => {
          channel.port1.close();
          done(data.accepted);
        };
        registration.waiting!.postMessage({ type: 'CRM_ACTIVATE_UPDATE' }, [channel.port2]);
      });
    });
    expect(accepted).toBe(true);
    await expect
      .poll(() =>
        page.evaluate(async () => Boolean(await navigator.serviceWorker.getRegistration())),
      )
      .toBe(false);
    expect(await page.evaluate(() => caches.keys())).toEqual(['another-application']);
    await expect(page.getByLabel('Рабочая почта')).toBeVisible();
    expect(navigations).toHaveLength(0);
  });
});
