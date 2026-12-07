import type pg from 'pg';
import type { NoticeType } from '../lib/fcm-client';

type Db = pg.Pool | pg.PoolClient;
export interface DeliveryKey { environment: string; installationId: string; occurrenceId: string; noticeType: NoticeType; version: number }
export class PgPushDeliveriesRepo {
  constructor(private readonly db: Db) {}
  async beginDelivery(key: DeliveryKey): Promise<boolean> {
    const r = await this.db.query(`INSERT INTO push_deliveries(environment,installation_id,occurrence_id,notice_type,version,outcome) VALUES($1,$2,$3,$4,$5,'sending') ON CONFLICT DO NOTHING`, [key.environment,key.installationId,key.occurrenceId,key.noticeType,key.version]);
    return r.rowCount === 1;
  }
  async finishDelivery(key: DeliveryKey, outcome: string): Promise<void> {
    await this.db.query(`UPDATE push_deliveries SET outcome=$6,response_outcome=$6,completed_at=now() WHERE environment=$1 AND installation_id=$2 AND occurrence_id=$3 AND notice_type=$4 AND version=$5`, [key.environment,key.installationId,key.occurrenceId,key.noticeType,key.version,outcome]);
    if (outcome === 'invalid_token') await this.db.query('UPDATE push_installations SET expires_at=now() WHERE installation_id=$1 AND project_id=$2 AND environment=$3', [key.installationId, process.env.FCM_PROJECT_ID ?? '', key.environment]);
  }
}
