import type { DuplicateGroup } from './ipc/management'

export type DedupeSelection = { keep: number; remove: number[] }

export function selectDedupe(group: DuplicateGroup, directories: Set<number>, format?: string): DedupeSelection {
  const targets = group.copies.filter((c) => !directories.size || directories.has(c.directoryId))
  const outside = directories.size ? group.copies.filter((c) => !directories.has(c.directoryId)) : []
  const candidates = outside.length ? outside : group.copies
  const keep = candidates.find((c) => c.format === format) ?? candidates[0]
  return {
    keep: keep.id,
    remove: targets
      .filter((c) =>
        c.id !== keep.id && (group.kind !== 'format_variant' || (c.format !== keep.format && c.format !== format)),
      )
      .map((c) => c.id),
  }
}
