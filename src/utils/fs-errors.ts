export function errnoCode(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null || !('code' in err)) return undefined;
  const { code } = err as { code?: unknown };
  return typeof code === 'string' ? code : undefined;
}

/**
 * Callers treat only a missing path as absent and pass on every other error,
 * such as EACCES, so a file they cannot read is never mistaken for none.
 */
export default function isEnoent(error: unknown): boolean {
  return errnoCode(error) === 'ENOENT';
}
