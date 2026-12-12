export type DomainLock = { enabled: boolean; domains: string[] };
export function allowedHost(hostname: string, config: DomainLock) {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  return (
    !config.enabled ||
    config.domains.some((d) =>
      d.startsWith('*.') ? host.endsWith(d.slice(1)) && host.length > d.length - 1 : host === d,
    )
  );
}

export function domainConfig(raw: unknown, host: string): DomainLock {
  const { enabled, domains } = (raw ?? {}) as DomainLock;
  if (typeof enabled !== 'boolean' || !Array.isArray(domains)) throw Error('Cấu hình tên miền không hợp lệ.');
  const clean = [
    ...new Set(domains.map((value) => String(value).trim().toLowerCase().replace(/\.$/, '')).filter(Boolean)),
  ];
  if (clean.length > 20) throw Error('Tối đa 20 tên miền.');
  for (const d of clean) {
    if (d === 'localhost' || d === '[::1]') continue;
    const parts = d.replace(/^\*\./, '').split('.');
    if (
      d.length > 253 ||
      parts.length < 2 ||
      parts.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    ) {
      throw Error(`Tên miền không hợp lệ: ${d}`);
    }
  }
  const config = { enabled, domains: clean };
  if (!allowedHost(host, config)) throw Error(`Hãy thêm ${host} để giữ quyền truy cập.`);
  return config;
}
