import { createServer, type Server } from 'node:http';

export type HealthCheck = () => boolean | Promise<boolean>;

export interface HealthServer {
  readonly port: number;
  close(): Promise<void>;
}

const CHECK_TIMEOUT_MS = 2000;
// Loopback only: the port is for the container's own health check and is never published.
const HEALTH_HOST = '127.0.0.1';

// A check that throws, rejects or hangs is a failed check: nothing about why leaves the process.
async function runCheck(check: HealthCheck, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(resolve, timeoutMs, false);
  });
  try {
    return await Promise.race([Promise.resolve().then(check), timeout]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

/** Names and booleans only: health output carries no configuration values. */
export async function healthReport(checks: Readonly<Record<string, HealthCheck>>, timeoutMs = CHECK_TIMEOUT_MS) {
  const entries = await Promise.all(
    Object.entries(checks).map(async ([name, check]) => [name, (await runCheck(check, timeoutMs)) === true] as const),
  );
  const healthy = entries.every(([, passed]) => passed);
  return { status: healthy ? 'ok' : 'fail', checks: Object.fromEntries(entries) };
}

function listen(server: Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, HEALTH_HOST, () => {
      server.off('error', reject);
      const address = server.address();
      resolve(typeof address === 'object' && address !== null ? address.port : port);
    });
  });
}

/** Serves GET /health: 200 when every check passes, 503 otherwise. */
export async function startHealthServer(
  port: number,
  checks: Readonly<Record<string, HealthCheck>>,
): Promise<HealthServer> {
  const server = createServer((request, response) => {
    if (request.method !== 'GET' || request.url !== '/health') {
      response.writeHead(404).end();
      return;
    }
    void healthReport(checks).then((report) => {
      response.writeHead(report.status === 'ok' ? 200 : 503, { 'content-type': 'application/json' });
      response.end(JSON.stringify(report));
    });
  });
  const boundPort = await listen(server, port);
  return {
    port: boundPort,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
