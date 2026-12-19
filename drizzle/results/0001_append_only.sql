CREATE FUNCTION forbid_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% rows are append-only, % is not allowed', TG_TABLE_NAME, TG_OP USING ERRCODE = '23000';
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE FUNCTION guard_result_revision() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'result_revisions rows are append-only, DELETE is not allowed' USING ERRCODE = '23000';
  END IF;
  IF NEW.revision IS DISTINCT FROM OLD.revision
     OR NEW.norm_version IS DISTINCT FROM OLD.norm_version
     OR NEW.publish_at IS DISTINCT FROM OLD.publish_at
     OR NEW.reason IS DISTINCT FROM OLD.reason
     OR NEW.created_by IS DISTINCT FROM OLD.created_by
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.candidates IS DISTINCT FROM OLD.candidates
     OR (OLD.announced_at IS NOT NULL AND NEW.announced_at IS DISTINCT FROM OLD.announced_at) THEN
    RAISE EXCEPTION 'result_revisions rows are append-only, only announced_at may be set once' USING ERRCODE = '23000';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER results_append_only BEFORE UPDATE OR DELETE ON results FOR EACH ROW EXECUTE FUNCTION forbid_change();
--> statement-breakpoint
CREATE TRIGGER staged_scores_append_only BEFORE UPDATE OR DELETE ON staged_scores FOR EACH ROW EXECUTE FUNCTION forbid_change();
--> statement-breakpoint
CREATE TRIGGER norm_versions_append_only BEFORE UPDATE OR DELETE ON norm_versions FOR EACH ROW EXECUTE FUNCTION forbid_change();
--> statement-breakpoint
CREATE TRIGGER result_revisions_guard BEFORE UPDATE OR DELETE ON result_revisions FOR EACH ROW EXECUTE FUNCTION guard_result_revision();
