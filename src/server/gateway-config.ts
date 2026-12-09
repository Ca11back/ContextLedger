export interface GatewayConfig {
  origin: string;
  pat: string;
  auditEnabled: boolean;
  activeHours?: { from: number; to: number; zone: string };
  consumptionDisabledAt?: number;
}

export function loadGatewayConfig(
  env: Record<string, string | undefined>,
): GatewayConfig | undefined {
  const url = env.LEDGER_NEW_API_URL;
  const pat = env.LEDGER_NEW_API_PAT;
  const enabled = env.LEDGER_GATEWAY_AUDIT_ENABLED || '0';
  if (enabled !== '0' && enabled !== '1') throw new Error('Invalid LEDGER_GATEWAY_AUDIT_ENABLED');
  if (!url && !pat) return undefined;
  if (!pat?.startsWith('nap_') || !/^nap_[a-zA-Z0-9_-]+$/.test(pat))
    throw new Error('Invalid LEDGER_NEW_API_PAT');
  let origin: string;
  try {
    const parsed = new URL(url ?? '');
    if (
      !['http:', 'https:'].includes(parsed.protocol) ||
      parsed.username ||
      parsed.password ||
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash
    )
      throw new Error();
    origin = parsed.origin;
  } catch {
    throw new Error('Invalid LEDGER_NEW_API_URL');
  }
  const config: GatewayConfig = { origin, pat, auditEnabled: enabled === '1' };
  const hours = env.LEDGER_GATEWAY_AUDIT_ACTIVE_HOURS;
  if (hours) {
    const match = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/.exec(hours);
    if (!match) throw new Error('Invalid LEDGER_GATEWAY_AUDIT_ACTIVE_HOURS');
    const from = Number(match[1]) * 60 + Number(match[2]);
    const to = Number(match[3]) * 60 + Number(match[4]);
    if (from === to) throw new Error('Invalid LEDGER_GATEWAY_AUDIT_ACTIVE_HOURS');
    const zone = env.LEDGER_GATEWAY_AUDIT_TIME_ZONE || 'UTC';
    try {
      new Intl.DateTimeFormat('en', { timeZone: zone });
    } catch {
      throw new Error('Invalid LEDGER_GATEWAY_AUDIT_TIME_ZONE');
    }
    config.activeHours = { from, to, zone };
  }
  const disabledAt = env.LEDGER_NEW_API_CONSUMPTION_DISABLED_AT;
  if (disabledAt) {
    const time = Date.parse(disabledAt);
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(disabledAt) || !Number.isFinite(time))
      throw new Error('Invalid LEDGER_NEW_API_CONSUMPTION_DISABLED_AT');
    if (new Date(time).toISOString() !== disabledAt.replace(/Z$/, '.000Z'))
      throw new Error('Invalid LEDGER_NEW_API_CONSUMPTION_DISABLED_AT');
    config.consumptionDisabledAt = time;
  }
  return config;
}
