/**
 * BackOffice date/time formatting.
 *
 * Every human-facing timestamp in the BackOffice renders in Mountain Time
 * (`America/Denver`, the IANA zone Canvas uses for the "Mountain Time
 * (US & Canada)" user profile), independently of the browser's or the
 * server's timezone. Storage and API transport stay in UTC (`timestamptz`,
 * ISO `Z`).
 */
export const APP_TIME_ZONE = 'America/Denver';

type DateInput = string | number | Date | null | undefined;

function toDate(value: DateInput): Date | null {
  if (value === null || value === undefined || value === '') return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** `toLocaleString('es-MX')` default numeric date-time in Mountain Time. */
export function formatDateTime(value: DateInput): string {
  const date = toDate(value);
  if (!date) return '—';
  return date.toLocaleString('es-MX', { timeZone: APP_TIME_ZONE });
}

/** Short date + medium time (`21/12/26 14:30:00`) in Mountain Time. */
export function formatDateTimeShort(value: DateInput): string {
  const date = toDate(value);
  if (!date) return typeof value === 'string' ? value : '—';
  return date.toLocaleString('es-MX', {
    dateStyle: 'short',
    timeStyle: 'medium',
    timeZone: APP_TIME_ZONE,
  });
}

/** Dense day/month + 24h time (`21/01, 22:00`) in Mountain Time, for compact cards. */
export function formatCompactDateTime(value: DateInput): string {
  const date = toDate(value);
  if (!date) return typeof value === 'string' ? value : '—';
  const parts = new Intl.DateTimeFormat('es-MX', {
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: APP_TIME_ZONE,
  }).formatToParts(date);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  return `${get('day')}/${get('month')} ${get('hour')}:${get('minute')}`;
}

/** Numeric date (`21/12/2026`) in Mountain Time. */
export function formatDate(value: DateInput): string {
  const date = toDate(value);
  if (!date) return '—';
  return date.toLocaleDateString('es-MX', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    timeZone: APP_TIME_ZONE,
  });
}

/** Short-month date (`21/dic/2026`) in Mountain Time. */
export function formatShortDate(value: DateInput): string {
  const date = toDate(value);
  if (!date) return '—';
  return date.toLocaleDateString('es-MX', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    timeZone: APP_TIME_ZONE,
  });
}

/** 24-hour time (`14:30`) in Mountain Time. */
export function formatTime(value: DateInput): string {
  const date = toDate(value);
  if (!date) return '—';
  return date.toLocaleTimeString('es-MX', {
    hour: '2-digit',
    minute: '2-digit',
    timeZone: APP_TIME_ZONE,
  });
}
