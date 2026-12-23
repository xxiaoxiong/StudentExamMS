import crypto from 'node:crypto';
import { stableStringify } from '../../service-worker/database/revision';

export function computeFormatFingerprint(input: {
  headerPaths: string[][];
  headerLevels: number;
  regionPurpose: string;
  keyFieldTypes?: string[];
  adapterId: string;
  adapterVersion: string;
}): string {
  const normalizedHeaders = input.headerPaths
    .map((p) => p.map((s) => String(s || '').replace(/\s+/g, ' ').trim()).filter(Boolean).join(' / '))
    .filter(Boolean)
    .sort();
  const payload = {
    h: normalizedHeaders,
    l: input.headerLevels,
    p: input.regionPurpose,
    t: [...(input.keyFieldTypes || [])].sort(),
    a: input.adapterId,
    v: input.adapterVersion
  };
  return crypto.createHash('sha256').update(stableStringify(payload)).digest('hex');
}

export function computeJobFingerprint(input: {
  targetExamId?: string | null;
  targetClassId?: string | null;
  fileHashes: string[];
  ruleVersions: Array<{ id?: string | null; version: number }>;
  decisionsHash: string;
}): string {
  const payload = {
    examId: input.targetExamId || null,
    classId: input.targetClassId || null,
    hashes: [...input.fileHashes].sort(),
    rules: [...input.ruleVersions].map((r) => ({ id: r.id || null, version: r.version })).sort((a, b) => String(a.id).localeCompare(String(b.id))),
    decisions: input.decisionsHash
  };
  return crypto.createHash('sha256').update(stableStringify(payload)).digest('hex');
}

export function sha256HexNode(input: Buffer | string): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}
