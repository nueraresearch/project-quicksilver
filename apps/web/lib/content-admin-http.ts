/** Shared HTTP mappings for the native content administration routes. */
import { NextResponse } from 'next/server'
import { contentAdminRefusal } from './native-content-admin.ts'

export function contentAdminFailure(error: unknown): NextResponse {
  const refusal = contentAdminRefusal(error)
  return NextResponse.json({ error: refusal.message, code: refusal.code }, { status: refusal.status })
}

export function invalidContentBody(message: string): NextResponse {
  return NextResponse.json({ error: message, code: 'invalid-request' }, { status: 400 })
}

export function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}

export function positiveInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : null
}
