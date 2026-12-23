export function formatPoints(pointsU: number | null | undefined): string {
  if (pointsU === null || pointsU === undefined || Number.isNaN(pointsU)) return '—';
  return (pointsU / 10000).toFixed(4).replace(/\.?0+$/, '') || '0';
}

export function formatNum(v: unknown, digits = 2): string {
  if (v === null || v === undefined || v === '' || (typeof v === 'number' && !Number.isFinite(v))) return '—';
  if (typeof v === 'number') return v.toFixed(digits).replace(/\.?0+$/, '');
  return String(v);
}

export function formatPct(v: number | null | undefined, digits = 1): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '—';
  return `${v.toFixed(digits)}%`;
}

export function statusLabel(s: string | null | undefined): string {
  if (!s) return '—';
  const map: Record<string, string> = {
    VALID: '有效', ABSENT: '缺考', NOT_SELECTED: '未选考', NOT_SCANNED: '未扫描', MISSING: '缺失', PENDING: '待补',
    VERIFIED: '已核对', UNVERIFIED: '待核对', CONFLICT: '冲突',
    IMPROVE: '进步 ↑', DECLINE: '退步 ↓', FLAT: '持平 —', UNKNOWN: '不可判定',
    COMPARABLE: '可比', CAUTION: '谨慎参考', NOT_COMPARABLE: '不可比', INSUFFICIENT: '样本不足',
    ACTIVE: '正常', ARCHIVED: '已归档', MERGED: '已合并', DRAFT: '草稿',
    MATCH: '一致', MISMATCH: '不一致', INCOMPLETE: '不完整', UNCOMPARABLE: '不可核对',
    COMPLETE: '完整', PARTIAL: '部分', FAILED: '失败', CANCELLED: '已取消', COMMITTED: '已提交', REVERTED: '已撤回',
    OPEN: '跟进中', REVIEW: '待复查', RESOLVED: '已结束', CONFIRMED: '已确认', PROPOSED: '待确认', REJECTED: '已拒绝'
  };
  return map[s] || s;
}

export function basisLabel(b: string | null | undefined): string {
  if (!b) return '未标注';
  const map: Record<string, string> = {
    RAW: '原始分', ASSIGNED: '赋分', SOURCE_COMPOSITE: '来源总分', OTHER: '口径待确认',
    CALCULATED_RAW: '计算原始分', CALCULATED_ASSIGNED: '计算赋分'
  };
  return map[b] || b;
}

export function scopeLabel(s: string | null | undefined): string {
  if (!s) return '未指定范围';
  const map: Record<string, string> = { CLASS: '班级', SCHOOL: '学校', DISTRICT: '区县', CITY: '市', PROVINCE: '省', OTHER: '其他范围' };
  return map[s] || s;
}

export function directionLabel(d: string | null | undefined, unit?: string): string {
  if (d === 'IMPROVE') return unit === 'rank' ? '进步 ↑' : '提升 ↑';
  if (d === 'DECLINE') return unit === 'rank' ? '退步 ↓' : '下降 ↓';
  if (d === 'FLAT') return '持平 —';
  return '不可判定';
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function friendlyError(err: unknown): string {
  if (!err) return '未知错误';
  const e = err as { message?: string; code?: string };
  return e.message || String(err);
}
