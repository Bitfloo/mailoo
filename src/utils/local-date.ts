/**
 * JavaScript reads "2026-02-20" as midnight UTC, which is the evening before in the Americas.
 * Calendar and Reminders work in the system time zone, so a date without a time means that
 * local day. A value with a time keeps the meaning JavaScript gives it.
 */

const DATE_ONLY = /^\d{4}-\d{2}-(\d{2})$/;

/** `edge` picks the first or the last second of the day when `value` has no time. */
export default function parseLocalDate(
  value: string,
  field: string,
  edge: 'start' | 'end' = 'start',
): Date {
  const day = DATE_ONLY.exec(value)?.[1];
  const time = edge === 'end' ? '23:59:59' : '00:00:00';
  const date = new Date(day === undefined ? value : `${value}T${time}`);
  // Date rolls 30 February into March, which would silently be another day.
  const rolledOver = day !== undefined && date.getDate() !== Number(day);
  if (Number.isNaN(date.getTime()) || rolledOver) {
    throw new Error(
      `Invalid ${field} date "${value}". Expected ISO 8601, e.g. 2026-02-20 or 2026-02-20T10:00:00`,
    );
  }
  return date;
}
