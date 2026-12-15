/** Never put URL query strings or capability-bearing path segments in access logs. */
export function safeRequestUrl(raw: string | undefined): string {
  const pathname = (raw ?? '').split(/[?#]/, 1)[0] ?? '';
  return pathname
    .replace(/(\/(?:public\/)?shares\/)[^/]+/gi, '$1[redacted]')
    .replace(/(\/bagikan\/)[^/]+/gi, '$1[redacted]')
    .replace(/(\/invitations\/)[^/]+/gi, '$1[redacted]')
    .replace(/(\/storage\/(?:local|memory)\/).*/gi, '$1[redacted]');
}

/** Quoting CSV alone is insufficient: spreadsheet applications interpret formulas. */
export function safeCsvCell(value: unknown): string {
  let raw = String(value ?? '');
  if (/^[\s\u0000-\u001f\u007f]*[=+\-@\uFF1D\uFF0B\uFF0D\uFF20]/u.test(raw) || /^[\t\r\n]/.test(raw)) {
    raw = "'" + raw;
  }
  return '"' + raw.replaceAll('"', '""') + '"';
}
