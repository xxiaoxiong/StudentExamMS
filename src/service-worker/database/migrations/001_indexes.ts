export const indexesAndTriggersSql = `
CREATE INDEX IF NOT EXISTS idx_student_name ON student(display_name);
CREATE INDEX IF NOT EXISTS idx_student_status ON student(status, id);
CREATE INDEX IF NOT EXISTS idx_identifier_lookup ON student_identifier(issuer, kind, value_text, exam_id);
CREATE INDEX IF NOT EXISTS idx_identifier_student ON student_identifier(student_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_verified_identifier_slot ON student_identifier(issuer, kind, value_text, COALESCE(exam_id,''), COALESCE(valid_from,'')) WHERE verified = 1;
CREATE INDEX IF NOT EXISTS idx_membership_student_date ON class_membership(student_id, from_date, to_date);
CREATE INDEX IF NOT EXISTS idx_membership_class_date ON class_membership(class_id, from_date, status);
CREATE INDEX IF NOT EXISTS idx_exam_date ON exam(exam_date, id);
CREATE INDEX IF NOT EXISTS idx_exam_status ON exam(status, exam_date);
CREATE INDEX IF NOT EXISTS idx_participant_class ON participant(exam_id, historical_class_id, selection_group_snapshot);
CREATE INDEX IF NOT EXISTS idx_participant_student ON participant(student_id, exam_id);
CREATE INDEX IF NOT EXISTS idx_metric_exam_basis ON score_metric(exam_id, exam_subject_id, score_basis);
CREATE INDEX IF NOT EXISTS idx_score_metric_status ON score_fact(metric_id, active, value_status);
CREATE INDEX IF NOT EXISTS idx_score_participant ON score_fact(participant_id, active);
CREATE INDEX IF NOT EXISTS idx_rank_cohort_value ON rank_fact(cohort_id, status, rank_value);
CREATE INDEX IF NOT EXISTS idx_rank_score ON rank_fact(score_fact_id, active);
CREATE INDEX IF NOT EXISTS idx_question_exam_order ON question(exam_subject_id, display_order);
CREATE INDEX IF NOT EXISTS idx_question_parent ON question(parent_id);
CREATE INDEX IF NOT EXISTS idx_qscore_question ON question_score(question_id, status, active);
CREATE INDEX IF NOT EXISTS idx_qscore_participant ON question_score(participant_id, question_id);
CREATE INDEX IF NOT EXISTS idx_qtag_tag ON question_tag(tag_id, status, question_id);
CREATE INDEX IF NOT EXISTS idx_qtag_question ON question_tag(question_id, status);
CREATE INDEX IF NOT EXISTS idx_tag_parent ON tag(parent_id, namespace);
CREATE INDEX IF NOT EXISTS idx_followup_student ON followup(student_id, state);
CREATE INDEX IF NOT EXISTS idx_followup_class ON followup(class_id, state);
CREATE INDEX IF NOT EXISTS idx_change_item_entity ON change_item(entity_type, entity_id, after_revision);
CREATE INDEX IF NOT EXISTS idx_change_item_set ON change_item(change_set_id);
CREATE INDEX IF NOT EXISTS idx_change_set_batch ON change_set(batch_id);
CREATE INDEX IF NOT EXISTS idx_import_file_batch ON import_file(batch_id);
CREATE INDEX IF NOT EXISTS idx_import_batch_fp ON import_batch(job_fingerprint);
CREATE INDEX IF NOT EXISTS idx_import_batch_exam ON import_batch(exam_id, state);
CREATE INDEX IF NOT EXISTS idx_source_ref_file ON source_ref(import_file_id);
CREATE INDEX IF NOT EXISTS idx_source_ref_cell ON source_ref(sheet_name, row_number);
CREATE INDEX IF NOT EXISTS idx_group_metric_cohort ON group_metric(cohort_id, metric_kind, active);

CREATE TRIGGER IF NOT EXISTS trg_student_merge_target_ai
BEFORE INSERT ON student WHEN NEW.merged_into_id IS NOT NULL
BEGIN
  SELECT CASE WHEN NEW.merged_into_id = NEW.id OR (SELECT status FROM student WHERE id = NEW.merged_into_id) <> 'ACTIVE'
    THEN RAISE(ABORT, 'invalid_merge_target') END;
END;

CREATE TRIGGER IF NOT EXISTS trg_student_merge_target_au
BEFORE UPDATE ON student WHEN NEW.merged_into_id IS NOT NULL
BEGIN
  SELECT CASE WHEN NEW.merged_into_id = NEW.id OR (SELECT status FROM student WHERE id = NEW.merged_into_id) <> 'ACTIVE'
    THEN RAISE(ABORT, 'invalid_merge_target') END;
END;

CREATE TRIGGER IF NOT EXISTS trg_score_fact_consistency_ai
BEFORE INSERT ON score_fact
BEGIN
  SELECT CASE WHEN (SELECT exam_id FROM participant WHERE id = NEW.participant_id) <> (SELECT exam_id FROM score_metric WHERE id = NEW.metric_id)
    THEN RAISE(ABORT, 'cross_exam_score_fact') END;
  SELECT CASE WHEN NEW.value_status = 'VALID' AND NEW.points_u IS NOT NULL
    AND (SELECT max_u FROM score_metric WHERE id = NEW.metric_id) IS NOT NULL
    AND NEW.points_u > (SELECT max_u FROM score_metric WHERE id = NEW.metric_id)
    THEN RAISE(ABORT, 'score_exceeds_max') END;
END;

CREATE TRIGGER IF NOT EXISTS trg_score_fact_consistency_au
BEFORE UPDATE ON score_fact
BEGIN
  SELECT CASE WHEN (SELECT exam_id FROM participant WHERE id = NEW.participant_id) <> (SELECT exam_id FROM score_metric WHERE id = NEW.metric_id)
    THEN RAISE(ABORT, 'cross_exam_score_fact') END;
  SELECT CASE WHEN NEW.value_status = 'VALID' AND NEW.points_u IS NOT NULL
    AND (SELECT max_u FROM score_metric WHERE id = NEW.metric_id) IS NOT NULL
    AND NEW.points_u > (SELECT max_u FROM score_metric WHERE id = NEW.metric_id)
    THEN RAISE(ABORT, 'score_exceeds_max') END;
END;

CREATE TRIGGER IF NOT EXISTS trg_rank_fact_exam_ai
BEFORE INSERT ON rank_fact
BEGIN
  SELECT CASE WHEN (SELECT p.exam_id FROM score_fact sf JOIN participant p ON p.id = sf.participant_id WHERE sf.id = NEW.score_fact_id)
    <> (SELECT exam_id FROM exam_cohort WHERE id = NEW.cohort_id)
    THEN RAISE(ABORT, 'cross_exam_rank_fact') END;
END;

CREATE TRIGGER IF NOT EXISTS trg_rank_fact_exam_au
BEFORE UPDATE ON rank_fact
BEGIN
  SELECT CASE WHEN (SELECT p.exam_id FROM score_fact sf JOIN participant p ON p.id = sf.participant_id WHERE sf.id = NEW.score_fact_id)
    <> (SELECT exam_id FROM exam_cohort WHERE id = NEW.cohort_id)
    THEN RAISE(ABORT, 'cross_exam_rank_fact') END;
END;

CREATE TRIGGER IF NOT EXISTS trg_metric_pop_exam
BEFORE INSERT ON metric_population
BEGIN
  SELECT CASE WHEN (SELECT exam_id FROM score_metric WHERE id = NEW.metric_id) <> (SELECT exam_id FROM exam_cohort WHERE id = NEW.cohort_id)
    THEN RAISE(ABORT, 'cross_exam_metric_population') END;
END;

CREATE TRIGGER IF NOT EXISTS trg_question_parent_same_subject_ai
BEFORE INSERT ON question WHEN NEW.parent_id IS NOT NULL
BEGIN
  SELECT CASE WHEN NEW.parent_id = NEW.id OR (SELECT exam_subject_id FROM question WHERE id = NEW.parent_id) <> NEW.exam_subject_id
    THEN RAISE(ABORT, 'cross_exam_or_self_question_parent') END;
END;

CREATE TRIGGER IF NOT EXISTS trg_question_parent_same_subject_au
BEFORE UPDATE ON question WHEN NEW.parent_id IS NOT NULL
BEGIN
  SELECT CASE WHEN NEW.parent_id = NEW.id OR (SELECT exam_subject_id FROM question WHERE id = NEW.parent_id) <> NEW.exam_subject_id
    THEN RAISE(ABORT, 'cross_exam_or_self_question_parent') END;
END;

CREATE TRIGGER IF NOT EXISTS trg_qscore_consistency_ai
BEFORE INSERT ON question_score
BEGIN
  SELECT CASE WHEN (SELECT exam_id FROM participant WHERE id = NEW.participant_id)
    <> (SELECT es.exam_id FROM question q JOIN exam_subject es ON es.id = q.exam_subject_id WHERE q.id = NEW.question_id)
    THEN RAISE(ABORT, 'cross_exam_question_score') END;
  SELECT CASE WHEN NEW.status = 'VALID' AND NEW.points_u IS NOT NULL
    AND (SELECT max_u FROM question WHERE id = NEW.question_id) IS NOT NULL
    AND NEW.points_u > (SELECT max_u FROM question WHERE id = NEW.question_id)
    THEN RAISE(ABORT, 'question_score_exceeds_max') END;
END;

CREATE TRIGGER IF NOT EXISTS trg_qscore_consistency_au
BEFORE UPDATE ON question_score
BEGIN
  SELECT CASE WHEN (SELECT exam_id FROM participant WHERE id = NEW.participant_id)
    <> (SELECT es.exam_id FROM question q JOIN exam_subject es ON es.id = q.exam_subject_id WHERE q.id = NEW.question_id)
    THEN RAISE(ABORT, 'cross_exam_question_score') END;
  SELECT CASE WHEN NEW.status = 'VALID' AND NEW.points_u IS NOT NULL
    AND (SELECT max_u FROM question WHERE id = NEW.question_id) IS NOT NULL
    AND NEW.points_u > (SELECT max_u FROM question WHERE id = NEW.question_id)
    THEN RAISE(ABORT, 'question_score_exceeds_max') END;
END;

CREATE TRIGGER IF NOT EXISTS trg_participant_subject_exam
BEFORE INSERT ON participant_subject_state
BEGIN
  SELECT CASE WHEN (SELECT exam_id FROM participant WHERE id = NEW.participant_id)
    <> (SELECT exam_id FROM exam_subject WHERE id = NEW.exam_subject_id)
    THEN RAISE(ABORT, 'cross_exam_subject_state') END;
END;

CREATE TRIGGER IF NOT EXISTS trg_reconcile_exam
BEFORE INSERT ON question_reconcile
BEGIN
  SELECT CASE WHEN (SELECT exam_id FROM participant WHERE id = NEW.participant_id)
    <> (SELECT exam_id FROM exam_subject WHERE id = NEW.exam_subject_id)
    THEN RAISE(ABORT, 'cross_exam_reconcile') END;
END;

CREATE TRIGGER IF NOT EXISTS trg_tag_parent_scope
BEFORE INSERT ON tag WHEN NEW.parent_id IS NOT NULL
BEGIN
  SELECT CASE WHEN NEW.parent_id = NEW.id
    OR (SELECT subject_code FROM tag WHERE id = NEW.parent_id) <> NEW.subject_code
    OR (SELECT namespace FROM tag WHERE id = NEW.parent_id) <> NEW.namespace
    OR (SELECT taxonomy_version FROM tag WHERE id = NEW.parent_id) <> NEW.taxonomy_version
    THEN RAISE(ABORT, 'invalid_tag_parent') END;
END;

CREATE TRIGGER IF NOT EXISTS trg_question_tag_subject_ai
BEFORE INSERT ON question_tag
BEGIN
  SELECT CASE WHEN (SELECT es.subject_code FROM question q JOIN exam_subject es ON es.id = q.exam_subject_id WHERE q.id = NEW.question_id)
    <> (SELECT subject_code FROM tag WHERE id = NEW.tag_id)
    THEN RAISE(ABORT, 'cross_subject_tag') END;
  SELECT CASE WHEN NEW.status = 'CONFIRMED' AND NEW.role = 'PRIMARY'
    AND (SELECT namespace FROM tag WHERE id = NEW.tag_id) = 'QUESTION_TYPE'
    AND EXISTS (
      SELECT 1 FROM question_tag qt JOIN tag t ON t.id = qt.tag_id
      WHERE qt.question_id = NEW.question_id AND qt.active = 1 AND qt.status = 'CONFIRMED' AND qt.role = 'PRIMARY'
        AND t.namespace = 'QUESTION_TYPE' AND qt.id <> NEW.id
    ) THEN RAISE(ABORT, 'duplicate_primary_question_type') END;
END;

CREATE TRIGGER IF NOT EXISTS trg_question_tag_subject_au
BEFORE UPDATE ON question_tag
BEGIN
  SELECT CASE WHEN (SELECT es.subject_code FROM question q JOIN exam_subject es ON es.id = q.exam_subject_id WHERE q.id = NEW.question_id)
    <> (SELECT subject_code FROM tag WHERE id = NEW.tag_id)
    THEN RAISE(ABORT, 'cross_subject_tag') END;
  SELECT CASE WHEN NEW.status = 'CONFIRMED' AND NEW.role = 'PRIMARY'
    AND (SELECT namespace FROM tag WHERE id = NEW.tag_id) = 'QUESTION_TYPE'
    AND EXISTS (
      SELECT 1 FROM question_tag qt JOIN tag t ON t.id = qt.tag_id
      WHERE qt.question_id = NEW.question_id AND qt.active = 1 AND qt.status = 'CONFIRMED' AND qt.role = 'PRIMARY'
        AND t.namespace = 'QUESTION_TYPE' AND qt.id <> NEW.id
    ) THEN RAISE(ABORT, 'duplicate_primary_question_type') END;
END;

CREATE TRIGGER IF NOT EXISTS trg_source_ref_link_acyclic_direct
BEFORE INSERT ON source_ref_link
BEGIN
  SELECT CASE WHEN EXISTS (
    SELECT 1 FROM source_ref_link WHERE parent_ref_id = NEW.child_ref_id AND child_ref_id = NEW.parent_ref_id
  ) THEN RAISE(ABORT, 'cyclic_source_link') END;
END;
`;
