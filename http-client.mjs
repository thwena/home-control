export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function serviceUrl(base, label, secure = false) {
  const url = new URL(base);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash
      || (secure && url.protocol !== 'https:' && !loopback)) {
    throw Error('Invalid ' + label + ' URL.');
  }
  return url.href.replace(/\/$/, '');
}

export function upstream(base, token, label, options = {}) {
  if (!base || !token) return null;
  const url = serviceUrl(base, label, options.secure);
  return async (path, body, method = body === undefined ? 'GET' : 'POST') => {
    try {
      const response = await fetch(url + path, {
        method,
        headers: {
          [options.header ?? 'Authorization']: token,
          'Content-Type': 'application/json',
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(4000),
        redirect: 'error',
      });
      if (!response.ok) {
        await response.body?.cancel();
        const message = options.errors?.[response.status];
        if (message) throw new HttpError(response.status, message);
        throw Error(String(response.status));
      }
      return await response.json();
    } catch (error) {
      if (error instanceof HttpError) throw error;
      console.warn(label + ' request failed:', error.message);
      throw new HttpError(502, label + ' is unavailable.');
    }
  };
}
