import test from 'node:test'
import assert from 'node:assert/strict'
import { buildCodexDeepLink, toCcSwitchModelCatalog } from '../src/ccswitch.mjs'

test('buildCodexDeepLink uses the documented ccswitch provider query shape', () => {
  const link = buildCodexDeepLink({ port: 18766, token: 'workbuddy-local', model: 'deepseek-v4.1-flash' })
  const url = new URL(link)
  assert.equal(url.protocol, 'ccswitch:')
  assert.equal(url.host, 'v1')
  assert.equal(url.pathname, '/import')
  assert.equal(url.searchParams.get('resource'), 'provider')
  assert.equal(url.searchParams.get('app'), 'codex')
  assert.equal(url.searchParams.get('endpoint'), 'http://127.0.0.1:18766/v1')
  assert.equal(url.searchParams.get('apiKey'), 'workbuddy-local')
  assert.equal(url.searchParams.get('apiFormat'), 'openai_responses')
  assert.equal(url.searchParams.get('model'), 'deepseek-v4.1-flash')
})

test('toCcSwitchModelCatalog maps reasoning levels and context', () => {
  const catalog = toCcSwitchModelCatalog([
    { id: 'm1', name: 'Model 1', contextWindow: 1000, supportsImages: true, reasoningLevels: ['low', 'high'] },
    { id: 'm2', name: 'Model 2', contextWindow: 1000, supportsImages: false, reasoningLevels: [] },
  ])
  assert.deepEqual(catalog.models[0], { model: 'm1', displayName: 'Model 1', contextWindow: 1000, inputModalities: ['text', 'image'], reasoningLevels: ['low', 'high'] })
  assert.equal(catalog.models[1].inputModalities[0], 'text')
  assert.equal('reasoningLevels' in catalog.models[1], false)
})
