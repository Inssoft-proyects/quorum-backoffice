import type pg from 'pg';
import {
  buildDeviceRevokedMessage,
  FcmClient,
  type DeviceRevokedReason,
} from '../lib/fcm-client';

type Db = pg.Pool | pg.PoolClient;

export interface DeviceRevokedLogger {
  info?(obj: unknown, msg?: string): void;
  warn?(obj: unknown, msg?: string): void;
}

/** Minimal surface the revocation paths need; tests can substitute a fake. */
export interface DeviceRevokedPushLike {
  notify(deviceIds: number[], reason?: DeviceRevokedReason): Promise<void>;
}

export interface DeviceRevokedPushDeps {
  db?: Db;
  fcm?: Pick<FcmClient, 'send'>;
  projectId?: string;
  environment?: string;
  log?: DeviceRevokedLogger;
  now?: () => Date;
}

interface InstallationRow {
  installation_id: string;
  fcm_token: string;
}

/**
 * Immediate, best-effort push telling a device that its access was revoked
 * because the marbete was reassigned to another device.
 *
 * It is intentionally separate from the scheduled class-notice pipeline
 * (`push_deliveries` is scoped to class occurrences): the token is looked up
 * by `device_id` while the revoked device still has an unexpired installation.
 * Any failure is logged and swallowed so a push problem never rolls back or
 * fails the revocation that already committed.
 */
export class DeviceRevokedPushService implements DeviceRevokedPushLike {
  private readonly db?: Db;
  private readonly fcm: Pick<FcmClient, 'send'>;
  private readonly projectId?: string;
  private readonly environment?: string;
  private readonly log?: DeviceRevokedLogger;
  private readonly now: () => Date;

  constructor(deps: DeviceRevokedPushDeps = {}) {
    this.db = deps.db;
    this.fcm = deps.fcm ?? new FcmClient();
    this.projectId = deps.projectId;
    this.environment = deps.environment;
    this.log = deps.log;
    this.now = deps.now ?? (() => new Date());
  }

  async notify(
    deviceIds: number[],
    reason: DeviceRevokedReason = 'marbete_reasignado',
  ): Promise<void> {
    const ids = Array.from(
      new Set(deviceIds.filter((id) => Number.isInteger(id) && id > 0)),
    );
    if (ids.length === 0) return;

    const projectId = this.projectId ?? process.env.FCM_PROJECT_ID;
    const environment = this.environment ?? process.env.FCM_ENVIRONMENT;
    if (!this.db || !projectId || !environment) {
      this.log?.warn?.(
        { devices: ids.length },
        'device_revoked_push_skipped_unconfigured',
      );
      return;
    }

    try {
      const result = await this.db.query<InstallationRow>(
        `SELECT installation_id, fcm_token
           FROM push_installations
          WHERE device_id = ANY($1::bigint[])
            AND project_id = $2
            AND environment = $3
            AND expires_at > now()
          ORDER BY installation_id`,
        [ids, projectId, environment],
      );
      const message = buildDeviceRevokedMessage({ now: this.now(), reason });
      let sent = 0;
      let invalid = 0;
      let failed = 0;
      for (const installation of result.rows) {
        try {
          await this.fcm.send({
            projectId,
            token: installation.fcm_token,
            message,
          });
          sent += 1;
        } catch (error) {
          const kind = (error as { kind?: string }).kind;
          if (kind === 'invalid_token') {
            invalid += 1;
            await this.db
              .query(
                `UPDATE push_installations
                    SET expires_at = now()
                  WHERE installation_id = $1
                    AND project_id = $2
                    AND environment = $3`,
                [installation.installation_id, projectId, environment],
              )
              .catch(() => undefined);
          } else {
            failed += 1;
          }
        }
      }
      if (result.rows.length > 0) {
        this.log?.info?.(
          { devices: ids.length, installations: result.rows.length, sent, invalid, failed },
          'device_revoked_push_completed',
        );
      }
    } catch (error) {
      this.log?.warn?.(
        { devices: ids.length, err: (error as Error)?.message },
        'device_revoked_push_failed',
      );
    }
  }
}
