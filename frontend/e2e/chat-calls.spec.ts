import { randomUUID } from 'node:crypto';
import {
  expect,
  test,
  type APIRequestContext,
  type BrowserContext,
  type Page,
} from '@playwright/test';

const callerEmail = process.env.CRM_E2E_EMAIL;
const calleeEmail = process.env.CRM_E2E_LIMITED_EMAIL;
const password = process.env.CRM_E2E_PASSWORD;

test.use({
  serviceWorkers: 'block',
  launchOptions: {
    executablePath: process.env.CRM_E2E_CHROMIUM,
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  },
});

test.skip(
  ({ browserName }) => browserName !== 'chromium',
  'Requires Chromium synthetic microphone',
);
test.skip(!callerEmail || !calleeEmail || !password, 'Requires two synthetic staff accounts');

async function signIn(api: APIRequestContext, origin: string, email: string) {
  const response = await api.post('/api/v1/auth/login', {
    headers: { Origin: origin },
    data: { email, password },
  });
  expect(response.ok()).toBeTruthy();
  return (await response.json()) as { csrf_token: string; user: { id: string; name: string } };
}

async function watchPeerConnections(context: BrowserContext) {
  await context.addInitScript(() => {
    const Base = window.RTCPeerConnection;
    const peers: RTCPeerConnection[] = [];
    class TestPeerConnection extends Base {
      constructor(config?: RTCConfiguration) {
        super(config);
        peers.push(this);
      }
    }
    Object.defineProperty(window, 'RTCPeerConnection', { value: TestPeerConnection });
    Object.defineProperty(window, 'crmTestPeers', { value: peers });
  });
}

function audioBytes(page: Page) {
  return page.evaluate(async () => {
    const { crmTestPeers } = window as Window & { crmTestPeers: RTCPeerConnection[] };
    let received = 0;
    for (const peer of crmTestPeers) {
      (await peer.getStats()).forEach((row) => {
        if (row.type === 'inbound-rtp' && row.kind === 'audio')
          received += Number(row.bytesReceived);
      });
    }
    return received;
  });
}

test('staff connect from a direct chat, exchange audio, mute and hang up', async ({
  browser,
  baseURL,
  isMobile,
  viewport,
  userAgent,
  hasTouch,
  deviceScaleFactor,
}) => {
  const origin = baseURL!;
  const options = {
    baseURL: origin,
    permissions: ['microphone'],
    isMobile,
    viewport,
    userAgent,
    hasTouch,
    deviceScaleFactor,
  };
  const caller = await browser.newContext(options);
  const callee = await browser.newContext(options);
  try {
    await Promise.all([watchPeerConnections(caller), watchPeerConnections(callee)]);
    const [first, second] = await Promise.all([
      signIn(caller.request, origin, callerEmail!),
      signIn(callee.request, origin, calleeEmail!),
    ]);
    const direct = await caller.request.post('/api/v1/chats', {
      headers: {
        Origin: origin,
        'X-CSRF-Token': first.csrf_token,
        'Idempotency-Key': randomUUID(),
      },
      data: { kind: 'direct', title: 'Синтетический звонок CRM', member_ids: [second.user.id] },
    });
    expect(direct.ok()).toBeTruthy();
    const { id } = (await direct.json()) as { id: string };

    const [callingPage, receivingPage] = await Promise.all([caller.newPage(), callee.newPage()]);
    await Promise.all([callingPage.goto(`/chats?chat=${id}`), receivingPage.goto('/')]);
    await callingPage.getByRole('button', { name: 'Позвонить', exact: true }).click();
    const accept = receivingPage.getByRole('button', { name: 'Принять вызов' });
    await expect(accept).toBeVisible();
    await expect
      .poll(() =>
        receivingPage.evaluate(() => {
          const { crmTestPeers } = window as Window & { crmTestPeers: RTCPeerConnection[] };
          return crmTestPeers.length;
        }),
      )
      .toBe(0);
    await accept.click();

    await expect.poll(() => audioBytes(callingPage), { timeout: 15_000 }).toBeGreaterThan(0);
    await expect.poll(() => audioBytes(receivingPage), { timeout: 15_000 }).toBeGreaterThan(0);
    const mute = callingPage.getByRole('button', { name: 'Выключить микрофон' });
    await mute.click();
    await expect(callingPage.getByRole('button', { name: 'Включить микрофон' })).toBeVisible();
    expect(
      await callingPage.evaluate(() => {
        const { crmTestPeers } = window as Window & { crmTestPeers: RTCPeerConnection[] };
        return crmTestPeers.some((peer) =>
          peer.getSenders().some((sender) => sender.track?.enabled),
        );
      }),
    ).toBe(false);

    await receivingPage.getByRole('button', { name: 'Завершить звонок' }).click();
    await expect(callingPage.getByRole('button', { name: 'Завершить звонок' })).toHaveCount(0);
    await expect
      .poll(() =>
        callingPage.evaluate(() => {
          const { crmTestPeers } = window as Window & { crmTestPeers: RTCPeerConnection[] };
          return crmTestPeers.every((peer) => peer.connectionState === 'closed');
        }),
      )
      .toBe(true);
  } finally {
    await Promise.all([caller.close(), callee.close()]);
  }
});
