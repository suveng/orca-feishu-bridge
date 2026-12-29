/** Model-picker filtering, kept pure so the panel and its tests agree. */

export type ModelOption = { id: string; name: string }

export function filterModels(models: readonly ModelOption[], query: string, limit = 300): ModelOption[] {
  const needle = query.trim().toLowerCase()
  const matched = needle
    ? models.filter(
        (model) =>
          model.id.toLowerCase().includes(needle) || model.name.toLowerCase().includes(needle)
      )
    : models
  return matched.slice(0, limit)
}
