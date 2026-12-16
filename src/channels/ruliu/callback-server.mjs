import { createServer } from 'node:http';

const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;

function writeBody(response, status, body, headers = {}) {
  if (response.writableEnded || response.destroyed) return;
  response.writeHead(status, {
    'content-length': String(Buffer.byteLength(body)),
    'cache-control': 'no-store',
    ...headers,
  });
  response.end(body);
}

function writeText(response, status, text, headers = {}) {
  writeBody(response, status, text, { 'content-type': 'text/plain; charset=utf-8', ...headers });
}

function readBody(request, response, maxBodyBytes) {
  return new Promise((resolve) => {
    const chunks = [];
    let length = 0;
    let done = false;
    request.on('data', (chunk) => {
      if (done) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      length += buffer.length;
      if (length > maxBodyBytes) {
        done = true;
        writeText(response, 413, 'payload too large');
        request.destroy();
        resolve(null);
        return;
      }
      chunks.push(buffer);
    });
    request.on('end', () => {
      if (done) return;
      done = true;
      resolve({ raw: Buffer.concat(chunks, length).toString('utf8') });
    });
    request.on('error', () => {
      if (done) return;
      done = true;
      resolve(null);
    });
  });
}

/**
 * One HTTP listener shared by every bot of this channel. Each bot registers a
 * path-specific route; the callback URL path itself routes the request.
 */
export class RuliuCallbackServer {
  #host;
  #port;
  #logger;
  #maxBodyBytes;
  #server = null;
  #routes = new Map();

  constructor({
    host = '0.0.0.0',
    port = 30988,
    logger = console,
    maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
  } = {}) {
    this.#host = String(host ?? '0.0.0.0');
    this.#port = Number(port);
    if (!Number.isInteger(this.#port) || this.#port < 0 || this.#port > 65_535) {
      throw new TypeError('RuliuCallbackServer requires an integer port between 0 and 65535');
    }
    this.#logger = logger;
    this.#maxBodyBytes = maxBodyBytes;
  }

  get listening() {
    return this.#server !== null && this.#server.listening === true;
  }

  get address() {
    return { host: this.#host, port: this.#port };
  }

  get actualPort() {
    const bound = this.#server?.address?.();
    return typeof bound?.port === 'number' ? bound.port : this.#port;
  }

  registerRoute(route) {
    if (!route?.botId || typeof route.path !== 'string' || typeof route.onRequest !== 'function') {
      throw new TypeError('A ruliu route requires botId, path, and onRequest');
    }
    this.#routes.set(route.path, Object.freeze({ ...route }));
    return this;
  }

  unregisterRoute(botId) {
    for (const [path, route] of this.#routes.entries()) {
      if (route.botId === botId) this.#routes.delete(path);
    }
    return this;
  }

  routeCount() {
    return this.#routes.size;
  }

  async start() {
    if (this.#server) return this.address;
    const server = createServer((request, response) => {
      this.#handleRequest(request, response).catch((error) => {
        this.#logger.warn?.('[dsh-im:ruliu] callback request failed:', error);
        writeText(response, 500, 'internal error');
      });
    });
    server.on('clientError', (_error, socket) => {
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    });
    await new Promise((resolve, reject) => {
      const onceError = (error) => {
        server.removeListener('listening', onceListening);
        reject(error);
      };
      const onceListening = () => {
        server.removeListener('error', onceError);
        resolve();
      };
      server.once('error', onceError);
      server.once('listening', onceListening);
      server.listen(this.#port, this.#host);
    });
    this.#server = server;
    return this.address;
  }

  async stop() {
    const server = this.#server;
    this.#server = null;
    this.#routes.clear();
    if (!server) return;
    await new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }

  async #handleRequest(request, response) {
    if (request.method !== 'GET' && request.method !== 'POST') {
      writeText(response, 405, 'method not allowed', { allow: 'GET, POST' });
      return;
    }
    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
    const route = this.#routes.get(url.pathname) ?? null;
    if (!route) {
      writeText(response, 404, 'not found');
      return;
    }
    const body = await readBody(request, response, this.#maxBodyBytes);
    if (body === null) return;
    let result;
    try {
      result = await route.onRequest(request, body.raw);
    } catch (error) {
      this.#logger.warn?.('[dsh-im:ruliu] route handler failed:', error);
      writeText(response, 500, 'internal error');
      return;
    }
    if (result?.kind === 'reply') {
      writeBody(response, result.status ?? 200, String(result.body ?? ''), {
        'content-type': result.contentType ?? 'text/plain; charset=utf-8',
      });
      return;
    }
    writeText(response, 200, 'success');
  }
}
