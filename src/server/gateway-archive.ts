import { object } from '../contracts';
import type { GatewayArchivedDiagnostics } from '../gateway-contracts';
import { pluginSteps, protocolRequestPath } from './gateway-client';

function nonnegativeInteger(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function archivedGatewayDiagnostics(
  envelope: unknown,
): GatewayArchivedDiagnostics | undefined {
  const archive = object(envelope);
  const context = object(archive.context);
  const capture = object(archive.capture);
  const report = object(archive.report);
  const response = object(report.response);
  const contentType =
    typeof response.contentType === 'string'
      ? response.contentType.split(';', 1)[0]?.trim()
      : undefined;
  const diagnostic = {
    requestPath: protocolRequestPath(context.path),
    attempt: nonnegativeInteger(context.attempt),
    responseContentType:
      contentType &&
      /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/i.test(contentType)
        ? contentType
        : undefined,
    responseBytes: nonnegativeInteger(response.bytes),
    requestPlugins:
      pluginSteps(capture.request_plugins, 'archived') ??
      pluginSteps(report.requestPlugins, 'public'),
  };
  return Object.values(diagnostic).some((field) => field !== undefined) ? diagnostic : undefined;
}
