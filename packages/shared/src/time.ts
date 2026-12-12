/** All times are stored in UTC; this formats them for display in IST. */
const istFormatter = new Intl.DateTimeFormat("en-IN", {
  timeZone: "Asia/Kolkata",
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});

/** e.g. "12 Dec 2026, 6:05 pm IST" */
export function formatIST(date: Date | string): string {
  const d = typeof date === "string" ? new Date(date) : date;
  if (Number.isNaN(d.getTime())) throw new Error("invalid date");
  return `${istFormatter.format(d)} IST`;
}
