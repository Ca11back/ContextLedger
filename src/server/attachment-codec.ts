import { fileLimit } from './attachment-download';
import { hash } from './codec';
import { LedgerError } from './errors';

// Physical encoding belongs to the shared blob, never to a request's metadata.
// The key continues to identify the exact bytes served to the administrator.
const magic = Buffer.from('CLZ1');
const header = magic.length + 4;

// Only accept a dictionary-free frame with an explicit size, as emitted by Bun.
// Check this before asking the decoder to allocate its output buffer.
function frameSize(frame: Buffer) {
  if (frame.length < 6 || frame.readUInt32LE(0) !== 0xfd2fb528) return;
  const flags = frame[4]!;
  if (flags & 0x1f) return;
  const single = (flags & 32) !== 0;
  const offset = single ? 5 : 6;
  const width = [single ? 1 : 0, 2, 4, 8][flags >>> 6]!;
  if (!width || width > 4 || frame.length < offset + width) return;
  return frame.readUIntLE(offset, width) + (width === 2 ? 256 : 0);
}

export async function packFile(bytes: Uint8Array) {
  if (bytes.length <= header || bytes.length > fileLimit) return bytes;
  try {
    const frame = await Bun.zstdCompress(bytes);
    if (header + frame.length < bytes.length && frameSize(frame) === bytes.length) {
      const prefix = Buffer.alloc(header);
      magic.copy(prefix);
      prefix.writeUInt32LE(bytes.length, magic.length);
      return Buffer.concat([prefix, frame]);
    }
  } catch {
    // Compression is optional. Keep the original if the encoder fails.
  }
  return bytes;
}

export async function unpackFile(payload: Uint8Array, digest: string) {
  // Old blobs, incompressible files, WebP copies and user-supplied CLZ1 files.
  if (hash(payload) === digest) return payload;
  const blob = Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
  if (blob.length > header && blob.subarray(0, magic.length).equals(magic)) {
    const size = blob.readUInt32LE(magic.length);
    const frame = blob.subarray(header);
    if (size > blob.length && size <= fileLimit && size === frameSize(frame)) {
      try {
        const decoded = await Bun.zstdDecompress(frame);
        if (decoded.length === size && hash(decoded) === digest) return decoded;
      } catch {
        // Use the same integrity error for malformed frames and wrong digests.
      }
    }
  }
  throw new LedgerError(500, 'attachment_integrity_error');
}
