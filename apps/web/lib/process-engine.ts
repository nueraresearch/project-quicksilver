/**
 * Transition-conflict detection shared by the native journal writers.
 *
 * The Sanity-backed process engine is retired: the decision lifecycle lives in
 * the native decision store, and no route loads a process definition from a
 * dataset any more. What remains here is the one pure predicate those writers
 * still use to tell a concurrent edit apart from a store failure.
 */

/** Is this a revision/version-mismatch error (someone else moved the record first)? */
export function isRevisionConflict(err: unknown): boolean {
  const e = err as { statusCode?: number; message?: string }
  return e?.statusCode === 409 || /revision/i.test(e?.message ?? '')
}
