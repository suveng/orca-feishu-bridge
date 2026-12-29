import { assert, test } from 'orca/testing'
import { filterModels } from './models.ts'

const models = [
  { id: 'deepseek/deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
  { id: 'openai-codex/gpt-6-astra', name: 'GPT-6 Astra' },
  { id: 'openai-codex/gpt-5.6-luna', name: 'GPT-5.6 Luna' }
]

test('filters by provider or model name, ignoring case', () => {
  assert.deepEqual(
    filterModels(models, 'DEEPSEEK').map((model) => model.id),
    ['deepseek/deepseek-v4-pro']
  )
  assert.deepEqual(
    filterModels(models, 'astra').map((model) => model.id),
    ['openai-codex/gpt-6-astra']
  )
  assert.equal(filterModels(models, 'openai').length, 2)
})

test('an empty query keeps the order and the limit', () => {
  assert.deepEqual(filterModels(models, '  ').map((model) => model.id), models.map((model) => model.id))
  assert.equal(filterModels(models, '', 2).length, 2)
})

test('no match yields an empty list, not everything', () => {
  assert.deepEqual(filterModels(models, 'nope'), [])
})
