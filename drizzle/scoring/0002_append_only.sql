CREATE FUNCTION forbid_change() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% rows are append-only, % is not allowed', TG_TABLE_NAME, TG_OP USING ERRCODE = '23000';
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER key_versions_append_only BEFORE UPDATE OR DELETE ON key_versions FOR EACH ROW EXECUTE FUNCTION forbid_change();
--> statement-breakpoint
CREATE TRIGGER key_shifts_append_only BEFORE UPDATE OR DELETE ON key_shifts FOR EACH ROW EXECUTE FUNCTION forbid_change();
--> statement-breakpoint
CREATE TRIGGER answer_keys_append_only BEFORE UPDATE OR DELETE ON answer_keys FOR EACH ROW EXECUTE FUNCTION forbid_change();
--> statement-breakpoint
CREATE TRIGGER scores_append_only BEFORE UPDATE OR DELETE ON scores FOR EACH ROW EXECUTE FUNCTION forbid_change();
--> statement-breakpoint
CREATE TRIGGER score_changes_append_only BEFORE UPDATE OR DELETE ON score_changes FOR EACH ROW EXECUTE FUNCTION forbid_change();
--> statement-breakpoint
CREATE TRIGGER normalisation_versions_append_only BEFORE UPDATE OR DELETE ON normalisation_versions FOR EACH ROW EXECUTE FUNCTION forbid_change();
--> statement-breakpoint
CREATE TRIGGER shift_stats_append_only BEFORE UPDATE OR DELETE ON shift_stats FOR EACH ROW EXECUTE FUNCTION forbid_change();
--> statement-breakpoint
CREATE TRIGGER normalised_scores_append_only BEFORE UPDATE OR DELETE ON normalised_scores FOR EACH ROW EXECUTE FUNCTION forbid_change();
