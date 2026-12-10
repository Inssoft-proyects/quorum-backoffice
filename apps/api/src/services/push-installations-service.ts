import { AppError } from '../lib/errors';
import { PgPushInstallationsRepo, type PushSession } from '../repositories/pg-push-installations';

export class PushInstallationsService {
  constructor(
    private readonly repo: PgPushInstallationsRepo,
    private readonly projectId: string | undefined,
    private readonly environment: string | undefined,
  ) {}

  async authorize(sessionId: string): Promise<PushSession> {
    const session = await this.repo.findStudentSession(sessionId);
    if (!session || session.expires_at.getTime() <= Date.now()) {
      throw AppError.unauthorized('La sesión no es válida o caducó.');
    }
    if (!session.device_id || !session.device_authorized) {
      throw AppError.forbidden('El dispositivo no está autorizado.');
    }
    return session;
  }

  async put(input: {
    installationId: string;
    token: string;
    platform: 'android' | 'ios';
    sessionId: string;
  }): Promise<void> {
    if (!this.projectId || !this.environment) {
      throw new AppError('service_unavailable', 'push project is not configured', 503);
    }
    await this.repo.put({ ...input, projectId: this.projectId, environment: this.environment });
  }

  async delete(installationId: string, sessionId: string): Promise<void> {
    if (!this.projectId || !this.environment) {
      throw new AppError('service_unavailable', 'push project is not configured', 503);
    }
    await this.repo.deleteForSession(installationId, this.projectId, this.environment, sessionId);
  }
}
