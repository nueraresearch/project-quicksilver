/** Shared HTTP mappings for the native host-shadow routes. */
import { NextResponse } from 'next/server'
import { shadowAdminRefusal } from './native-shadow.ts'

export function shadowAdminFailure(error: unknown): NextResponse {
  const refusal = shadowAdminRefusal(error)
  return NextResponse.json({ error: refusal.message, code: refusal.code }, { status: refusal.status })
}

export function invalidShadowBody(message: string): NextResponse {
  return NextResponse.json({ error: message, code: 'invalid-request' }, { status: 400 })
}

export function asObject(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null
}
