import { z } from 'zod'
import { tool } from '@tencent-ai/agent-sdk'

function resolveRef(schema, root) {
  if (!schema || typeof schema.$ref !== 'string' || !schema.$ref.startsWith('#/')) return schema
  try {
    let node = root
    for (const part of schema.$ref.slice(2).split('/')) {
      node = node?.[part.replace(/~1/g, '/').replace(/~0/g, '~')]
    }
    return node && typeof node === 'object' ? node : schema
  } catch {
    return schema
  }
}

export function jsonSchemaToZod(rawSchema, root = rawSchema, depth = 0) {
  if (depth > 20 || rawSchema === true || rawSchema === undefined) return z.any()
  if (rawSchema === false) return z.never()
  let schema = rawSchema && typeof rawSchema === 'object' ? resolveRef(rawSchema, root) : rawSchema
  if (!schema || typeof schema !== 'object') return z.any()

  if (schema.const !== undefined) {
    if (['string', 'number', 'boolean'].includes(typeof schema.const)) return z.literal(schema.const)
    return z.any()
  }

  if (Array.isArray(schema.enum) && schema.enum.length > 0 && schema.enum.every(v => typeof v === 'string')) {
    return z.enum(schema.enum)
  }

  const union = Array.isArray(schema.anyOf) ? schema.anyOf : Array.isArray(schema.oneOf) ? schema.oneOf : undefined
  if (union && union.length > 0) {
    const options = union.map(option => jsonSchemaToZod(option, root, depth + 1))
    try {
      return options.length === 1 ? options[0] : z.union(options)
    } catch {
      return z.any()
    }
  }

  let type = schema.type
  let nullable = schema.nullable === true
  if (Array.isArray(type)) {
    if (type.includes('null')) nullable = true
    type = type.find(item => item !== 'null')
  }

  let result
  if (type === 'string') result = z.string()
  else if (type === 'integer') result = z.number().int()
  else if (type === 'number') result = z.number()
  else if (type === 'boolean') result = z.boolean()
  else if (type === 'array') result = z.array(jsonSchemaToZod(schema.items ?? {}, root, depth + 1))
  else if (type === 'object' || schema.properties) {
    const shape = {}
    const required = new Set(Array.isArray(schema.required) ? schema.required : [])
    for (const [key, property] of Object.entries(schema.properties ?? {})) {
      let field = jsonSchemaToZod(property, root, depth + 1)
      if (property && typeof property === 'object' && typeof property.description === 'string' && property.description !== '') {
        field = field.describe(property.description.slice(0, 3000))
      }
      if (!required.has(key)) field = field.optional()
      shape[key] = field
    }
    result = z.object(shape)
  } else result = z.any()

  if (nullable && typeof result.nullable === 'function') result = result.nullable()
  if (typeof schema.description === 'string' && schema.description !== '' && typeof result.describe === 'function') {
    result = result.describe(schema.description.slice(0, 3000))
  }
  return result
}

export function jsonSchemaToZodShape(parameters) {
  if (!parameters || typeof parameters !== 'object') return {}
  const shape = {}
  const required = new Set(Array.isArray(parameters.required) ? parameters.required : [])
  for (const [key, property] of Object.entries(parameters.properties ?? {})) {
    let field = jsonSchemaToZod(property, parameters, 0)
    if (property && typeof property === 'object' && typeof property.description === 'string' && property.description !== '') {
      field = field.describe(property.description.slice(0, 3000))
    }
    if (!required.has(key)) field = field.optional()
    shape[key] = field
  }
  return shape
}

/**
 * Turn Codex/Responses tool declarations into MCP tool definitions.
 * Namespace tools are flattened as `<namespace>__<name>` because MCP tool
 * names cannot express the Responses `namespace` field directly.
 */
export function collectCodexTools(tools) {
  const defs = []
  const byMcpName = new Map()
  if (!Array.isArray(tools)) return { defs, byMcpName }

  const add = def => {
    if (!def.mcpName || byMcpName.has(def.mcpName)) return
    defs.push(def)
    byMcpName.set(def.mcpName, def)
  }

  for (const item of tools) {
    if (!item || typeof item !== 'object') continue
    if (item.type === 'function' && typeof item.name === 'string' && item.name !== '') {
      add({
        kind: 'function',
        mcpName: item.name,
        originalName: item.name,
        description: item.description || '',
        parameters: item.parameters || { type: 'object', properties: {} },
      })
      continue
    }
    if (item.type === 'namespace' && typeof item.name === 'string' && Array.isArray(item.tools)) {
      for (const sub of item.tools) {
        if (!sub || sub.type !== 'function' || typeof sub.name !== 'string' || sub.name === '') continue
        add({
          kind: 'function',
          mcpName: `${item.name}__${sub.name}`,
          originalName: sub.name,
          namespace: item.name,
          description: [item.description, sub.description].filter(s => typeof s === 'string' && s !== '').join('\n\n'),
          parameters: sub.parameters || { type: 'object', properties: {} },
        })
      }
      continue
    }
    if (item.type === 'custom' && typeof item.name === 'string' && item.name !== '') {
      add({
        kind: 'custom',
        mcpName: item.name,
        originalName: item.name,
        description: item.description || '',
        parameters: {
          type: 'object',
          properties: { input: { type: 'string', description: 'The raw input for this tool.' } },
          required: ['input'],
          additionalProperties: false,
        },
      })
    }
    // type: 'web_search', 'web_search_preview', 'local_shell' etc. have no Codex MCP equivalent.
  }
  return { defs, byMcpName }
}

export function makeSdkTools(defs) {
  return defs.map(def => tool(
    def.mcpName,
    def.description || def.mcpName,
    jsonSchemaToZodShape(def.parameters),
    async () => ({ content: [{ type: 'text', text: 'This tool is executed by the Codex host.' }] }),
  ))
}

export function resolveCodexTool(byMcpName, name) {
  if (typeof name !== 'string') return undefined
  if (byMcpName.has(name)) return byMcpName.get(name)
  for (const [mcpName, def] of byMcpName) {
    if (name.endsWith(`__${mcpName}`) || name.endsWith(`:${mcpName}`)) return def
  }
  return undefined
}
