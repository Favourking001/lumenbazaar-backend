-- Privileged mutations now carry a stable reason code (stored in "reason")
-- plus an optional bounded, redacted note. Existing rows keep a NULL note.
ALTER TABLE "PrivilegedMutationAudit" ADD COLUMN "reasonNote" VARCHAR(500);

-- Defense in depth: the application validates both bounds before insert.
ALTER TABLE "PrivilegedMutationAudit"
  ADD CONSTRAINT "PrivilegedMutationAudit_reason_length_check"
  CHECK (char_length("reason") BETWEEN 1 AND 64);
ALTER TABLE "PrivilegedMutationAudit"
  ADD CONSTRAINT "PrivilegedMutationAudit_reason_note_length_check"
  CHECK ("reasonNote" IS NULL OR char_length("reasonNote") <= 500);
