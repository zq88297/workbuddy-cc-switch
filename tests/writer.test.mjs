import test from 'node:test'
import assert from 'node:assert/strict'
import { ResponsesWriter } from '../src/responses.mjs'

test('ResponsesWriter emits text and function call output', () => {
  const events = []
  const writer = new ResponsesWriter({
    request: { model: 'deepseek-v4.1-flash', reasoning: { effort: 'high' }, tools: [] },
    emit: (event, payload) => events.push({ event, payload }),
  })
  writer.start()
  writer.textDelta('hello ')
  writer.textDelta('world')
  writer.functionCall({ callId: 'call_1', name: 'exec_command', arguments: { cmd: 'echo hi' } })
  writer.finish({ usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 2 } })

  const types = events.map(e => e.event)
  assert.equal(types[0], 'response.created')
  assert.ok(types.includes('response.output_text.delta'))
  assert.ok(types.includes('response.function_call_arguments.done'))
  assert.equal(types.at(-1), 'response.completed')
  const doneItemTypes = events
    .filter(entry => entry.event === 'response.output_item.done')
    .map(entry => entry.payload.item.type)
  assert.deepEqual(doneItemTypes, ['message', 'function_call'])
  const completed = events.at(-1).payload.response
  assert.equal(completed.status, 'completed')
  assert.equal(completed.output.length, 2)
  assert.equal(completed.output[0].type, 'message')
  assert.equal(completed.output[0].content[0].text, 'hello world')
  assert.equal(completed.output[1].type, 'function_call')
  assert.equal(completed.output[1].name, 'exec_command')
  assert.deepEqual(JSON.parse(completed.output[1].arguments), { cmd: 'echo hi' })
  assert.equal(completed.usage.total_tokens, 15)
  assert.equal(completed.usage.input_tokens_details.cached_tokens, 2)
})

test('ResponsesWriter can fail before completion', () => {
  const events = []
  const writer = new ResponsesWriter({ request: { model: 'x' }, emit: (event, payload) => events.push({ event, payload }) })
  writer.start()
  writer.fail('Authentication required')
  assert.equal(events.at(-1).event, 'response.failed')
  assert.equal(events.at(-1).payload.response.status, 'failed')
  assert.equal(events.at(-1).payload.response.error.message, 'Authentication required')
})

test('ResponsesWriter replaces an empty tool call id with a valid generated id', () => {
  const events = []
  const writer = new ResponsesWriter({ request: { model: 'x' }, emit: (event, payload) => events.push({ event, payload }) })
  writer.start()
  writer.functionCall({ callId: '', name: 'exec_command', arguments: '{}' })
  writer.finish()
  const item = events.at(-1).payload.response.output[0]
  assert.equal(item.type, 'function_call')
  assert.match(item.call_id, /^call_[0-9a-f]+$/)
})
