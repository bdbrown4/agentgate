// Browser-compatible string format checks for the documented JSON Schema subset.
// Each check is local. Addresses, hostnames and URIs are never looked up.
function date(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const [year, month, day] = match.slice(1).map(Number);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day > 0 && day <= days[month - 1];
}

function time(value: string): boolean {
  const match = /^(\d\d):(\d\d):(\d\d)(?:\.\d+)?(?:z|[+-](\d\d):(\d\d))$/i.exec(value);
  return !!match && +match[1] < 24 && +match[2] < 60 && +match[3] < 60 &&
    (!match[4] || (+match[4] < 24 && +match[5] < 60));
}

function hostname(value: string): boolean {
  return value.length <= 253 && value.split('.').every(label =>
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));
}

function email(value: string): boolean {
  if (value.length > 254) return false;
  const [local, domain, extra] = value.split('@');
  return extra === undefined && !!domain && hostname(domain) && local.length <= 64 &&
    local.split('.').every(part => /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+$/i.test(part));
}

function uri(value: string, relative: boolean): boolean {
  if (/[\s\\\u0000-\u001f\u007f]|%(?![\da-f]{2})/i.test(value)) return false;
  return URL.canParse(value, relative ? 'https://example.invalid/' : undefined);
}

// OpenAPI byte uses standard base64. Check padding and unused bits without
// decoding or allocating a second copy of the payload.
function base64(value: string): boolean {
  if (value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return false;
  if (value.endsWith('==')) return 'AQgw'.includes(value[value.length - 3]);
  if (value.endsWith('=')) return 'AEIMQUYcgkosw048'.includes(value[value.length - 2]);
  return true;
}

/** Undefined marks an unknown annotation. The caller decides whether to reject it. */
export function matchesFormat(name: string, value: string): boolean | undefined {
  switch (name) {
    case 'password': return true; // OpenAPI display hint only.
    case 'byte': return base64(value);
    case 'date': return date(value);
    case 'time': return time(value);
    case 'date-time': return date(value.slice(0, 10)) && /[Tt]/.test(value[10] ?? '') && time(value.slice(11));
    case 'email': return email(value);
    case 'hostname': return hostname(value);
    case 'ipv4': {
      const parts = value.split('.');
      return parts.length === 4 && parts.every(part => /^(?:0|[1-9]\d{0,2})$/.test(part) && +part <= 255);
    }
    case 'ipv6': return /^[\da-f:.]+$/i.test(value) && URL.canParse('http://[' + value + ']/');
    case 'uuid': return /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(value);
    case 'uri': return uri(value, false);
    case 'uri-reference': return uri(value, true);
    case 'url': return /^https?:\/\//i.test(value) && uri(value, false);
  }
}
