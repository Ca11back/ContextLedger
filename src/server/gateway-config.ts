import { isIPv4 } from 'node:net';
import type { GatewayConfigIssue } from '../gateway-contracts';

export interface GatewayConfig {
  origin: string;
  pat: string;
  auditEnabled: boolean;
  activeHours?: { from: number; to: number; zone: string };
  consumptionDisabledAt?: number;
}

function allowsPlainHttp(hostname: string) {
  if (isIPv4(hostname)) {
    const [first, second] = hostname.split('.').map(Number);
    return (
      first === 127 ||
      first === 10 ||
      (first === 172 && second !== undefined && second >= 16 && second <= 31) ||
      (first === 192 && second === 168)
    );
  }
  // Single-label aliases are for trusted internal networks, such as Docker Compose.
  return (
    hostname === '[::1]' ||
    /^\[f[cd][a-f0-9]{2}:/.test(hostname) ||
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(hostname)
  );
}

export function loadGatewayConfig(
  env: Record<string, string | undefined>,
): GatewayConfig | GatewayConfigIssue | undefined {
  const url = env.LEDGER_NEW_API_URL;
  const pat = env.LEDGER_NEW_API_PAT;
  const enabled = env.LEDGER_GATEWAY_AUDIT_ENABLED || '0';
  if (enabled !== '0' && enabled !== '1') return 'invalid_audit_enabled';

  const hours = env.LEDGER_GATEWAY_AUDIT_ACTIVE_HOURS;
  const zone = env.LEDGER_GATEWAY_AUDIT_TIME_ZONE || 'UTC';
  let activeHours: GatewayConfig['activeHours'];
  if (hours) {
    const match = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/.exec(hours);
    if (match?.[0] !== hours) return 'invalid_audit_hours';
    const from = Number(match[1]) * 60 + Number(match[2]);
    const to = Number(match[3]) * 60 + Number(match[4]);
    if (from === to) return 'invalid_audit_hours';
    activeHours = { from, to, zone };
  }
  if (env.LEDGER_GATEWAY_AUDIT_TIME_ZONE) {
    try {
      new Intl.DateTimeFormat('en', { timeZone: zone });
    } catch {
      return 'invalid_audit_time_zone';
    }
  }
  const disabledAt = env.LEDGER_NEW_API_CONSUMPTION_DISABLED_AT;
  let consumptionDisabledAt: number | undefined;
  if (disabledAt) {
    const time = Date.parse(disabledAt);
    if (
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(disabledAt) ||
      !Number.isFinite(time) ||
      new Date(time).toISOString() !== disabledAt.replace(/Z$/, '.000Z')
    )
      return 'invalid_consumption_disabled_at';
    consumptionDisabledAt = time;
  }

  if (!url && !pat) return enabled === '1' ? 'audit_requires_connection' : undefined;
  if (!url) return 'missing_url';
  if (!pat) return 'missing_pat';
  if (!/^nap_[a-zA-Z0-9_-]+$/.test(pat) || pat !== pat.trim()) return 'invalid_pat';
  if (!/^https?:\/\/[^\s\p{Cc}/\\?#]+\/?$/iu.test(url) || url !== url.trim()) return 'invalid_url';

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 'invalid_url';
  }
  if (parsed.username || parsed.password || url.includes('@')) return 'invalid_url';
  if (parsed.protocol === 'http:' && !allowsPlainHttp(parsed.hostname)) return 'insecure_url';

  return {
    origin: parsed.origin,
    pat,
    auditEnabled: enabled === '1',
    ...(activeHours && { activeHours }),
    ...(consumptionDisabledAt !== undefined && { consumptionDisabledAt }),
  };
}
