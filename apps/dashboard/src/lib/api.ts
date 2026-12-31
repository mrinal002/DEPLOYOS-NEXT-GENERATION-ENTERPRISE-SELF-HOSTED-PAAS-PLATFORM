export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public requestId?: string,
  ) {
    super(message);
  }
}
/** Set once somebody is signed in. A session that ends later, for example by suspension, leads to the sign-in page. */
export const signedIn = { value: false };
let refreshing: Promise<boolean> | null = null;
/** Parallel requests that hit an expired session share one refresh. */
const refresh = () =>
  (refreshing ??= fetch('/api/v1/auth/refresh', { method: 'POST', headers: { 'x-deployos-client': '1' } })
    .then(
      (r) => r.ok,
      () => false,
    )
    .finally(() => {
      refreshing = null;
    }));
export async function api<T = any>(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
  retry = true,
): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api/v1${path}`, {
      method,
      headers: {
        'x-deployos-client': '1',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, 'OFFLINE', 'DeployOS could not be reached. Check your connection.');
  }
  if (res.status === 401 && retry && !/^\/auth\/(login|refresh|setup|register)/.test(path) && (await refresh()))
    return api(method, path, body, headers, false);
  const text = await res.text();
  let data: any;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    data = undefined;
  }
  if (signedIn.value && (res.status === 401 || data?.error?.code === 'ACCOUNT_SUSPENDED')) {
    signedIn.value = false;
    location.href = `/login?${new URLSearchParams({ next: location.pathname, ...(data?.error?.code === 'ACCOUNT_SUSPENDED' ? { error: data.error.message } : {}) })}`;
  }
  if (!res.ok)
    throw new ApiError(
      res.status,
      data?.error?.code ?? 'ERROR',
      data?.error?.message ?? `The server returned an error (${res.status})`,
      data?.error?.requestId,
    );
  return data as T;
}
export const get = <T = any>(p: string) => api<T>('GET', p);
export const post = <T = any>(p: string, b: unknown = {}, h?: Record<string, string>) => api<T>('POST', p, b, h);
export const patch = <T = any>(p: string, b: unknown) => api<T>('PATCH', p, b);
export const put = <T = any>(p: string, b: unknown) => api<T>('PUT', p, b);
export const del = (p: string) => api('DELETE', p);
export const query = (o: Record<string, unknown>) => {
  const q = new URLSearchParams(
    Object.entries(o)
      .filter(([, v]) => v !== undefined && v !== null && v !== '')
      .map(([k, v]) => [k, String(v)]),
  ).toString();
  return q ? `?${q}` : '';
};
