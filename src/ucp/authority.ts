export function version(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

// Schema authority is derived from the reverse-domain name. The endpoint
// itself can be operated by a third party. No URL here is ever dereferenced.
export function https(value: unknown, namespace?: string): boolean {
  if (typeof value !== 'string' || !/^https:\/\/[^/?#]/i.test(value) ||
      /[\s\\\x00-\x1f\x7f]|%(?![0-9a-f]{2})/i.test(value) ||
      /^https:\/\/[^/?#]*@/i.test(value) || !URL.canParse(value)) return false;
  const url = new URL(value);
  if (url.username || url.password) return false;
  if (!namespace) return true;
  const host = url.hostname.replace(/\.$/, '');
  if (!host.includes('.') || /^[\d.]+$/.test(host)) return false;
  const authority = host.split('.').reverse().join('.');
  return namespace === authority || namespace.startsWith(authority + '.');
}
