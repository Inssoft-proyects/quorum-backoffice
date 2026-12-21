/**
 * Immediate push notice dispatch (odd/tasks/avisos-push-bearer.md, S3–S6).
 *
 * Recipient resolution depends on the credential that reached the route:
 *   - bearer path: one installation id (active stored row) or one raw FCM
 *     token (no row, no session — an unsigned user);
 *   - cookie path: every active installation bound to the signed session.
 *
 * The service records nothing durable: it is not the scheduled pipeline and
 * does not write `push_deliveries`. A definitive `invalid_token` response
 * deactivates the matching installation rows; transient and uncertain
 * failures are reported and never retried here.
 */
import { AppError } from '../lib/errors';
import {
  buildManualNoticeMessage,
  type FcmClient,
} from '../lib/fcm-client';
import type {
  PgPushInstallationsRepo,
  PushInstallationToken,
} from '../repositories/pg-push-installations';

export interface PushNoticeLogger {
  info?(obj: unknown, msg?: string): void;
  warn?(obj: unknown, msg?: string): void;
}

export type PushNoticeTarget =
  | { kind: 'installation'; installationId: string }
  | { kind: 'token'; token: string }
  | { kind: 'session'; sessionId: string };

export interface PushNoticeOutcome {
  recipients: number;
  sent: number;
  failed: number;
  invalidated: number;
}

export interface PushNoticeDeps {
  installations: Pick<
    PgPushInstallationsRepo,
    'findActiveInstallation' | 'findActiveForSession' | 'expireByToken'
  >;
  fcm: Pick<FcmClient, 'send'>;
  projectId?: string;
  environment?: string;
  log?: PushNoticeLogger;
  now?: () => Date;
}

export class PushNoticeService {
  private readonly installations: PushNoticeDeps['installations'];
  private readonly fcm: Pick<FcmClient, 'send'>;
  private readonly projectId?: string;
  private readonly environment?: string;
  private readonly log?: PushNoticeLogger;
  private readonly now: () => Date;

  constructor(deps: PushNoticeDeps) {
    this.installations = deps.installations;
    this.fcm = deps.fcm;
    this.projectId = deps.projectId;
    this.environment = deps.environment;
    this.log = deps.log;
    this.now = deps.now ?? (() => new Date());
  }

  async send(input: {
    target: PushNoticeTarget;
    title: string;
    body: string;
    data?: Record<string, string>;
  }): Promise<PushNoticeOutcome> {
    const projectId = this.projectId;
    const environment = this.environment;
    if (!projectId || !environment) {
      throw AppError.serviceUnavailable('El servicio de notificaciones push no está configurado.');
    }

    const targets = await this.resolveTargets(input.target, projectId, environment);
    const message = buildManualNoticeMessage({
      title: input.title,
      body: input.body,
      now: this.now(),
      ...(input.data ? { data: input.data } : {}),
    });

    const outcome: PushNoticeOutcome = {
      recipients: targets.length,
      sent: 0,
      failed: 0,
      invalidated: 0,
    };

    let configurationError = false;
    for (const target of targets) {
      try {
        await this.fcm.send({ projectId, token: target.fcmToken, message });
        outcome.sent += 1;
      } catch (error) {
        const kind = (error as { kind?: string }).kind;
        outcome.failed += 1;
        if (kind === 'invalid_token') {
          outcome.invalidated += 1;
          await this.installations
            .expireByToken(projectId, environment, target.fcmToken)
            .catch(() => undefined);
        } else if (kind === 'configuration') {
          configurationError = true;
        }
      }
    }

    // A configuration failure is not a per-recipient outcome: credentials or
    // project settings are wrong for every send, so the caller gets 503.
    if (configurationError) {
      this.log?.warn?.(
        { recipients: outcome.recipients, failed: outcome.failed },
        'push_notice_configuration_failed',
      );
      throw AppError.serviceUnavailable('El servicio de notificaciones push no está configurado.');
    }

    this.log?.info?.(
      {
        recipients: outcome.recipients,
        sent: outcome.sent,
        failed: outcome.failed,
        invalidated: outcome.invalidated,
      },
      'push_notice_completed',
    );
    return outcome;
  }

  private async resolveTargets(
    target: PushNoticeTarget,
    projectId: string,
    environment: string,
  ): Promise<PushInstallationToken[]> {
    if (target.kind === 'installation') {
      const found = await this.installations.findActiveInstallation(
        target.installationId,
        projectId,
        environment,
      );
      if (!found) {
        throw new AppError(
          'installation_not_found',
          'La instalación push no existe o no está activa.',
          404,
        );
      }
      return [found];
    }

    if (target.kind === 'session') {
      const rows = await this.installations.findActiveForSession(
        target.sessionId,
        projectId,
        environment,
      );
      if (rows.length === 0) {
        throw new AppError(
          'installation_not_found',
          'La sesión no tiene una instalación push activa.',
          404,
        );
      }
      return rows;
    }

    return [{ installationId: '', fcmToken: target.token }];
  }
}
