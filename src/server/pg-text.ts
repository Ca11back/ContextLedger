// Normalize only database projections. The archive and wire hashes cover the original bytes.
export function postgresText(value: string) {
  return value.toWellFormed().replaceAll('\0', '�');
}

export function projectionJson(value: unknown) {
  return JSON.stringify(value, (_, v) => (typeof v === 'string' ? postgresText(v) : v));
}
