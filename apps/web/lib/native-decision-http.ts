import { NextResponse } from 'next/server'

import { QuicksilverRefusal } from '@quicksilver/strapi-plugin-quicksilver/utils/refusal.ts'

const STATUS_BY_CODE: Record<string, number> = {
  'invalid-input': 400,
  'invalid-graph': 400,
  'invalid-workflow': 400,
  'payload-too-large': 413,
  'tenant-mismatch': 403,
  unauthorized: 403,
  'separation-of-duties': 403,
  'unknown-record': 404,
  conflict: 409,
  'store-failure': 503,
}

/** A native store or lifecycle refusal as the route's JSON response. */
export function nativeDecisionRefusal(error: unknown): NextResponse {
  if (error instanceof QuicksilverRefusal) {
    return NextResponse.json(
      { error: error.message, code: error.code },
      { status: STATUS_BY_CODE[error.code] ?? 500, headers: { 'cache-control': 'no-store' } },
    )
  }
  console.error('[decisions] native decision operation failed', error instanceof Error ? error.name : 'UnknownError')
  return NextResponse.json(
    { error: 'The native decision store could not complete the request.', code: 'unavailable' },
    { status: 503, headers: { 'cache-control': 'no-store' } },
  )
}
