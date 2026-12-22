import { lookup } from 'node:dns/promises';
import { isIP, isIPv4 } from 'node:net';

export const fileLimit = 8 * 1024 * 1024;
export function parseHosts(input = '') {
  const hosts = input
    .toLowerCase()
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
  if (
    hosts.some(
      (host) =>
        host.length > 253 ||
        isIP(host) ||
        !host.includes('.') ||
        host.split('.').some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)),
    )
  ) {
    throw new Error('Invalid LEDGER_ARTIFACT_HOSTS');
  }
  return hosts;
}

// Pin a checked public IPv4 address. Do not let the HTTP client resolve a second
// time, apply environment proxies, follow redirects or send gateway credentials.
function publicAddress(address: string) {
  if (!isIPv4(address)) return false;
  const [a, b, c] = address.split('.').map(Number) as [number, number, number];
  return !(
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113)
  );
}
export async function downloadImage(
  raw: string,
  hosts: string[],
  signal: AbortSignal,
  resolve = async (host: string) =>
    (await lookup(host, { family: 4, all: true })).map((r) => r.address),
  send: (url: URL, init: BunFetchRequestInit) => Promise<Response> = fetch,
  budget = { remaining: fileLimit },
) {
  if (!hosts.length || raw.length > 8192 || !URL.canParse(raw)) return;
  const url = new URL(raw);
  const host = url.hostname;
  if (
    url.protocol !== 'https:' ||
    url.port ||
    url.username ||
    url.password ||
    !hosts.includes(host) ||
    isIP(host)
  )
    return;
  signal.throwIfAborted();
  let abort!: () => void;
  const timeout = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  const addresses = await Promise.race([resolve(host), timeout]).finally(() =>
    signal.removeEventListener('abort', abort),
  );
  signal.throwIfAborted();
  if (!addresses.length || !addresses.every(publicAddress)) return;
  url.hostname = addresses[0]!;
  const res = await send(url, {
    headers: { Host: host, 'Accept-Encoding': 'identity' },
    tls: { serverName: host, rejectUnauthorized: true },
    signal,
    redirect: 'error',
    proxy: false,
    keepalive: false,
    decompress: false,
  });
  if (
    res.status !== 200 ||
    !res.body ||
    res.headers.has('content-encoding') ||
    Number(res.headers.get('content-length')) > Math.min(fileLimit, budget.remaining)
  ) {
    await res.body?.cancel();
    throw new Error('invalid_download');
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    budget.remaining -= chunk.length;
    if (size > fileLimit || budget.remaining < 0) throw new Error('oversize_download');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
