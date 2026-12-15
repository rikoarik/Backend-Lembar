-- Deploy before the API. No index needed: lookups use the unique share token.
-- Roll back the app first and retain this nullable column to preserve bindings.
ALTER TABLE share_links ADD COLUMN IF NOT EXISTS assessment_version_id uuid
  REFERENCES assessment_versions(id) ON DELETE RESTRICT;
--> statement-breakpoint
-- Preserve only unambiguous legacy links. Do not silently change the key for
-- submissions in progress. A teacher must reissue a link if the exam changed.
UPDATE share_links AS s
SET assessment_version_id = v.id
FROM assessment_versions AS v
JOIN assessment_finalization AS f ON f.assessment_version_id = v.id AND f.workspace_id = v.workspace_id
WHERE s.assessment_version_id IS NULL AND s.workspace_id = v.workspace_id::text
  AND s.assessment_id = v.assessment_id::text AND f.finalized_at <= s.created_at
  AND s.revoked_at IS NULL AND s.expires_at > now()
  AND NOT EXISTS (
    SELECT 1 FROM assessment_versions other
    WHERE other.assessment_id = v.assessment_id AND other.id <> v.id
  )
  AND NOT EXISTS (
    SELECT 1 FROM
      (SELECT id, blueprint_sequence, question_type, stem, options, answer
       FROM generated_questions WHERE workspace_id = v.workspace_id::text AND assessment_version_id = v.id::text) g
    FULL JOIN
      (SELECT original_question_id AS id, blueprint_sequence, question_type, stem, options, answer
       FROM reviewed_questions WHERE workspace_id = v.workspace_id AND assessment_version_id = v.id AND status = 'accepted') r
    USING (id, blueprint_sequence, question_type, stem, options, answer)
    WHERE g.id IS NULL OR r.id IS NULL
  );
