/** 日常视图以真实来源为准，缓存由读取路径独立选择。 */
export const enabledSource = (location: string, directory: string) =>
  `${directory}.enabled AND NOT ${directory}.is_cache
   AND (${directory}.excluded_subdirs_json IS NULL OR ${directory}.excluded_subdirs_json='[]'
     OR NOT lcut_under_exclusion(${location}.relative_path,${directory}.excluded_subdirs_json))`
export const visibleLocation = (location: string, directory: string) =>
  `${location}.state='present' AND ${enabledSource(location, directory)}`

export const visibleRecording = (recording: string) =>
  `EXISTS(SELECT 1 FROM recording_locations vloc JOIN storage_directories vdir ON vdir.id=vloc.directory_id
    WHERE vloc.recording_id=${recording} AND ${visibleLocation('vloc', 'vdir')})`

const kindExists = (recording: string, kind: 'local' | 'zspace') =>
  `EXISTS(SELECT 1 FROM recording_locations res JOIN storage_directories root ON root.id=res.directory_id
    WHERE res.recording_id=${recording} AND root.kind='${kind}' AND ${visibleLocation('res', 'root')})`
export const sourceStatus = (recording: string) =>
  `CASE WHEN ${kindExists(recording, 'zspace')} THEN CASE WHEN ${kindExists(recording, 'local')}
     THEN 'synced' ELSE 'nas_only' END ELSE 'local_only' END`

export const visibleAsset = (asset: string) => `lcut_asset_present(${asset}.file_path)=1`
export const visibleDraft = (draft: string) => `CASE WHEN ${draft}.asset_id IS NOT NULL THEN
  EXISTS(SELECT 1 FROM publish_assets va WHERE va.id=${draft}.asset_id AND ${visibleAsset('va')})
  ELSE ${visibleRecording(draft + '.recording_id')} END`
