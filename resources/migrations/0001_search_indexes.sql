CREATE VIRTUAL TABLE transcript_segments_fts USING fts5(tokens, tokenize='unicode61');
--> statement-breakpoint
CREATE TRIGGER segments_fts_insert AFTER INSERT ON transcript_segments BEGIN
  INSERT INTO transcript_segments_fts(rowid, tokens)
  VALUES (new.id, lcut_tokens(coalesce(new.edited_text, new.text)));
END;
--> statement-breakpoint
CREATE TRIGGER segments_fts_update AFTER UPDATE OF text, edited_text ON transcript_segments BEGIN
  UPDATE transcript_segments_fts SET tokens=lcut_tokens(coalesce(new.edited_text, new.text)) WHERE rowid=old.id;
END;
--> statement-breakpoint
CREATE TRIGGER segments_fts_delete AFTER DELETE ON transcript_segments BEGIN
  DELETE FROM transcript_segments_fts WHERE rowid=old.id;
END;
--> statement-breakpoint
INSERT INTO transcript_segments_fts(rowid, tokens)
SELECT id, lcut_tokens(coalesce(edited_text, text)) FROM transcript_segments;
--> statement-breakpoint
CREATE VIRTUAL TABLE vec_transcript_chunks USING vec0(chunk_id INTEGER PRIMARY KEY, embedding float[512]);
--> statement-breakpoint
CREATE TRIGGER chunks_vec_delete AFTER DELETE ON transcript_chunks BEGIN
  DELETE FROM vec_transcript_chunks WHERE chunk_id=old.id;
END;
