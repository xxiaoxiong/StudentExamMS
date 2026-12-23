import crypto from 'node:crypto';
import { tablesSql } from './001_tables';
import { indexesAndTriggersSql } from './001_indexes';
import { migration002Sql } from './002_curriculum';

export interface MigrationDef {
  version: number;
  name: string;
  sql: string;
  checksum: string;
}

function def(version: number, name: string, sql: string): MigrationDef {
  return { version, name, sql, checksum: crypto.createHash('sha256').update(sql).digest('hex') };
}

export const LATEST_SCHEMA_VERSION = 2;
export const METRIC_VERSION = '1.0.0';

export const MIGRATIONS: MigrationDef[] = [
  def(1, 'initial_core_42_tables', `${tablesSql}\n${indexesAndTriggersSql}`),
  def(2, 'curriculum_and_query_indexes', migration002Sql)
];
