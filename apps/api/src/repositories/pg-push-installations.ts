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

export interface PushInstallationToken {
  installationId: string;
  fcmToken: string;
}

export class PgPushInstallationsRepo {
  constructor(private readonly pool: Client) {}

  /**
   * Active, unexpired installation of this project/environment, addressed by
   * its opaque installation id (immediate notice, bearer path).
   */
  async findActiveInstallation(
    installationId: string,
    projectId: string,
    environment: string,
  ): Promise<PushInstallationToken | null> {
    const result = await this.pool.query<PushInstallationToken>(
      `SELECT installation_id AS "installationId", fcm_token AS "fcmToken"
         FROM push_installations
        WHERE installation_id = $1 AND project_id = $2 AND environment = $3
          AND expires_at > now()`,
      [installationId, projectId, environment],
    );
    return result.rows[0] ?? null;
  }

  /**
   * Active, unexpired installations bound to one MFA session (immediate
   * notice, signed-user cookie path).
   */
  async findActiveForSession(
    sessionId: string,
    projectId: string,
    environment: string,
  ): Promise<PushInstallationToken[]> {
    const result = await this.pool.query<PushInstallationToken>(
      `SELECT installation_id AS "installationId", fcm_token AS "fcmToken"
         FROM push_installations
        WHERE session_id = $1 AND project_id = $2 AND environment = $3
          AND expires_at > now()
        ORDER BY installation_id`,
      [sessionId, projectId, environment],
    );
    return result.rows;
  }

  /** Deactivate every row of this project/environment holding the token. */
  async expireByToken(
    projectId: string,
    environment: string,
    fcmToken: string,
  ): Promise<void> {
    await this.pool.query(
      `UPDATE push_installations
          SET expires_at = now()
        WHERE project_id = $1 AND environment = $2 AND fcm_token = $3`,
      [projectId, environment, fcmToken],
    );
  }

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
      `SELECT s.id, s.canvas_user_id::int, s.device_id, s.expires_at,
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
        `SELECT s.id, s.canvas_user_id::int, s.device_id, s.expires_at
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

      const ownerResult = await client.query<{ installation_id: string; canvas_user_id: number }>(
        `SELECT installation_id, canvas_user_id::int FROM push_installations
          WHERE project_id = $1 AND fcm_token = $2`,
        [args.projectId, args.token],
      );
      const owner = ownerResult.rows[0];
      // The owner is compared by student, not by installation: a reinstall gives the
      // student a new installation id for the same token and must be able to claim it
      // again, while a token held by somebody else is never taken over.
      if (owner && owner.canvas_user_id !== session.canvas_user_id) {
        throw AppError.conflict('FCM token is already linked to another student');
      }

      // The installation id is the primary key of the link, so it must be free for this
      // student as well. Without this check a student presenting somebody else's
      // installation id with a different token would reach the insert and fail with a
      // raw unique violation instead of a domain error.
      const installationOwner = await client.query<{ canvas_user_id: number }>(
        `SELECT canvas_user_id::int FROM push_installations
          WHERE project_id = $1 AND installation_id = $2`,
        [args.projectId, args.installationId],
      );
      const held = installationOwner.rows[0];
      if (held && held.canvas_user_id !== session.canvas_user_id) {
        throw AppError.conflict('installation id is already linked to another student');
      }

      await client.query(
        `DELETE FROM push_installations
          WHERE project_id = $1 AND canvas_user_id = $4
            AND (installation_id = $2 OR fcm_token = $3)`,
        [args.projectId, args.installationId, args.token, session.canvas_user_id],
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
      // A concurrent writer can win the race between the ownership checks and the
      // insert. The unique violation is a domain conflict, not an internal fault, so
      // it must not surface as a generic 500.
      if ((error as { code?: string }).code === '23505') {
        throw AppError.conflict('push installation is already linked');
      }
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
