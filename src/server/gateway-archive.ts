import { object } from '../contracts';
import type { GatewayArchivedDiagnostics } from '../gateway-contracts';
import { pluginSteps } from './gateway-client';

export function archivedGatewayDiagnostics(
  envelope: unknown,
): GatewayArchivedDiagnostics | undefined {
  const capture = object(object(envelope).capture);
  const requestPlugins = pluginSteps(capture.request_plugins, 'archived');
  return requestPlugins ? { requestPlugins } : undefined;
}
