ALTER TABLE storage_directories ADD COLUMN is_cache INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
CREATE VIEW replica_status AS SELECT recording_id,
  CASE WHEN max(d.kind='zspace')=0 THEN 'local_only'
       WHEN max(d.kind='local')=0 THEN 'nas_only'
       ELSE 'synced' END status
  FROM recording_locations l JOIN storage_directories d ON d.id=l.directory_id
  WHERE l.state='present' GROUP BY recording_id;
--> statement-breakpoint
UPDATE recordings SET sync_status=coalesce((SELECT status FROM replica_status WHERE recording_id=recordings.id),'local_only');
--> statement-breakpoint
CREATE TRIGGER location_added AFTER INSERT ON recording_locations BEGIN
 UPDATE recordings SET sync_status=coalesce((SELECT status FROM replica_status WHERE recording_id=NEW.recording_id),'local_only') WHERE id=NEW.recording_id;
END;
--> statement-breakpoint
CREATE TRIGGER location_changed AFTER UPDATE OF recording_id,state ON recording_locations BEGIN
 UPDATE recordings SET sync_status=coalesce((SELECT status FROM replica_status WHERE recording_id=recordings.id),'local_only') WHERE id IN (OLD.recording_id,NEW.recording_id);
END;
--> statement-breakpoint
CREATE TRIGGER location_removed AFTER DELETE ON recording_locations BEGIN
 UPDATE recordings SET sync_status=coalesce((SELECT status FROM replica_status WHERE recording_id=OLD.recording_id),'local_only') WHERE id=OLD.recording_id;
END;
--> statement-breakpoint
CREATE TABLE eviction_journal (location_id INTEGER PRIMARY KEY, path TEXT NOT NULL, staged TEXT NOT NULL);
