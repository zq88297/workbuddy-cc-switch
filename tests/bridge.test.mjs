import test from 'node:test'
import assert from 'node:assert/strict'
import { buildBridgeInput } from '../src/responses.mjs'

test('buildBridgeInput separates instructions, transcript and tools', () => {
  const body = {
    model: 'deepseek-v4.1-flash',
    instructions: 'Top level instructions.',
    reasoning: { effort: 'high' },
    input: [
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Developer prompt.' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<cwd>C:\\work</cwd>\nDo the thing.' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Calling a tool.' }] },
      { type: 'function_call', call_id: 'call_1', name: 'exec_command', arguments: '{"cmd":"echo hi"}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'hi' },
    ],
    tools: [
      { type: 'function', name: 'exec_command', description: 'run', parameters: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] } },
      { type: 'namespace', name: 'goals', description: 'goals', tools: [{ type: 'function', name: 'get_goal', description: 'get', parameters: { type: 'object', properties: {} } }] },
      { type: 'web_search' },
    ],
  }
  const bridge = buildBridgeInput(body)
  assert.equal(bridge.effort, 'high')
  assert.match(bridge.systemPrompt, /Top level instructions/)
  assert.match(bridge.systemPrompt, /Developer prompt/)
  assert.match(bridge.prompt, /Do the thing/)
  assert.match(bridge.prompt, /exec_command/)
  assert.match(bridge.prompt, /hi/)
  assert.equal(bridge.defs.length, 2)
  assert.ok(bridge.byMcpName.has('exec_command'))
  assert.ok(bridge.byMcpName.has('goals__get_goal'))
  assert.equal(bridge.byMcpName.get('goals__get_goal').namespace, 'goals')
})

test('buildBridgeInput handles a string input', () => {
  const bridge = buildBridgeInput({ model: 'x', input: 'hello world' })
  assert.equal(bridge.prompt, 'hello world')
  assert.equal(bridge.defs.length, 0)
})
