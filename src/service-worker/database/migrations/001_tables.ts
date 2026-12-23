export const COMMON_COLS = `created_at TEXT NOT NULL, updated_at TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0`;

export const tablesSql = `
CREATE TABLE IF NOT EXISTS workspace_meta (
  workspace_id TEXT PRIMARY KEY,
  schema_version INTEGER NOT NULL,
  data_revision INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  metric_version TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS subject (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  group_name TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
  ${COMMON_COLS}
);

CREATE TABLE IF NOT EXISTS class (
  id TEXT PRIMARY KEY,
  school_name TEXT NOT NULL,
  academic_year TEXT NOT NULL,
  grade TEXT NOT NULL,
  class_code TEXT NOT NULL,
  name TEXT NOT NULL,
  selection_group TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ARCHIVED')),
  ${COMMON_COLS},
  UNIQUE (school_name, academic_year, grade, class_code)
);

CREATE TABLE IF NOT EXISTS student (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  gender TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ARCHIVED','MERGED')),
  merged_into_id TEXT REFERENCES student(id),
  ${COMMON_COLS},
  CHECK ((status = 'MERGED' AND merged_into_id IS NOT NULL AND merged_into_id <> id) OR (status <> 'MERGED' AND merged_into_id IS NULL))
);

CREATE TABLE IF NOT EXISTS file_object (
  sha256 TEXT PRIMARY KEY,
  size_bytes INTEGER NOT NULL CHECK (size_bytes >= 0),
  mime TEXT NOT NULL,
  relative_path TEXT NOT NULL UNIQUE,
  retention_state TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (retention_state IN ('ACTIVE','ORPHANED')),
  ${COMMON_COLS}
);

CREATE TABLE IF NOT EXISTS exam (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  exam_date TEXT NOT NULL CHECK (exam_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  date_end TEXT,
  academic_term TEXT,
  exam_type TEXT NOT NULL DEFAULT 'EXAM',
  organizer TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('DRAFT','ACTIVE','ARCHIVED')),
  memo TEXT,
  ${COMMON_COLS}
);

CREATE TABLE IF NOT EXISTS student_identifier (
  id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL REFERENCES student(id),
  issuer TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('STUDENT_NO','CANDIDATE_NO','ADMISSION_NO','OTHER')),
  value_text TEXT NOT NULL,
  valid_from TEXT,
  valid_to TEXT,
  exam_id TEXT REFERENCES exam(id),
  verified INTEGER NOT NULL DEFAULT 0 CHECK (verified IN (0,1)),
  source_ref_id TEXT,
  ${COMMON_COLS}
);

CREATE TABLE IF NOT EXISTS class_membership (
  id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL REFERENCES student(id),
  class_id TEXT NOT NULL REFERENCES class(id),
  from_date TEXT NOT NULL,
  to_date TEXT,
  selection_group TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ENDED')),
  is_primary INTEGER NOT NULL DEFAULT 1 CHECK (is_primary IN (0,1)),
  source_ref_id TEXT,
  ${COMMON_COLS}
);

CREATE TABLE IF NOT EXISTS student_note (
  id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL REFERENCES student(id),
  kind TEXT NOT NULL DEFAULT 'GENERAL',
  text TEXT NOT NULL,
  author_label TEXT NOT NULL DEFAULT '教师',
  ${COMMON_COLS}
);

CREATE TABLE IF NOT EXISTS exam_subject (
  id TEXT PRIMARY KEY,
  exam_id TEXT NOT NULL REFERENCES exam(id),
  subject_code TEXT NOT NULL REFERENCES subject(code),
  max_raw_u INTEGER CHECK (max_raw_u IS NULL OR max_raw_u >= 0),
  paper_name TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ARCHIVED')),
  ${COMMON_COLS},
  UNIQUE (exam_id, subject_code),
  UNIQUE (id, exam_id)
);

CREATE TABLE IF NOT EXISTS exam_cohort (
  id TEXT PRIMARY KEY,
  exam_id TEXT NOT NULL REFERENCES exam(id),
  scope_type TEXT NOT NULL CHECK (scope_type IN ('CLASS','SCHOOL','DISTRICT','CITY','PROVINCE','OTHER')),
  scope_label TEXT NOT NULL,
  population_key TEXT NOT NULL,
  stream TEXT,
  selection_group TEXT,
  rank_policy TEXT NOT NULL DEFAULT 'STANDARD_COMPETITION',
  entity_ref TEXT,
  ${COMMON_COLS},
  UNIQUE (exam_id, scope_type, population_key)
);

CREATE TABLE IF NOT EXISTS participant (
  id TEXT PRIMARY KEY,
  exam_id TEXT NOT NULL REFERENCES exam(id),
  student_id TEXT NOT NULL REFERENCES student(id),
  historical_class_id TEXT REFERENCES class(id),
  class_label_snapshot TEXT,
  selection_group_snapshot TEXT,
  participation_state TEXT NOT NULL DEFAULT 'PARTICIPATING' CHECK (participation_state IN ('PARTICIPATING','ABSENT','NOT_SELECTED','UNKNOWN')),
  source_ref_id TEXT,
  ${COMMON_COLS},
  UNIQUE (exam_id, student_id),
  UNIQUE (id, exam_id)
);

CREATE TABLE IF NOT EXISTS import_rule (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  fingerprint_schema TEXT NOT NULL,
  rule_json TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  adapter_version TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  ${COMMON_COLS},
  UNIQUE (fingerprint_schema, version)
);

CREATE TABLE IF NOT EXISTS import_batch (
  id TEXT PRIMARY KEY,
  exam_id TEXT REFERENCES exam(id),
  kind TEXT NOT NULL CHECK (kind IN ('ROSTER','EXAM','MANUAL')),
  state TEXT NOT NULL CHECK (state IN ('DISCOVERING','PARSING','NEEDS_MAPPING','VALIDATING','NEEDS_RESOLUTION','READY','COMMITTING','COMMITTED','REVERTED','CANCELLED','FAILED')),
  job_fingerprint TEXT NOT NULL,
  base_revision INTEGER NOT NULL,
  commit_revision INTEGER,
  manifest_json TEXT NOT NULL DEFAULT '{}',
  rule_versions_json TEXT NOT NULL DEFAULT '{}',
  counts_json TEXT NOT NULL DEFAULT '{}',
  finished_at TEXT,
  reverted_by TEXT,
  ${COMMON_COLS}
);

CREATE TABLE IF NOT EXISTS import_file (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL REFERENCES import_batch(id),
  sha256 TEXT NOT NULL REFERENCES file_object(sha256),
  display_name TEXT NOT NULL,
  original_relpath TEXT NOT NULL,
  kind TEXT NOT NULL,
  sheet_summary TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'COMMITTED',
  ${COMMON_COLS},
  UNIQUE (batch_id, sha256, kind)
);

CREATE TABLE IF NOT EXISTS source_ref (
  id TEXT PRIMARY KEY,
  import_file_id TEXT REFERENCES import_file(id),
  sheet_name TEXT,
  cell_range TEXT,
  row_number INTEGER,
  column_label TEXT,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('DIRECT_CELL','RULE_DERIVED','MANUAL','COMPUTED')),
  locator_json TEXT NOT NULL DEFAULT '{}',
  description TEXT,
  ${COMMON_COLS}
);

CREATE TABLE IF NOT EXISTS source_ref_link (
  parent_ref_id TEXT NOT NULL REFERENCES source_ref(id),
  child_ref_id TEXT NOT NULL REFERENCES source_ref(id),
  relation TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT '',
  revision INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (parent_ref_id, child_ref_id, relation),
  CHECK (parent_ref_id <> child_ref_id)
);

CREATE TABLE IF NOT EXISTS change_set (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('IMPORT','MANUAL','PARTICIPANT_EDIT','UNDO','MERGE','MIGRATE','OTHER')),
  batch_id TEXT REFERENCES import_batch(id),
  base_revision INTEGER NOT NULL,
  commit_revision INTEGER NOT NULL UNIQUE,
  reason TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS change_item (
  id TEXT PRIMARY KEY,
  change_set_id TEXT NOT NULL REFERENCES change_set(id),
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  operation TEXT NOT NULL CHECK (operation IN ('INSERT','UPDATE','ARCHIVE')),
  before_json TEXT,
  after_json TEXT NOT NULL,
  before_revision INTEGER,
  after_revision INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS import_issue (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL REFERENCES import_batch(id),
  code TEXT NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('BLOCKER','WARNING','INFO')),
  source_ref_id TEXT REFERENCES source_ref(id),
  candidate_locator TEXT,
  message TEXT NOT NULL,
  resolution TEXT,
  resolved_at TEXT,
  ${COMMON_COLS}
);

CREATE TABLE IF NOT EXISTS score_metric (
  id TEXT PRIMARY KEY,
  exam_id TEXT NOT NULL REFERENCES exam(id),
  exam_subject_id TEXT,
  metric_code TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('SUBJECT','TOTAL','COMBINATION')),
  score_basis TEXT NOT NULL CHECK (score_basis IN ('RAW','ASSIGNED','SOURCE_COMPOSITE','CALCULATED_RAW','CALCULATED_ASSIGNED','OTHER')),
  max_u INTEGER CHECK (max_u IS NULL OR max_u > 0),
  definition_json TEXT NOT NULL DEFAULT '{}',
  display_name TEXT NOT NULL,
  ${COMMON_COLS},
  UNIQUE (exam_id, metric_code),
  FOREIGN KEY (exam_subject_id, exam_id) REFERENCES exam_subject(id, exam_id)
);

CREATE TABLE IF NOT EXISTS metric_population (
  id TEXT PRIMARY KEY,
  metric_id TEXT NOT NULL REFERENCES score_metric(id),
  cohort_id TEXT NOT NULL REFERENCES exam_cohort(id),
  valid_count INTEGER CHECK (valid_count IS NULL OR valid_count >= 0),
  count_basis TEXT NOT NULL CHECK (count_basis IN ('SOURCE','COMPUTED_COMPLETE','UNKNOWN')),
  source_ref_id TEXT,
  ${COMMON_COLS},
  UNIQUE (metric_id, cohort_id)
);

CREATE TABLE IF NOT EXISTS exam_attachment (
  id TEXT PRIMARY KEY,
  exam_id TEXT NOT NULL REFERENCES exam(id),
  exam_subject_id TEXT REFERENCES exam_subject(id),
  object_hash TEXT NOT NULL REFERENCES file_object(sha256),
  kind TEXT NOT NULL CHECK (kind IN ('PAPER','ANSWER','STATISTICS','OTHER')),
  source_ref_id TEXT,
  ${COMMON_COLS},
  FOREIGN KEY (exam_subject_id, exam_id) REFERENCES exam_subject(id, exam_id)
);

CREATE TABLE IF NOT EXISTS score_fact (
  id TEXT PRIMARY KEY,
  participant_id TEXT NOT NULL REFERENCES participant(id),
  metric_id TEXT NOT NULL REFERENCES score_metric(id),
  points_u INTEGER,
  value_status TEXT NOT NULL CHECK (value_status IN ('VALID','ABSENT','NOT_SELECTED','NOT_SCANNED','MISSING','PENDING')),
  quality TEXT NOT NULL DEFAULT 'UNVERIFIED' CHECK (quality IN ('VERIFIED','UNVERIFIED','CONFLICT')),
  source_ref_id TEXT NOT NULL REFERENCES source_ref(id),
  batch_id TEXT REFERENCES import_batch(id),
  origin TEXT NOT NULL DEFAULT 'IMPORTED' CHECK (origin IN ('IMPORTED','RECONSTRUCTED','MANUAL','COMPUTED')),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  ${COMMON_COLS},
  UNIQUE (participant_id, metric_id),
  CHECK ((value_status = 'VALID' AND points_u IS NOT NULL AND points_u >= 0) OR (value_status <> 'VALID' AND points_u IS NULL))
);

CREATE TABLE IF NOT EXISTS rank_fact (
  id TEXT PRIMARY KEY,
  score_fact_id TEXT NOT NULL REFERENCES score_fact(id),
  cohort_id TEXT NOT NULL REFERENCES exam_cohort(id),
  rank_value INTEGER,
  status TEXT NOT NULL CHECK (status IN ('VALID','MISSING','NOT_APPLICABLE')),
  origin TEXT NOT NULL DEFAULT 'SOURCE' CHECK (origin IN ('SOURCE','COMPUTED_COMPLETE')),
  source_ref_id TEXT NOT NULL REFERENCES source_ref(id),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  ${COMMON_COLS},
  UNIQUE (score_fact_id, cohort_id, origin),
  CHECK ((status = 'VALID' AND rank_value IS NOT NULL AND rank_value >= 1) OR (status <> 'VALID' AND rank_value IS NULL))
);

CREATE TABLE IF NOT EXISTS question (
  id TEXT PRIMARY KEY,
  exam_subject_id TEXT NOT NULL REFERENCES exam_subject(id),
  external_code TEXT NOT NULL,
  display_number TEXT NOT NULL,
  parent_id TEXT REFERENCES question(id),
  node_kind TEXT NOT NULL CHECK (node_kind IN ('LEAF','GROUP','PAPER_SUMMARY')),
  section_key TEXT,
  max_u INTEGER CHECK (max_u IS NULL OR max_u >= 0),
  count_in_total INTEGER NOT NULL DEFAULT 1 CHECK (count_in_total IN (0,1)),
  display_order INTEGER NOT NULL DEFAULT 0,
  source_ref_id TEXT REFERENCES source_ref(id),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  ${COMMON_COLS},
  UNIQUE (exam_subject_id, external_code)
);

CREATE TABLE IF NOT EXISTS question_score (
  id TEXT PRIMARY KEY,
  participant_id TEXT NOT NULL REFERENCES participant(id),
  question_id TEXT NOT NULL REFERENCES question(id),
  points_u INTEGER,
  status TEXT NOT NULL CHECK (status IN ('VALID','ABSENT','NOT_SELECTED','NOT_SCANNED','MISSING')),
  origin TEXT NOT NULL CHECK (origin IN ('IMPORTED','RECONSTRUCTED','MANUAL','COMPUTED')),
  quality TEXT NOT NULL DEFAULT 'UNVERIFIED' CHECK (quality IN ('VERIFIED','UNVERIFIED','CONFLICT')),
  source_ref_id TEXT NOT NULL REFERENCES source_ref(id),
  batch_id TEXT REFERENCES import_batch(id),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  ${COMMON_COLS},
  UNIQUE (participant_id, question_id),
  CHECK ((status = 'VALID' AND points_u IS NOT NULL AND points_u >= 0) OR (status <> 'VALID' AND points_u IS NULL))
);

CREATE TABLE IF NOT EXISTS question_reconcile (
  id TEXT PRIMARY KEY,
  participant_id TEXT NOT NULL REFERENCES participant(id),
  exam_subject_id TEXT NOT NULL REFERENCES exam_subject(id),
  leaf_sum_u INTEGER,
  official_raw_u INTEGER,
  delta_u INTEGER,
  state TEXT NOT NULL CHECK (state IN ('MATCH','MISMATCH','INCOMPLETE','UNCOMPARABLE')),
  revision INTEGER NOT NULL DEFAULT 0,
  method_version TEXT NOT NULL DEFAULT '1.0.0',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (participant_id, exam_subject_id)
);

CREATE TABLE IF NOT EXISTS participant_subject_state (
  participant_id TEXT NOT NULL REFERENCES participant(id),
  exam_subject_id TEXT NOT NULL REFERENCES exam_subject(id),
  status TEXT NOT NULL CHECK (status IN ('PRESENT','ABSENT','NOT_SELECTED','UNKNOWN')),
  source_ref_id TEXT REFERENCES source_ref(id),
  revision INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (participant_id, exam_subject_id)
);

CREATE TABLE IF NOT EXISTS tag (
  id TEXT PRIMARY KEY,
  subject_code TEXT NOT NULL REFERENCES subject(code),
  namespace TEXT NOT NULL CHECK (namespace IN ('QUESTION_TYPE','KNOWLEDGE','SKILL')),
  code TEXT NOT NULL,
  label TEXT NOT NULL,
  parent_id TEXT REFERENCES tag(id),
  taxonomy_version TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  ${COMMON_COLS},
  UNIQUE (subject_code, namespace, code, taxonomy_version)
);

CREATE TABLE IF NOT EXISTS question_tag (
  id TEXT PRIMARY KEY,
  question_id TEXT NOT NULL REFERENCES question(id),
  tag_id TEXT NOT NULL REFERENCES tag(id),
  role TEXT NOT NULL DEFAULT 'SECONDARY' CHECK (role IN ('PRIMARY','SECONDARY')),
  weight REAL,
  status TEXT NOT NULL DEFAULT 'CONFIRMED' CHECK (status IN ('PROPOSED','CONFIRMED','REJECTED')),
  origin TEXT NOT NULL DEFAULT 'MANUAL' CHECK (origin IN ('MANUAL','TEMPLATE','AI')),
  note TEXT,
  source_ref_id TEXT REFERENCES source_ref(id),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  ${COMMON_COLS},
  UNIQUE (question_id, tag_id)
);

CREATE TABLE IF NOT EXISTS question_template (
  id TEXT PRIMARY KEY,
  subject_code TEXT NOT NULL REFERENCES subject(code),
  name TEXT NOT NULL,
  version INTEGER NOT NULL CHECK (version >= 1),
  pattern_json TEXT NOT NULL,
  taxonomy_version TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  ${COMMON_COLS},
  UNIQUE (subject_code, name, version)
);

CREATE TABLE IF NOT EXISTS question_text (
  question_id TEXT PRIMARY KEY REFERENCES question(id),
  excerpt TEXT,
  answer_excerpt TEXT,
  source_attachment_id TEXT REFERENCES exam_attachment(id),
  locator TEXT,
  status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','CONFIRMED','ARCHIVED')),
  ${COMMON_COLS}
);

CREATE TABLE IF NOT EXISTS group_metric (
  id TEXT PRIMARY KEY,
  exam_id TEXT NOT NULL REFERENCES exam(id),
  metric_id TEXT REFERENCES score_metric(id),
  cohort_id TEXT NOT NULL REFERENCES exam_cohort(id),
  question_id TEXT REFERENCES question(id),
  metric_kind TEXT NOT NULL,
  value_num REAL,
  unit TEXT NOT NULL,
  valid_count INTEGER,
  threshold_json TEXT NOT NULL DEFAULT '',
  natural_key TEXT NOT NULL UNIQUE,
  source_ref_id TEXT REFERENCES source_ref(id),
  active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0,1)),
  ${COMMON_COLS}
);

CREATE TABLE IF NOT EXISTS followup (
  id TEXT PRIMARY KEY,
  student_id TEXT NOT NULL REFERENCES student(id),
  class_id TEXT REFERENCES class(id),
  exam_id TEXT REFERENCES exam(id),
  metric_ref TEXT NOT NULL,
  tag_id TEXT REFERENCES tag(id),
  reason TEXT NOT NULL,
  evidence_ref_json TEXT NOT NULL DEFAULT '[]',
  target_json TEXT NOT NULL DEFAULT '{}',
  owner_label TEXT NOT NULL DEFAULT '班主任',
  state TEXT NOT NULL DEFAULT 'OPEN' CHECK (state IN ('OPEN','REVIEW','RESOLVED','ARCHIVED')),
  ${COMMON_COLS}
);

CREATE TABLE IF NOT EXISTS followup_entry (
  id TEXT PRIMARY KEY,
  followup_id TEXT NOT NULL REFERENCES followup(id),
  entry_date TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('OBSERVATION','ACTION','REVIEW')),
  text TEXT NOT NULL,
  comparison_ref_json TEXT NOT NULL DEFAULT '{}',
  author_label TEXT NOT NULL DEFAULT '教师',
  ${COMMON_COLS}
);

CREATE TABLE IF NOT EXISTS app_setting (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS ai_session (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  context_json TEXT NOT NULL DEFAULT '{}',
  scope_mode TEXT NOT NULL DEFAULT 'FOLLOW_PAGE',
  retention_policy TEXT NOT NULL DEFAULT 'LOCAL_ONLY',
  revision INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS ai_message (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES ai_session(id),
  role TEXT NOT NULL CHECK (role IN ('USER','ASSISTANT','SYSTEM')),
  sanitized_content TEXT NOT NULL,
  local_content_nullable TEXT,
  request_id TEXT NOT NULL,
  context_snapshot_json TEXT NOT NULL DEFAULT '{}',
  data_revision INTEGER,
  status TEXT NOT NULL,
  evidence_ids_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS ai_evidence (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  session_id TEXT REFERENCES ai_session(id),
  data_revision INTEGER NOT NULL,
  metric_version TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  scope_json TEXT NOT NULL,
  query_result_json TEXT NOT NULL,
  source_ref_ids_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS ai_draft (
  id TEXT PRIMARY KEY,
  session_id TEXT REFERENCES ai_session(id),
  draft_kind TEXT NOT NULL CHECK (draft_kind IN ('REPORT','FOLLOWUP')),
  body TEXT NOT NULL,
  evidence_ids_json TEXT NOT NULL DEFAULT '[]',
  state TEXT NOT NULL CHECK (state IN ('DRAFT','CONFIRMED','ARCHIVED')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT '',
  revision INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS report_record (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  filter_json TEXT NOT NULL,
  data_revision INTEGER NOT NULL,
  metric_version TEXT NOT NULL,
  created_at TEXT NOT NULL,
  file_ref_nullable TEXT,
  status TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS schema_migration (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  checksum TEXT NOT NULL,
  applied_at TEXT NOT NULL
);
`;
