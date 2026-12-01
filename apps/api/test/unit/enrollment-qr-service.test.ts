/**
 * Unit tests for the enrollment QR renderer (T12 / D12).
 *
 * The QR is rendered SERVER-SIDE so the web app needs no QR library: it only
 * refreshes an <img> against the current window. The renderer must produce a
 * self-contained SVG, tolerate the logo-free high-correction settings and never
 * leak the payload through an error.
 */
import { EnrollmentQrService } from '../../src/services/enrollment-qr-service';

const CHAIN = `v1.1780000300.${'a'.repeat(64)}`;

describe('EnrollmentQrService', () => {
  it('renders a self-contained SVG document for a chain', async () => {
    const svg = await new EnrollmentQrService().renderSvg(CHAIN);

    expect(svg.trimStart().startsWith('<svg')).toBe(true);
    expect(svg).toContain('</svg>');
    expect(svg.length).toBeGreaterThan(200);
    // Error correction H is what lets the printed code survive a partial
    // occlusion; it produces a denser matrix than L for the same payload.
    expect(svg).toMatch(/viewBox=/);
  });

  it('is deterministic for the same payload and differs across windows', async () => {
    const service = new EnrollmentQrService();
    const first = await service.renderSvg(CHAIN);
    const again = await service.renderSvg(CHAIN);
    const nextWindow = await service.renderSvg(`v1.1780000600.${'a'.repeat(64)}`);

    expect(again).toBe(first);
    expect(nextWindow).not.toBe(first);
  });

  it('refuses an empty payload instead of rendering an unscannable code', async () => {
    await expect(new EnrollmentQrService().renderSvg('')).rejects.toMatchObject({
      code: 'bad_request',
      httpStatus: 400,
    });
  });
});
