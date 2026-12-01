// Departure times for both service cities are entered in Moscow time.
export const isUpcomingTrip = (date: string, time: string, now = Date.now()) =>
  new Date(`${date}T${time}:00+03:00`).getTime() > now;

export function getMoscowDate(now = new Date()) {
  return new Date(now.getTime() + 3 * 60 * 60 * 1000).toISOString().slice(0, 10);
}
