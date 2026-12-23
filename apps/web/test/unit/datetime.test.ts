import {
  formatDate,
  formatDateTime,
  formatDateTimeShort,
  formatShortDate,
  formatTime,
} from '../../lib/datetime';

// A UTC instant at 20:30Z is 14:30 in Mexico City (UTC-6, no DST).
const INSTANT = '2026-12-21T20:30:00.000Z';

describe('BackOffice date formatting (America/Mexico_City, UTC-6)', () => {
  it('renders date-time in UTC-6 regardless of the runtime timezone', () => {
    // UTC would render 21/12/26, 8:30:00 p.m.; Mexico City is 2:30 p.m.
    expect(formatDateTimeShort(INSTANT)).toBe('21/12/26, 2:30:00 p.m.');
  });

  it('renders the default numeric date-time in UTC-6', () => {
    expect(formatDateTime(INSTANT)).toBe('21/12/2026, 2:30:00 p.m.');
  });

  it('renders dates in UTC-6 across the UTC day boundary', () => {
    // 02:00Z on the 22nd is still 20:00 on the 21st in Mexico City (08:00 p.m.).
    expect(formatDate('2026-12-22T02:00:00.000Z')).toBe('21/12/2026');
    expect(formatShortDate('2026-12-22T02:00:00.000Z')).toBe('21 dic 2026');
    expect(formatTime('2026-12-22T02:00:00.000Z')).toBe('08:00 p.m.');
  });

  it('keeps UTC-6 all year because Mexico does not observe daylight saving time', () => {
    // 18:00Z in July is 12:00 CST (UTC-6) in America/Mexico_City.
    expect(formatTime('2026-07-01T18:00:00.000Z')).toBe('12:00 p.m.');
  });

  it('keeps the defensive fallbacks for absent or invalid values', () => {
    expect(formatDate(null)).toBe('—');
    expect(formatDate('not-a-date')).toBe('—');
    expect(formatShortDate(undefined)).toBe('—');
    expect(formatTime(null)).toBe('—');
    expect(formatDateTimeShort('not-a-date')).toBe('not-a-date');
  });
});
