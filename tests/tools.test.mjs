import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import { collectCodexTools, jsonSchemaToZodShape, resolveCodexTool } from '../src/tools.mjs'

test('jsonSchemaToZodShape covers properties, required and nested arrays', () => {
  const shape = jsonSchemaToZodShape({
    type: 'object',
    properties: {
      cmd: { type: 'string', description: 'command' },
      n: { type: 'integer' },
      tags: { type: 'array', items: { type: 'string' } },
      enabled: { type: 'boolean' },
    },
    required: ['cmd'],
  })
  const schema = z.object(shape)
  assert.deepEqual(schema.parse({ cmd: 'echo hi', n: 2, tags: ['a'], enabled: true }), { cmd: 'echo hi', n: 2, tags: ['a'], enabled: true })
  assert.equal(schema.safeParse({ n: 2 }).success, false)
})

test('collectCodexTools flattens namespaces and ignores unsupported hosted tools', () => {
  const { defs, byMcpName } = collectCodexTools([
    { type: 'function', name: 'exec_command', parameters: { type: 'object', properties: {} } },
    { type: 'namespace', name: 'multi_agent_v1', description: 'agents', tools: [
      { type: 'function', name: 'spawn_agent', description: 'spawn', parameters: { type: 'object', properties: {} } },
    ] },
    { type: 'web_search' },
    { type: 'custom', name: 'apply_patch', description: 'patch' },
  ])
  assert.deepEqual(defs.map(d => d.mcpName), ['exec_command', 'multi_agent_v1__spawn_agent', 'apply_patch'])
  assert.equal(resolveCodexTool(byMcpName, 'mcp__codex__multi_agent_v1__spawn_agent').namespace, 'multi_agent_v1')
  assert.equal(resolveCodexTool(byMcpName, 'mcp__codex__apply_patch').kind, 'custom')
})
