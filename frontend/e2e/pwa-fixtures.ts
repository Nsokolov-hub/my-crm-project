import { randomUUID } from 'node:crypto';
import { expect, type APIRequestContext } from '@playwright/test';

export async function fixtureSession(api: APIRequestContext, origin: string) {
  const response = await api.post('/api/v1/auth/login', {
    headers: { Origin: origin },
    data: { email: process.env.CRM_E2E_EMAIL, password: process.env.CRM_E2E_PASSWORD },
  });
  expect(response.ok()).toBeTruthy();
  const { csrf_token: csrf } = await response.json();

  return async function create<T>(
    path: string,
    data: Record<string, unknown>,
    bodyKey = false,
  ): Promise<T> {
    const key = randomUUID();
    const result = await api.post(`/api/v1${path}`, {
      headers: { Origin: origin, 'X-CSRF-Token': csrf, 'Idempotency-Key': key },
      data: bodyKey ? { ...data, idempotency_key: key } : data,
    });
    expect(result.ok(), `Fixture creation failed at ${path}`).toBeTruthy();
    return result.json();
  };
}

export async function seedRequest(api: APIRequestContext, origin: string) {
  const create = await fixtureSession(api, origin);
  const client = await create<{ id: string }>('/counterparties', {
    name: `Тест PWA ${randomUUID()}`,
  });
  const title = `Заявка для проверки PWA ${randomUUID()}`;
  const request = await create<{ id: string }>('/requests', {
    title,
    client_id: client.id,
    is_test: true,
  });
  return { ...request, title, clientId: client.id };
}
