import { chromium, devices } from '@playwright/test';

const baseURL = process.env.CRM_E2E_ORIGIN || 'http://127.0.0.1:4173';
const email = process.env.CRM_E2E_EMAIL;
const password = process.env.CRM_E2E_PASSWORD;
const workingApi = process.env.CRM_E2E_WORKING_API || '/api/v1/analytics/dashboard';
const readiness = new URL(workingApi, baseURL);
if (!email || !password) throw new Error('A synthetic account is required');

const browser = await chromium.launch({ executablePath: process.env.CRM_E2E_CHROMIUM });
const results = { cold: [], warm: [] };
try {
  const auth = await browser.newContext({ baseURL });
  const login = await auth.request.post('/api/v1/auth/login', {
    data: { email, password },
    headers: { Origin: baseURL },
  });
  if (!login.ok()) throw new Error(`Synthetic sign-in failed (${login.status()})`);
  const storageState = await auth.storageState();
  await auth.close();
  for (let iteration = 0; iteration < 10; iteration++) {
    const context = await browser.newContext({ ...devices['Pixel 7'], baseURL, storageState });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 40,
      downloadThroughput: 2_000_000,
      uploadThroughput: 750_000,
    });
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    for (const visit of ['cold', 'warm']) {
      let count = 0;
      const collect = (request) => {
        if (new URL(request.url()).pathname.startsWith('/api/')) count++;
      };
      page.on('request', collect);
      const ready = page.waitForResponse((response) => {
        const endpoint = new URL(response.url());
        return (
          response.ok() &&
          endpoint.pathname === readiness.pathname &&
          [...readiness.searchParams].every(
            ([key, value]) => endpoint.searchParams.get(key) === value,
          )
        );
      });
      const begin = performance.now();
      await page.goto('/', { waitUntil: 'domcontentloaded' });
      await ready;
      await page.locator('main h1').first().waitFor();
      const milliseconds = Math.round(performance.now() - begin);
      const initialBytes = await page.evaluate(() =>
        performance
          .getEntriesByType('resource')
          .filter(({ name }) => /\/assets\/index-[\w-]+\.(js|css)$/.test(new URL(name).pathname))
          .reduce((sum, entry) => sum + entry.transferSize, 0),
      );
      results[visit].push({ milliseconds, initialBytes, apiRequests: count });
      page.off('request', collect);
      if (visit === 'cold') {
        const manifest = await page.locator('link[rel=manifest]').count();
        if (manifest) {
          await page.waitForFunction(
            () => Boolean(navigator.serviceWorker?.controller),
            undefined,
            { timeout: 10000 },
          );
          results.cold.at(-1).offlineReadyMilliseconds = Math.round(performance.now() - begin);
        }
      }
    }
    await context.close();
  }
  console.log(JSON.stringify({ browser: browser.version(), workingApi, ...results }, null, 2));
} finally {
  await browser.close();
}
