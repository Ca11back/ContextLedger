import { version } from '../../package.json';
import { SUPPORTED_WIRE_VERSIONS } from './transport';

export function healthResponse() {
  return Response.json({
    status: 'ok',
    service: 'contextledger',
    version,
    wire: SUPPORTED_WIRE_VERSIONS,
    entryCategory: true,
  });
}
