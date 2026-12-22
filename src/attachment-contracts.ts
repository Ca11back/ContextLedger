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
  changed?: boolean;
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

export interface MessageAttachments extends AttachmentList {
  recordId: number;
  laterTurn?: number;
  incomplete?: boolean;
}
export interface AttachmentEntry {
  recordId: number;
  turn: number;
  item: Attachment;
  count: number;
  firstTurn: number;
  lastTurn: number;
  input: boolean;
  output: boolean;
}
export interface AttachmentPage {
  entries: AttachmentEntry[];
  next: number | null;
}
