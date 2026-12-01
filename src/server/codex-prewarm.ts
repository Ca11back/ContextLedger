import { isCodexPrewarmReport } from '../../plugins/ca11back_contextledger/plugin.js';
import type { Envelope } from '../contracts';

export function isCodexPrewarm(envelope: Envelope): boolean {
  return isCodexPrewarmReport(envelope.context, envelope.report);
}
