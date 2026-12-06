/**
 * Every refusal in the Quicksilver CMS Module is one of these, so a caller can
 * tell a missing-tenant refusal from a kernel refusal without reading prose.
 * The module fails closed: malformed data and unknown records refuse rather
 * than being guessed around.
 */

export type RefusalCode =
  | 'invalid-input'
  | 'invalid-graph'
  | 'invalid-workflow'
  | 'tenant-mismatch'
  | 'payload-too-large'
  | 'unknown-record'
  | 'conflict'
  | 'unauthorized'
  | 'separation-of-duties'
  | 'store-failure'

export class QuicksilverRefusal extends Error {
  readonly code: RefusalCode

  constructor(code: RefusalCode, message: string) {
    super(message)
    this.name = 'QuicksilverRefusal'
    this.code = code
  }
}

export function refuse(code: RefusalCode, message: string): never {
  throw new QuicksilverRefusal(code, message)
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
