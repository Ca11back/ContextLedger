export interface Attachment {
  ordinal: number;
  direction: 'input' | 'output';
  origin: 'ingress' | 'egress' | 'inline' | 'download' | 'reference';
  name: string;
  mime: string;
  size?: number;
  path?: string;
  index?: number;
  originalHash?: string;
  storedHash?: string;
  storedBytes?: number;
  preview?: string;
  downloadedAt?: number;
  reason?:
    | 'reference'
    | 'disabled'
    | 'size'
    | 'budget'
    | 'unmatched'
    | 'failed'
    | 'untrusted'
    | 'invalid'
    | 'quota';
}
export type AttachmentList = { pending: boolean; items: Attachment[] };
