import type { RequestHandler } from 'express'
import Ajv2020, { type AnySchema, type ValidateFunction } from 'ajv/dist/2020.js'

const ajv = new Ajv2020({ allErrors: false, allowUnionTypes: true })

export type ValidationResult =
  | { ok: true }
  | { ok: false; error: string }

export function compileBodyValidator(
  schema: AnySchema,
  fallbackError = 'Invalid request body',
): (body: unknown) => ValidationResult {
  const validate: ValidateFunction = ajv.compile(schema)
  return (body: unknown): ValidationResult => {
    if (validate(body)) return { ok: true }
    const first = validate.errors?.[0]
    if (!first) return { ok: false, error: fallbackError }
    const field = first.instancePath ? `${first.instancePath.slice(1)}: ` : ''
    return { ok: false, error: `${field}${first.message ?? fallbackError}` }
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function requireObjectBody(message = 'Invalid request body'): RequestHandler {
  const validate = compileBodyValidator({ type: 'object' }, message)
  return (req, res, next) => {
    if (req.body === undefined) {
      next()
      return
    }
    const result = validate(req.body)
    if (!result.ok) {
      res.status(400).json({ error: message, code: 'INVALID_BODY' })
      return
    }
    next()
  }
}
