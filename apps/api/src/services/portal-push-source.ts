import { AppError } from '../lib/errors';

export interface PushOccurrence {
  occurrence_id: string; course_id: string; source: string; source_id: string;
  starts_at: string; ends_at: string | null; all_day: boolean; status: 'confirmed' | 'cancelled';
  version: number; context_code: string | null; section_id: string | null; group_id: string | null; updated_at: string;
  title?: string | null;
}
export interface PushAudienceMember { canvas_user_id: number; enrollment_state: string; section_ids: string[]; group_ids: string[] }
export interface PushAudience { course_id: string; occurrence_id: string | null; restriction: 'course' | 'section' | 'group' | 'unresolved'; eligible: PushAudienceMember[]; unresolved_restriction: boolean; generated_at: string }
interface PortalPushOptions { baseUrl: string; serviceToken: string; fetchImpl?: typeof fetch; timeoutMs?: number }

export class PortalPushSource {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  constructor(private readonly opts: PortalPushOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.fetchImpl = opts.fetchImpl ?? ((input, init) => fetch(input, init));
    this.timeoutMs = opts.timeoutMs ?? 5_000;
  }
  async fetchOccurrences(windowStart: Date, windowEnd: Date): Promise<PushOccurrence[]> {
    const all: PushOccurrence[] = [];
    let cursor: string | undefined;
    do {
      const qs = new URLSearchParams({ window_start: windowStart.toISOString(), window_end: windowEnd.toISOString(), limit: '500' });
      if (cursor) qs.set('cursor', cursor);
      const body = await this.request<{ items: PushOccurrence[]; next_cursor: string | null }>(`/api/v1/push/occurrences?${qs}`);
      if (!Array.isArray(body.items) || body.items.some((x) => !this.validOccurrence(x))) throw this.invalid();
      all.push(...body.items.map((x) => ({ ...x, title: typeof x.title === 'string' ? x.title : null })));
      cursor = body.next_cursor ?? undefined;
    } while (cursor);
    return all;
  }
  async getAudiences(courseId: string, occurrenceId?: string): Promise<PushAudience> {
    const params = new URLSearchParams({ course_id: courseId });
    if (occurrenceId) params.set('occurrence_id', occurrenceId);
    const body = await this.request<PushAudience>(`/api/v1/push/audiences?${params}`);
    if (!body || body.course_id !== courseId || (body.occurrence_id ?? null) !== (occurrenceId ?? null) || !['course','section','group','unresolved'].includes(body.restriction) || typeof body.unresolved_restriction !== 'boolean' || !Array.isArray(body.eligible) || typeof body.generated_at !== 'string' || body.eligible.some((x) => {
      if (!x || typeof x.enrollment_state !== 'string' || !Array.isArray(x.section_ids) || !Array.isArray(x.group_ids)) return true;
      const id = (x as unknown as { canvas_user_id: unknown }).canvas_user_id;
      if (typeof id === 'number') return !Number.isSafeInteger(id) || id < 0;
      if (typeof id !== 'string' || !/^\d+$/.test(id)) return true;
      try { return BigInt(id) > BigInt(Number.MAX_SAFE_INTEGER); } catch { return true; }
    })) throw this.invalid();
    return { ...body, eligible: body.eligible.map((x) => ({ ...x, canvas_user_id: Number(x.canvas_user_id) })) };
  }
  private validOccurrence(x: PushOccurrence): boolean {
    return !!x && typeof x.occurrence_id === 'string' && !!x.occurrence_id && typeof x.course_id === 'string' && !!x.course_id && typeof x.source === 'string' && typeof x.source_id === 'string' && !Number.isNaN(Date.parse(x.starts_at)) && (x.ends_at === null || (typeof x.ends_at === 'string' && !Number.isNaN(Date.parse(x.ends_at)))) && ['confirmed', 'cancelled'].includes(x.status) && Number.isInteger(x.version) && typeof x.updated_at === 'string' && (x.title === undefined || x.title === null || typeof x.title === 'string');
  }
  private invalid(): AppError { return AppError.serviceUnavailable('canvas_api_invalid_response'); }
  private async request<T>(path: string): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const ac = new AbortController(); const timer = setTimeout(() => ac.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(url, { method: 'GET', headers: { authorization: `Bearer ${this.opts.serviceToken}`, accept: 'application/json' }, signal: ac.signal });
      if (!response.ok) throw AppError.serviceUnavailable(`canvas_api_${response.status}`);
      return await response.json() as T;
    } catch (error) {
      if (error instanceof AppError) throw error;
      if ((error as { name?: string }).name === 'AbortError') throw AppError.serviceUnavailable('canvas_api_timeout');
      throw AppError.serviceUnavailable('canvas_api_error');
    } finally { clearTimeout(timer); }
  }
}
