import { isCodexPrewarmReport } from '../../plugins/ca11back_contextledger/plugin.js';
import type { Envelope } from '../contracts';

export function isCodexPrewarm(envelope: Envelope, protocol?: string): boolean {
  return isCodexPrewarmReport(protocol ? { format: protocol } : envelope.context, envelope.report);
}
