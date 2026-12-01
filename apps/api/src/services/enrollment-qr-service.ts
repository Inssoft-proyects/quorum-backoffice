/**
 * Server-side QR renderer for the enrollment chain (T12 / D12).
 *
 * The administrator presents a QR that puts the mobile app into registration
 * mode. The QR is rendered HERE, not in the browser: `apps/web` gains no QR
 * dependency, it only refreshes an `<img src=".../qr.svg">` on every window.
 *
 * Mirrors the precedent of `quorum-qr/apps/api/src/services/qr-service.ts`
 * (SVG output, error correction H) with two deliberate differences:
 *
 *   - No embedded logo. The backoffice has no logo asset pipeline, and an
 *     overlay would only shrink the payload area of a code that a phone camera
 *     reads at arm's length. Correction H is kept, so the code still survives a
 *     partial occlusion of the printed/stuck label.
 *   - The payload is never logged or echoed: a rendering failure answers a
 *     generic `bad_request`, because the payload IS the current chain.
 */
import QRCode from 'qrcode';
import { AppError } from '../lib/errors';

/** Pixel size of the rendered SVG viewport. */
const QR_SIZE = 320;

/** Quiet-zone width in modules (the QR spec asks for 4; 2 keeps it compact). */
const QR_MARGIN = 2;

export class EnrollmentQrService {
  /**
   * Renders the payload as an SVG document.
   *
   * `errorCorrectionLevel: 'H'` (30 % recovery) matches the precedent and is
   * what makes a code printed on a label readable after wear.
   */
  async renderSvg(payload: string): Promise<string> {
    if (!payload || payload.trim().length === 0) {
      // An empty payload would render a valid but useless code.
      throw AppError.badRequest('qr payload is required');
    }

    try {
      return await QRCode.toString(payload, {
        type: 'svg',
        errorCorrectionLevel: 'H',
        margin: QR_MARGIN,
        width: QR_SIZE,
        color: { dark: '#000000ff', light: '#ffffffff' },
      });
    } catch {
      // Never let the library message escape: it may carry the payload.
      throw AppError.internal('qr rendering failed');
    }
  }
}
