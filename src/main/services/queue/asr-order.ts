export const asrRecording = (job: string) =>
  `json_extract(CASE WHEN json_valid(${job}.payload_json) THEN ${job}.payload_json ELSE '{}' END,'$.id')`

export const asrOrder = (job: string, recording: string) => `
  CASE WHEN json_type(${job}.payload_json,'$.zspaceInit')='integer' THEN 1 ELSE 0 END DESC,
  CASE WHEN json_type(${job}.payload_json,'$.zspaceInit')='integer' THEN ${job}.id END ASC,
  coalesce((SELECT max(d.priority) FROM recording_locations l JOIN storage_directories d ON d.id=l.directory_id
    WHERE l.recording_id=${recording}.id AND l.state='present' AND d.enabled AND NOT d.is_cache),0) DESC,
  CASE WHEN json_extract(${job}.payload_json,'$.automatic')=1 THEN 0 ELSE ${job}.priority END DESC,
  ${recording}.recorded_at DESC,${asrRecording(job)} DESC,${job}.id ASC`
