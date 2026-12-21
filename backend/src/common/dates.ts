/** Date-only Prisma columns are stored at UTC midnight. Keep the whole due date inclusive. */
export const utcDayStart = (now: Date = new Date()): Date => {
  const day = new Date(now);
  day.setUTCHours(0, 0, 0, 0);
  return day;
};

export const daysApart = (from: Date, to: Date): number =>
  (utcDayStart(to).getTime() - utcDayStart(from).getTime()) / 86_400_000;
