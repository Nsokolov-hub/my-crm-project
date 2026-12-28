import type { Session } from './types';

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public field?: string,
    public requestId?: string,
    public fields?: { field: string; message: string }[],
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

let csrfToken = '';
let session = new AbortController();
let writeStatus: 'verifying' | 'offline' | 'error' | 'signed-out' | undefined;

export function setCsrf(token: string) {
  csrfToken = token;
}

export function clearSession() {
  session.abort();
  session = new AbortController();
  csrfToken = '';
}

export function setWriteStatus(value: typeof writeStatus) {
  writeStatus = value;
}

export type ApiOptions = Omit<RequestInit, 'body'> & { body?: unknown; key?: string };

const authRequests = new Set(['/auth/login', '/auth/me', '/auth/logout']);

function networkError(command: boolean) {
  return command
    ? new ApiError(
        0,
        'result_unknown',
        'Ответ сервера не получен. Результат операции не подтверждён.',
      )
    : new ApiError(0, 'NETWORK_ERROR', 'Нет связи с сервером. Проверьте подключение и повторите.');
}

function assertCurrent(signal: AbortSignal) {
  if (signal.aborted) throw new DOMException('Запрос отменён', 'AbortError');
}

async function request<T>(
  path: string,
  options: ApiOptions,
  read: (response: Response) => Promise<T>,
): Promise<T> {
  const { body, key, signal, ...rest } = options;
  const publicAuth = authRequests.has(path);
  const writes = !['GET', 'HEAD'].includes(options.method?.toUpperCase() || 'GET');
  const command = writes && !publicAuth;
  const headers = new Headers(options.headers);
  if (body !== undefined && !(body instanceof FormData))
    headers.set('Content-Type', 'application/json');
  if (writes) {
    if (csrfToken && !headers.has('X-CSRF-Token')) headers.set('X-CSRF-Token', csrfToken);
    if (key) headers.set('Idempotency-Key', key);
  }

  if (writes && navigator.onLine === false)
    throw new ApiError(0, 'offline', 'Нет связи. Запрос не отправлен.');
  if (command && writeStatus)
    throw new ApiError(
      0,
      'session_unverified',
      'Запрос не отправлен. Для изменения данных нужна подтверждённая сессия.',
    );

  const current = session.signal;
  const controller = new AbortController();
  const abort = () => controller.abort();
  const signals = publicAuth ? [signal] : [current, signal];
  for (const source of signals) {
    if (source?.aborted) abort();
    else source?.addEventListener('abort', abort, { once: true });
  }
  const requestSignal = controller.signal;
  try {
    assertCurrent(requestSignal);
    let response: Response;
    try {
      response = await fetch(`/api/v1${path}`, {
        ...rest,
        headers,
        credentials: 'same-origin',
        cache: 'no-store',
        signal: requestSignal,
        body:
          body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
      });
    } catch {
      assertCurrent(requestSignal);
      if (!publicAuth) window.dispatchEvent(new Event('crm:network-error'));
      throw networkError(command);
    }
    assertCurrent(requestSignal);
    if (!response.ok) {
      const data = (await response.json().catch(() => ({}))) as {
        code?: string;
        message?: string;
        field?: string;
        requestId?: string;
        fields?: { field: string; message: string }[];
      };
      assertCurrent(requestSignal);
      if (response.status === 401 && !publicAuth)
        window.dispatchEvent(new Event('session-expired'));
      if (response.status === 403 && !publicAuth)
        window.dispatchEvent(new Event('session-permissions-changed'));
      const requestId = data.requestId || response.headers.get('X-Request-ID') || undefined;
      if (command && [502, 503, 504].includes(response.status) && !data.code)
        throw new ApiError(0, 'result_unknown', networkError(true).message, undefined, requestId);
      throw new ApiError(
        response.status,
        data.code || 'HTTP_ERROR',
        data.message ||
          (response.status === 409
            ? 'Запись изменилась. Проверьте актуальные данные перед повторным сохранением.'
            : `Операция не выполнена (${response.status}). Повторите или обратитесь к администратору.`),
        data.field,
        requestId,
        Array.isArray(data.fields) ? data.fields : undefined,
      );
    }
    try {
      const result = await read(response);
      assertCurrent(requestSignal);
      return result;
    } catch {
      assertCurrent(requestSignal);
      if (command) throw networkError(true);
      throw new ApiError(
        0,
        'RESPONSE_ERROR',
        'Не удалось получить данные с сервера. Повторите попытку.',
      );
    }
  } finally {
    for (const source of signals) source?.removeEventListener('abort', abort);
  }
}

export function api<T = unknown>(path: string, options: ApiOptions = {}): Promise<T> {
  return request(path, options, (response) =>
    response.status === 204 ? Promise.resolve(undefined as T) : (response.json() as Promise<T>),
  );
}

export async function authenticate(email: string, password: string, otp?: string) {
  return api<Session>('/auth/login', {
    method: 'POST',
    body: { email, password, ...(otp ? { otp } : {}) },
  });
}

export async function download(path: string, filename: string, options: ApiOptions = {}) {
  const blob = await request(path, options, (response) => response.blob());
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function errorMessage(error: unknown) {
  if (error instanceof ApiError && error.requestId)
    return `${error.message} Код запроса: ${error.requestId}.`;
  return error instanceof Error
    ? error.message
    : 'Не удалось выполнить операцию. Повторите попытку.';
}

export async function quotePreview(fileId: string, page: number, signal: AbortSignal) {
  return request(
    '/ai/quotes/' + encodeURIComponent(fileId) + '/preview?page=' + page,
    { signal },
    async (response) => ({
      blob: await response.blob(),
      pages: Number(response.headers.get('X-Page-Count')) || 1,
    }),
  );
}
