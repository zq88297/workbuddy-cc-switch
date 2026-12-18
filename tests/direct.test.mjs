import test from 'node:test'
import assert from 'node:assert/strict'
import { buildDirectChatBody } from '../src/direct.mjs'

test('buildDirectChatBody normalizes developer to system and adds the neutral head', () => {
  const request = {
    model: 'deepseek-v4.1-flash',
    reasoning: { effort: 'high' },
    input: [
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'You are a coding agent running in the Codex CLI.' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Do it.' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Calling.' }] },
      { type: 'function_call', call_id: 'call_1', name: 'exec_command', arguments: '{"cmd":"echo hi"}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'hi' },
    ],
    tools: [
      { type: 'function', name: 'exec_command', description: 'run', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } },
      { type: 'namespace', name: 'goals', tools: [{ type: 'function', name: 'get_goal', description: 'get', parameters: { type: 'object', properties: {} } }] },
    ],
  }
  const { body, byMcpName } = buildDirectChatBody(request)
  assert.equal(body.messages[0].role, 'system')
  assert.ok(body.messages[0].content.startsWith('You are a helpful assistant.\n\n'))
  assert.equal(body.messages[1].role, 'user')
  assert.equal(body.messages[2].tool_calls[0].function.name, 'exec_command')
  assert.equal(body.messages[3].role, 'tool')
  assert.equal(body.reasoning_effort, 'high')
  assert.ok(body.tools.some(t => t.function.name === 'goals__get_goal'))
  assert.equal(byMcpName.get('goals__get_goal').namespace, 'goals')
})

test('buildDirectChatBody converts custom tool calls to function-style input arguments', () => {
  const request = {
    model: 'x',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'patch' }] },
      { type: 'custom_tool_call', call_id: 'c1', name: 'apply_patch', input: '*** Begin Patch' },
      { type: 'custom_tool_call_output', call_id: 'c1', output: 'ok' },
    ],
  }
  const { body } = buildDirectChatBody(request)
  const assistant = body.messages[1]
  assert.equal(assistant.role, 'assistant')
  assert.deepEqual(JSON.parse(assistant.tool_calls[0].function.arguments), { input: '*** Begin Patch' })
  assert.equal(body.messages[2].role, 'tool')
})

test('buildDirectChatBody merges assistant text recorded between a tool call and its result', () => {
  const request = {
    model: 'x',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'run it' }] },
      { type: 'function_call', call_id: 'call_1', name: 'exec_command', arguments: '{"cmd":"echo hi"}' },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Running the command.' }] },
      { type: 'function_call_output', call_id: 'call_1', output: 'hi' },
    ],
  }
  const { body } = buildDirectChatBody(request)
  assert.deepEqual(body.messages.map(message => message.role), ['user', 'assistant', 'tool'])
  assert.equal(body.messages[1].content, 'Running the command.')
  assert.equal(body.messages[1].tool_calls[0].id, 'call_1')
  assert.equal(body.messages[2].tool_call_id, 'call_1')
})

test('buildDirectChatBody drops unmatched tool records while keeping assistant text', () => {
  const request = {
    model: 'x',
    input: [
      { type: 'message', role: 'user', content: 'old request' },
      { type: 'function_call', call_id: 'missing_result', name: 'exec_command', arguments: '{}' },
      { type: 'message', role: 'assistant', content: 'The command did not finish.' },
      { type: 'function_call_output', call_id: 'orphan_result', output: 'stale output' },
      { type: 'message', role: 'user', content: 'continue' },
    ],
  }
  const { body } = buildDirectChatBody(request)
  assert.deepEqual(body.messages.map(message => message.role), ['user', 'assistant', 'user'])
  assert.equal(body.messages[1].content, 'The command did not finish.')
  assert.equal(body.messages[1].tool_calls, undefined)
  assert.ok(body.messages.every(message => message.role !== 'tool'))
})

test('buildDirectChatBody restores namespaced tool names in conversation history', () => {
  const request = {
    model: 'x',
    input: [
      { type: 'message', role: 'user', content: 'check goal' },
      { type: 'function_call', call_id: 'g1', namespace: 'goals', name: 'get_goal', arguments: '{}' },
      { type: 'function_call_output', call_id: 'g1', output: '{}' },
    ],
  }
  const { body } = buildDirectChatBody(request)
  assert.equal(body.messages[1].tool_calls[0].function.name, 'goals__get_goal')
  assert.equal(body.messages[2].tool_call_id, 'g1')
})
