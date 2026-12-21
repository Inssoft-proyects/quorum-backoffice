import type pg from 'pg';
import {
  buildDeviceApprovedMessage,
  buildDeviceRejectedMessage,
  buildDeviceRevokedMessage,
  FcmClient,
  type DeviceRevokedReason,
  type PushMessage,
} from '../lib/fcm-client';

type Db = pg.Pool | pg.PoolClient;

export interface DeviceRevokedLogger {
  info?(obj: unknown, msg?: string): void;
  warn?(obj: unknown, msg?: string): void;
}

/** Minimal surface the device access push paths need; tests can substitute a fake. */
export interface DeviceRevokedPushLike {
  notify(deviceIds: number[], reason?: DeviceRevokedReason): Promise<void>;
  notifyApproved?(deviceIds: number[], requestId?: string, requestToken?: string | null): Promise<void>;
  notifyRejected?(requestToken: string | null | undefined, requestId: string): Promise<void>;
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
 * Immediate, best-effort device access pushes (revoked / approved) aimed only
 * at the mobile app installations linked to the affected `device_id`.
 *
 * It is intentionally separate from the scheduled class-notice pipeline
 * (`push_deliveries` is scoped to class occurrences): the tokens are looked up
 * by `device_id` while the device still has unexpired `push_installations`.
 * Any failure is logged and swallowed so a push problem never rolls back or
 * fails the revocation/approval that already committed.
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
    await this.deliver(
      deviceIds,
      buildDeviceRevokedMessage({ now: this.now(), reason }),
      'device_revoked_push',
    );
  }

  async notifyApproved(deviceIds: number[], requestId?: string, requestToken?: string | null): Promise<void> {
    await this.deliver(
      deviceIds,
      buildDeviceApprovedMessage({ now: this.now(), ...(requestId ? { requestId } : {}) }),
      'device_approved_push',
      requestToken ?? undefined,
    );
  }

  async notifyRejected(requestToken: string | null | undefined, requestId: string): Promise<void> {
    if (!requestToken) return;
    await this.deliver(
      [],
      buildDeviceRejectedMessage({ now: this.now(), requestId }),
      'device_rejected_push',
      requestToken,
    );
  }

  private async deliver(
    deviceIds: number[],
    message: PushMessage,
    logPrefix: 'device_revoked_push' | 'device_approved_push' | 'device_rejected_push',
    requestToken?: string,
  ): Promise<void> {
    const ids = Array.from(
      new Set(
        deviceIds
          .map((id) => (typeof id === 'number' ? id : Number(id)))
          .filter((id) => Number.isInteger(id) && id > 0),
      ),
    );
    if (ids.length === 0 && !requestToken) return;

    const projectId = this.projectId ?? process.env.FCM_PROJECT_ID;
    const environment = this.environment ?? process.env.FCM_ENVIRONMENT;
    if (!this.db || !projectId || !environment) {
      this.log?.warn?.({ devices: ids.length, request_token: Boolean(requestToken) }, `${logPrefix}_skipped_unconfigured`);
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
      let sent = 0;
      let invalid = 0;
      let failed = 0;
      const seenTokens = new Set<string>();
      const installations = result.rows.filter((installation) => {
        if (seenTokens.has(installation.fcm_token)) return false;
        seenTokens.add(installation.fcm_token);
        return true;
      });
      if (requestToken && !seenTokens.has(requestToken)) {
        installations.push({ installation_id: '', fcm_token: requestToken });
        seenTokens.add(requestToken);
      }
      for (const installation of installations) {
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
                  WHERE fcm_token = $1
                    AND project_id = $2
                    AND environment = $3`,
                [installation.fcm_token, projectId, environment],
              )
              .catch(() => undefined);
          } else {
            failed += 1;
            if (kind === 'configuration') {
              this.log?.warn?.({ reason: 'configuration' }, `${logPrefix}_send_skipped_unconfigured`);
            }
          }
        }
      }
      if (installations.length > 0) {
        this.log?.info?.(
          { devices: ids.length, installations: installations.length, sent, invalid, failed },
          `${logPrefix}_completed`,
        );
      }
    } catch (error) {
      this.log?.warn?.(
        { devices: ids.length, err: (error as Error)?.message },
        `${logPrefix}_failed`,
      );
    }
  }
}
