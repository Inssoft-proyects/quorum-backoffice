/**
 * Unit tests for the marbete create DTO (T11 / D4).
 *
 * The printed marbete number IS the student SIS (six uppercase alphanumerics,
 * S3/S4). The catalog must accept it, keep accepting the older 8+ character
 * secret so existing labels keep working, and allow an optional lenticular
 * `secret_code` that carries the real secret while the printed number stays
 * the SIS.
 */
import {
  CreateMarbeteRequest,
  MarbeteCode,
  SIS_CODE_PATTERN,
} from '@quorum-backoffice/shared';

describe('MarbeteCode', () => {
  it('accepts a 6-character uppercase SIS', () => {
    for (const code of ['A1B2C3', '000001', 'ZZZZZZ']) {
      expect(SIS_CODE_PATTERN.test(code)).toBe(true);
      expect(MarbeteCode.safeParse(code).success).toBe(true);
    }
  });

  it('rejects a 6-character code that is not uppercase alphanumeric', () => {
    for (const code of ['a1b2c3', 'A1B2C', 'A1B2C34', 'A B2C3', 'A-B2C3']) {
      expect(MarbeteCode.safeParse(code).success).toBe(false);
    }
  });

  it('keeps accepting the legacy 8+ character secret', () => {
    expect(MarbeteCode.safeParse('SECRET-CODE-123').success).toBe(true);
    expect(MarbeteCode.safeParse('12345678').success).toBe(true);
  });

  it('rejects a 7-character code: neither a SIS nor a legacy secret', () => {
    expect(MarbeteCode.safeParse('A1B2C3D').success).toBe(false);
  });

  it('rejects an over-long code', () => {
    expect(MarbeteCode.safeParse('a'.repeat(129)).success).toBe(false);
  });
});

describe('CreateMarbeteRequest', () => {
  it('accepts a SIS without a secret and without any optional field', () => {
    const parsed = CreateMarbeteRequest.parse({ code: 'A1B2C3' });
    expect(parsed.code).toBe('A1B2C3');
    expect(parsed.secret_code).toBeUndefined();
  });

  it('accepts a SIS with an explicit lenticular secret', () => {
    const parsed = CreateMarbeteRequest.parse({
      code: 'A1B2C3',
      secret_code: 'LENTICULAR-SECRET-99',
    });
    expect(parsed.secret_code).toBe('LENTICULAR-SECRET-99');
  });

  it('rejects a secret shorter than the legacy minimum', () => {
    expect(CreateMarbeteRequest.safeParse({ code: 'A1B2C3', secret_code: 'short' }).success).toBe(
      false,
    );
  });
});
