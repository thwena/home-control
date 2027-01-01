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
        signal: AbortSignal.timeout(options.timeoutMs?.(path, method) ?? 4000),
        redirect: 'error',
      });
      if (!response.ok) {
        // Never surface arbitrary upstream response text or credentials.
        let code;
        if (options.readErrorCode && response.headers.get('content-type')?.includes('application/json')) {
          try { code = (await response.json())?.error; } catch { /* unreadable error response */ }
        } else {
          await response.body?.cancel();
        }
        const message = options.errors?.[response.status];
        if (options.logPath) console.warn(label + ' request failed:', method, path, 'HTTP', response.status);
        if (message) throw new HttpError(response.status,
          typeof message === 'function' ? message(path, method, code) : message);
        if (options.logPath) throw new HttpError(502, label + ' returned HTTP ' + response.status + '.');
        throw Error(String(response.status));
      }
      return await response.json();
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (options.logPath) {
        console.warn(label + ' request failed:', method, path, error.name);
        if (error.name === 'TimeoutError' || error.name === 'AbortError') {
          throw new HttpError(504, method === 'GET'
            ? 'Home Assistant did not respond in time.'
            : 'Home Assistant did not confirm the command in time. Check the device state before retrying.');
        }
        throw new HttpError(502, method === 'GET'
          ? 'Could not read Home Assistant. Check the connection.'
          : 'Could not confirm the Home Assistant command. Check the connection and device state before retrying.');
      }
      console.warn(label + ' request failed:', error.message);
      throw new HttpError(502, label + ' is unavailable.');
    }
  };
}
