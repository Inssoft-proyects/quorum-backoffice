import type pg from 'pg';
import { AppError } from '../lib/errors';
import type { PushRecipient } from '../services/push-notice-sink';

type Client = pg.Pool | pg.PoolClient;

export interface PushSession {
  id: string;
  canvas_user_id: number;
  device_id: number | null;
  expires_at: Date;
  device_authorized: boolean;
}

export class PgPushInstallationsRepo {
  constructor(private readonly pool: Client) {}

  async findActiveForCanvasUsers(canvasUserIds: number[], projectId: string, environment: string): Promise<PushRecipient[]> {
    if (canvasUserIds.length === 0) return [];
    const result = await this.pool.query<PushRecipient>(
      `SELECT p.installation_id AS "installationId", p.canvas_user_id::int AS "canvasUserId",
              p.fcm_token AS "fcmToken", p.platform, s.id AS "sessionId",
              s.device_id::int AS "deviceId", s.expires_at AS "sessionExpiresAt"
         FROM push_installations p
         JOIN sessions s ON s.id = p.session_id AND s.kind = 'student'
         JOIN dispositivos d ON d.id = p.device_id AND d.id = s.device_id
        WHERE p.canvas_user_id = ANY($1::bigint[])
          AND p.project_id = $2 AND p.environment = $3
          AND p.expires_at > now() AND s.expires_at > now()
          AND d.status = 'active' AND d.revoked_at IS NULL`,
      [canvasUserIds, projectId, environment],
    );
    return result.rows;
  }

  async findStudentSession(id: string): Promise<PushSession | null> {
    const result = await this.pool.query<PushSession>(
      `SELECT s.id, s.canvas_user_id, s.device_id, s.expires_at,
              (d.id IS NOT NULL AND d.status = 'active' AND d.revoked_at IS NULL) AS device_authorized
         FROM sessions s
         LEFT JOIN dispositivos d ON d.id = s.device_id
        WHERE s.id = $1 AND s.kind = 'student'`,
      [id],
    );
    return result.rows[0] ?? null;
  }

  async put(args: {
    installationId: string;
    projectId: string;
    environment: string;
    token: string;
    platform: 'android' | 'ios';
    sessionId: string;
  }): Promise<void> {
    const client = 'connect' in this.pool ? await this.pool.connect() : this.pool;
    const ownsClient = client !== this.pool;
    try {
      await client.query('BEGIN');
      // A project-wide lock and index enforce the contract across environments.
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [args.projectId]);
      await client.query(
        `DELETE FROM push_installations p
          WHERE p.project_id = $1
            AND (p.expires_at <= now() OR NOT EXISTS (
              SELECT 1 FROM sessions s
              JOIN dispositivos d ON d.id = s.device_id
               WHERE s.id = p.session_id AND s.kind = 'student'
                 AND s.expires_at > now() AND d.status = 'active' AND d.revoked_at IS NULL
            ))`,
        [args.projectId],
      );

      // Lock the session, then its device, while checking current authorization.
      // A concurrent revocation/deletion must wait until this transaction commits.
      const sessionResult = await client.query<PushSession>(
        `SELECT s.id, s.canvas_user_id, s.device_id, s.expires_at
           FROM sessions s
          WHERE s.id = $1 AND s.kind = 'student' AND s.expires_at > now()
          FOR UPDATE OF s`,
        [args.sessionId],
      );
      const session = sessionResult.rows[0];
      if (!session || session.expires_at.getTime() <= Date.now()) {
        await client.query('COMMIT');
        throw AppError.unauthorized('no active MFA session');
      }
      if (!session.device_id) {
        await client.query('COMMIT');
        throw AppError.forbidden('MFA session is not authorized for push');
      }
      const deviceResult = await client.query(
        `SELECT id FROM dispositivos
          WHERE id = $1 AND status = 'active' AND revoked_at IS NULL
          FOR UPDATE`,
        [session.device_id],
      );
      if (!deviceResult.rows[0]) {
        await client.query('COMMIT');
        throw AppError.forbidden('MFA session is not authorized for push');
      }
      if (session.expires_at.getTime() <= Date.now()) {
        await client.query('COMMIT');
        throw AppError.unauthorized('no active MFA session');
      }

      const ownerResult = await client.query<{ installation_id: string }>(
        `SELECT installation_id FROM push_installations
          WHERE project_id = $1 AND fcm_token = $2`,
        [args.projectId, args.token],
      );
      const owner = ownerResult.rows[0];
      if (owner && owner.installation_id !== args.installationId) {
        throw AppError.conflict('FCM token is already linked to another installation');
      }

      await client.query(
        `DELETE FROM push_installations
          WHERE project_id = $1 AND (installation_id = $2 OR fcm_token = $3)`,
        [args.projectId, args.installationId, args.token],
      );
      await client.query(
        `INSERT INTO push_installations
         (installation_id, project_id, environment, fcm_token, platform, canvas_user_id,
          device_id, session_id, expires_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,now())`,
        [args.installationId, args.projectId, args.environment, args.token, args.platform,
          session.canvas_user_id, session.device_id, session.id, session.expires_at],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      if (ownsClient) (client as pg.PoolClient).release();
    }
  }

  async deleteForSession(
    installationId: string,
    projectId: string,
    environment: string,
    sessionId: string,
  ): Promise<void> {
    await this.pool.query(
      `DELETE FROM push_installations
        WHERE installation_id = $1 AND project_id = $2
          AND environment = $3 AND session_id = $4`,
      [installationId, projectId, environment, sessionId],
    );
  }
}
