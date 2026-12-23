export const migration002Sql = `
CREATE TABLE IF NOT EXISTS curriculum_package (
  id TEXT PRIMARY KEY,
  subject_code TEXT NOT NULL REFERENCES subject(code),
  namespace TEXT NOT NULL CHECK (namespace IN ('KNOWLEDGE','SKILL')),
  curriculum TEXT NOT NULL DEFAULT '',
  textbook_version TEXT NOT NULL DEFAULT '',
  version TEXT NOT NULL,
  source_label TEXT NOT NULL,
  tree_json TEXT NOT NULL,
  preview_hash TEXT,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  UNIQUE (subject_code, namespace, version)
);

CREATE INDEX IF NOT EXISTS idx_curriculum_subject ON curriculum_package(subject_code, namespace, active);
CREATE INDEX IF NOT EXISTS idx_ai_evidence_run ON ai_evidence(run_id);
CREATE INDEX IF NOT EXISTS idx_ai_evidence_session ON ai_evidence(session_id);
CREATE INDEX IF NOT EXISTS idx_ai_message_session ON ai_message(session_id, created_at);
CREATE INDEX IF NOT EXISTS idx_attachment_exam ON exam_attachment(exam_id, exam_subject_id);
CREATE INDEX IF NOT EXISTS idx_group_metric_question ON group_metric(question_id, metric_kind, active);
CREATE INDEX IF NOT EXISTS idx_report_created ON report_record(created_at, id);
`;
