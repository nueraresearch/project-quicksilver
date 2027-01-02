/**
 * Public governor module surface.
 *
 * Raw lifecycle and charter authority methods are intentionally not exported
 * here. External callers reach governor operations only through the protected
 * gateway, which requires an authenticated caller and the trusted role map.
 */
export * from './types.ts'
export * from './canonical.ts'
export * from './audit.ts'
export * from './gate.ts'
export * from './roles.ts'
export * from './gateway.ts'
export * from './storage.ts'
export * from './migration.ts'
