import type { DeclaredIdentity, IsolationDomain, RequestKind } from '../identity';

export type MessageKind =
  | 'system'
  | 'user'
  | 'assistant'
  | 'reasoning'
  | 'tool_call'
  | 'tool_result'
  | 'media'
  | 'refusal'
  | 'context'
  | 'other';
export type Completeness = 'complete' | 'partial' | 'error';
export interface NormalizedPart {
  kind: 'text' | 'json';
  text: string;
}
export interface AnnouncedOutputItem {
  index: number;
  type: string;
  idHash: string;
  completedHash?: string;
}
export interface ReplayTextPart {
  kind: 'text' | 'refusal';
  text: string;
  complete: boolean;
}
export interface InputContextPart {
  attachToPrompt: boolean;
  /** Position in the original message, before removing client context. */
  partIndex: number;
  kind: string;
  label: string;
  text: string;
}
/** Ephemeral derived view. Never persisted as a second copy of the evidence. */
export interface NormalizedMessage {
  side: 'input' | 'output';
  /** Stable zero-based position in this side's normalized message sequence. */
  index: number;
  kind: MessageKind;
  role?: string;
  name?: string;
  callId?: string;
  media?: { label: string };
  /** Source JSON pointer in the reported request. Never part of the identity hash. */
  mediaPointer?: string;
  /** User text from the same wire message when its blocks are normalized separately. */
  mediaCaption?: string;
  alternatives?: number;
  parts: NormalizedPart[];
  /** Original text leaves eligible for the reading projection. */
  readerText: string[];
  /** Source-tagged client input context, in original content order. */
  inputContext?: InputContextPart[];
  /** Source-tagged client interruption remains part of request process evidence. */
  interrupted?: boolean;
  responsePhase?: 'commentary' | 'partial_answer' | 'final_answer' | 'unknown';
  refusal?: boolean;
  /** Full source ID for pairing a Claude server-executed tool call and its result. */
  serverToolId?: string;
  /** Actual source user text only, bounded to 120 UTF-16 units; never display placeholders. */
  userText: string;
  /** Source shell metadata; never extracted from user payloads. */
  wireItemType?: string;
  itemIdHash?: string;
  /** Captured output position, retained to detect missing items. */
  outputIndex?: number;
  /** Contiguous, unambiguous text/refusal parts from content position zero. */
  replayParts?: ReplayTextPart[];
  /** A replay input item explicitly declares completed status. */
  declaredComplete?: boolean;
  /** False when a known shell contains unknown content that cannot prove a prefix. */
  prefixKnown?: boolean;
  /** Full, uncapped per-format identity projection hash; never hashes display labels. */
  itemHash: string;
  completed: boolean;
  /** Known, non-empty assistant/tool-call content eligible for partial coverage. */
  evidence: boolean;
}
export interface NormalizedRequest {
  /** Gateway report label for usage semantics, independent of the client body. */
  gatewayFormat: string;
  protocol: string;
  answer: { start: number; refusal: boolean; incomplete: boolean; itemCompletion: boolean };
  chat: boolean;
  domain: IsolationDomain | null;
  userId: string | null;
  tokenId: string | null;
  identity: DeclaredIdentity | null;
  startedAt: number | null;
  requestKind: RequestKind;
  completeness: Completeness;
  announcedOutput: AnnouncedOutputItem[];
  announcementsValid: boolean;
  input: NormalizedMessage[];
  output: NormalizedMessage[];
  /** Complete output, or completed meaningful assistant/tool calls for a partial capture. */
  evidence: NormalizedMessage[];
  inputCount: number;
  /** Count of input ++ evidence, for coverage against a child's input. */
  evidenceCount: number;
  inputChain: string | null;
  /** Full-input fingerprint even for previous_response_id mode and empty inputs. */
  retryInputChain: string;
  evidenceChain: string | null;
  /** Entry i covers input[0..i], in sequence order. Storage queries newest <=4096. */
  inputPrefixes: string[];
  inputEligible: boolean;
  responseId: string | null;
  previousResponseId: string | null;
  title: string;
  /** Last non-empty actual source user text in the full input, including leading history. */
  lastUserText: string;
  leadingHistoryCount: number;
  media: boolean;
  stopReason: string | null;
}
