import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NotificacionesPageClient } from '@/app/(authed)/notificaciones/_components/notificaciones-page-client';
import { getPushNoticeDeliveries, listPushNotices } from '@/lib/api-client';
import type { PushNotice } from '@/lib/push-notices';

jest.mock('@/lib/api-client', () => ({ getPushNoticeDeliveries: jest.fn(), listPushNotices: jest.fn() }));

const notice: PushNotice = { occurrence_id: 'occ-1', title: 'Clase de prueba', course_id: 'curso-1', notice_type: 'class_reminder', version: 1, starts_at: '2026-01-15T12:00:00.000Z', scheduled_at: '2026-01-15T11:00:00.000Z', job_state: 'done', status: 'entregado', recipients: 1, sent: 1, failed: 0, uncertain: 0, skipped: 0, pending: 0, updated_at: '2026-01-15T11:00:00.000Z' };

describe('NotificacionesPageClient', () => {
  it('renders notice rows, Spanish status, filters and Mountain Time dates; opens delivery detail', async () => {
    (getPushNoticeDeliveries as jest.Mock).mockResolvedValue([{ installation_id: 'i-1', canvas_user_id: 42, student_name: 'Ada Student', matricula: 'M-42', outcome: 'sent', attempts: 1, response_outcome: 'sent', attempted_at: '2026-01-15T10:00:00.000Z', completed_at: '2026-01-15T10:00:02.000Z', next_attempt_at: null }]);
    (listPushNotices as jest.Mock).mockResolvedValue({ items: [notice], page: 1, page_size: 20, total: 1, generated_at: '2026-01-15T12:00:00.000Z' });
    const user = userEvent.setup();
    render(<NotificacionesPageClient initialItems={[notice]} initialTotal={1} />);
    expect(screen.getByText('Clase de prueba')).toBeInTheDocument();
    expect(screen.getAllByText('Entregado')).toHaveLength(2);
    expect(screen.getByLabelText('Estado')).toBeInTheDocument();
    expect(screen.getByText(/5:00:00 a\.m\./)).toBeInTheDocument();
    await user.type(screen.getByLabelText('Búsqueda'), 'Clase');
    await user.click(screen.getByRole('button', { name: 'Filtrar' }));
    expect(listPushNotices).toHaveBeenCalledWith(expect.objectContaining({ search: 'Clase', page: 1, page_size: 20 }));
    await user.click(screen.getByRole('button', { name: /ver detalle/i }));
    expect(getPushNoticeDeliveries).toHaveBeenCalledWith('occ-1', 'class_reminder', 1);
    expect(await screen.findByText('Ada Student')).toBeInTheDocument();
    expect(screen.getByText('M-42')).toBeInTheDocument();
  });
});
