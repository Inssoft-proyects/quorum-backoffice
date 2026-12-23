import {
  formatDate,
  formatDateTime,
  formatDateTimeShort,
  formatShortDate,
  formatTime,
} from '../../lib/datetime';

// A UTC instant at 20:30Z is 13:30 in Mountain Time (America/Denver, MST
// UTC-7 in December), the zone of the Canvas "Mountain Time (US & Canada)"
// profile the BackOffice now mirrors.
const INSTANT = '2026-12-21T20:30:00.000Z';

describe('BackOffice date formatting (Mountain Time US & Canada / America/Denver)', () => {
  it('renders date-time in Mountain Time regardless of the runtime timezone', () => {
    // UTC would render 21/12/26, 8:30:00 p.m.; Mountain Time is 1:30 p.m.
    expect(formatDateTimeShort(INSTANT)).toBe('21/12/26, 1:30:00 p.m.');
  });

  it('renders the default numeric date-time in Mountain Time', () => {
    expect(formatDateTime(INSTANT)).toBe('21/12/2026, 1:30:00 p.m.');
  });

  it('renders dates in Mountain Time across the UTC day boundary', () => {
    // 02:00Z on the 22nd is still 19:00 on the 21st in Mountain Time (07:00 p.m.).
    expect(formatDate('2026-12-22T02:00:00.000Z')).toBe('21/12/2026');
    expect(formatShortDate('2026-12-22T02:00:00.000Z')).toBe('21 dic 2026');
    expect(formatTime('2026-12-22T02:00:00.000Z')).toBe('07:00 p.m.');
  });

  it('follows the Mountain Time daylight-saving offset used by Canvas', () => {
    // 18:00Z in July is 12:00 MDT (UTC-6) in America/Denver.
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
