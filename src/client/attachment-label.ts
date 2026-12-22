import type { Attachment } from '../attachment-contracts';

// Transparent file compression preserves the downloaded bytes and their hash.
export function archiveLabel(item: Attachment) {
  const copy = !!item.storedHash && item.originalHash !== item.storedHash;
  const outbound = item.origin === 'egress';
  const version = copy ? '审计副本（WebP 压缩）' : outbound ? '出站原件' : '原件';
  const label = item.direction === 'output' ? `模型输出 · ${version}` : version;
  const note =
    !item.storedHash || !item.preview || !outbound
      ? undefined
      : copy
        ? '仅归档时压缩，CL 不修改发给模型的内容。'
        : '与网关发出的字节相同，不等于用户上传的原图。';
  return { label, note, copy };
}
