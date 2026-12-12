/**
 * Allowed Domains (Domain Lock) helpers shared between Cloudflare Worker and React Admin UI.
 *
 * When enabled with one or more allowed domains, HTTP requests arriving on any other Host
 * (such as the default `*.workers.dev` URL after attaching a Custom Domain) are rejected with 403.
 * Local development hosts (`localhost`, `127.0.0.1`, `::1`, `*.localhost`) are always permitted.
 */

const MAX_ALLOWED_DOMAINS = 20;
const HOSTNAME_RE =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

export function isLocalDevHost(rawHost: string): boolean {
  const clean = stripHostPort(rawHost);
  if (!clean) return false;
  return (
    clean === 'localhost' ||
    clean === '127.0.0.1' ||
    clean === '::1' ||
    clean === '0.0.0.0' ||
    clean.endsWith('.localhost')
  );
}

function stripHostPort(raw: string): string {
  let s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  // Strip scheme if user pasted a full URL
  s = s.replace(/^https?:\/\//i, '');
  // Strip path, query, hash
  s = s.split(/[/?#]/, 1)[0] || '';
  // Strip userinfo if present
  const atIdx = s.lastIndexOf('@');
  if (atIdx >= 0) s = s.slice(atIdx + 1);
  // Handle IPv6 brackets like [::1]:8787
  if (s.startsWith('[')) {
    const closeIdx = s.indexOf(']');
    if (closeIdx > 0) {
      return s.slice(1, closeIdx);
    }
  }
  // Strip trailing :port for IPv4 or hostname
  const colonIdx = s.indexOf(':');
  if (colonIdx >= 0 && s.indexOf(':', colonIdx + 1) === -1) {
    s = s.slice(0, colonIdx);
  }
  // Strip trailing FQDN dot
  s = s.replace(/\.+$/, '');
  return s;
}

export function normalizeDomainHost(raw: string): string | null {
  const clean = stripHostPort(raw);
  if (!clean || clean.length > 253) return null;
  if (clean.includes('*') || clean.includes(' ')) return null;
  if (HOSTNAME_RE.test(clean)) return clean;
  return null;
}

export function parseAllowedDomains(raw: unknown): string[] {
  let tokens: string[] = [];
  if (Array.isArray(raw)) {
    tokens = raw.map((x) => String(x ?? ''));
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          tokens = parsed.map((x) => String(x ?? ''));
        } else {
          tokens = trimmed.split(/[\s,;]+/);
        }
      } catch {
        tokens = trimmed.split(/[\s,;]+/);
      }
    } else {
      tokens = trimmed.split(/[\s,;]+/);
    }
  } else {
    return [];
  }

  const out: string[] = [];
  const seen = new Set<string>();
  for (const token of tokens) {
    const t = token.trim();
    if (!t) continue;
    const normalized = normalizeDomainHost(t);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
    if (out.length >= MAX_ALLOWED_DOMAINS) break;
  }
  return out;
}

export function findInvalidDomainTokens(raw: unknown): string[] {
  let tokens: string[] = [];
  if (Array.isArray(raw)) {
    tokens = raw.map((x) => String(x ?? '').trim()).filter(Boolean);
  } else if (typeof raw === 'string') {
    tokens = raw
      .split(/[\s,;]+/)
      .map((x) => x.trim())
      .filter(Boolean);
  }
  return tokens.filter((t) => normalizeDomainHost(t) === null);
}

export function isRequestHostAllowed(
  requestHost: string,
  allowedDomains: readonly string[],
  enabled: boolean,
): boolean {
  if (!enabled || !Array.isArray(allowedDomains) || allowedDomains.length === 0) {
    return true;
  }
  const cleanReq = stripHostPort(requestHost);
  if (!cleanReq) return false;
  if (isLocalDevHost(cleanReq)) return true;
  return allowedDomains.some((d) => stripHostPort(d) === cleanReq);
}

export function validateDomainLockConfig(params: {
  enabled: boolean;
  allowedDomains: readonly string[];
  currentHost: string;
}): { ok: true } | { ok: false; error: string } {
  if (!params.enabled) return { ok: true };
  if (!Array.isArray(params.allowedDomains) || params.allowedDomains.length === 0) {
    return {
      ok: false,
      error: 'Vui lòng nhập ít nhất 1 tên miền hợp lệ trước khi bật khoá tên miền.',
    };
  }
  const cleanCurrent = stripHostPort(params.currentHost);
  if (cleanCurrent && !isLocalDevHost(cleanCurrent)) {
    const included = params.allowedDomains.some((d) => stripHostPort(d) === cleanCurrent);
    if (!included) {
      return {
        ok: false,
        error: `Danh sách tên miền cho phép phải bao gồm tên miền đang mở (${cleanCurrent}) để tránh tự khoá truy cập.`,
      };
    }
  }
  return { ok: true };
}
