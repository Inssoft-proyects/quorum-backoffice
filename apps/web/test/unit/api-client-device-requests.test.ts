import { approveDeviceRequest, listDeviceRequests, rejectDeviceRequest } from '@/lib/api-client';

describe('device request api-client wrappers', () => {
  it('builds filtered queue query and forwards cookie', async () => {
    let capturedUrl = '';
    let capturedCookie = '';
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedCookie = new Headers(init?.headers).get('cookie') ?? '';
      return new Response(JSON.stringify({ items: [], page: 2, page_size: 20, total: 0 }), {
        status: 200,
      });
    }) as typeof fetch;
    await listDeviceRequests(
      { status: 'pending', serial_number: 'SN 1', page: 2, page_size: 20 },
      'sid=x',
    );
    expect(capturedUrl).toContain('/api/v1/mfa/device-requests?');
    expect(capturedUrl).toContain('status=pending');
    expect(capturedUrl).toContain('serial_number=SN+1');
    expect(capturedUrl).toContain('page=2');
    expect(capturedCookie).toBe('sid=x');
  });

  it.each([
    ['approve', approveDeviceRequest, '/approve', { comment: 'ok' }],
    ['reject', rejectDeviceRequest, '/reject', { reject_reason: 'otro', reject_comment: 'no' }],
  ])('%s sends POST body and OTP header', async (_label, request, suffix, body) => {
    let url = '';
    let method = '';
    let otp = '';
    let sentBody = '';
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      url = String(input);
      method = init?.method ?? '';
      otp = new Headers(init?.headers).get('x-otp-code') ?? '';
      sentBody = String(init?.body ?? '');
      return new Response(
        JSON.stringify({
          request_id: 'id',
          status: 'approved',
          requested_at: '',
          decided_at: null,
          decided_by: null,
          expires_at: null,
          reject_reason: null,
          reject_comment: null,
          dispositivo_id: 1,
        }),
        { status: 200 },
      );
    }) as typeof fetch;
    await request('request-id', body as never, 'ABC123');
    expect(url).toContain(`/api/v1/mfa/device-requests/request-id${suffix}`);
    expect(method).toBe('POST');
    expect(otp).toBe('ABC123');
    expect(JSON.parse(sentBody)).toEqual(body);
  });
});
