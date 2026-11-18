/**
 * `bb.log` takes one string. This keeps log lines structured anyway: a fixed
 * message plus JSON fields, so ids and causes stay grep-able in `bb plugin logs`.
 */

export function withFields(message: string, fields: Record<string, unknown>): string {
  return `${message} ${JSON.stringify(fields)}`;
}
