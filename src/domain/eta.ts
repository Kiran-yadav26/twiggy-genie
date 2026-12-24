const AVERAGE_SPEED_KMH = 20;

export function distanceKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const rad = (d: number) => (d * Math.PI) / 180;
  const h =
    Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

/** ETA = preparation time + travel time from restaurant to delivery address. */
export function etaMinutes(prepMinutes: number, from: { lat: number; lng: number }, to: { lat: number; lng: number }): number {
  return Math.ceil(prepMinutes + (distanceKm(from, to) / AVERAGE_SPEED_KMH) * 60);
}

/** open_hours is "HH:MM-HH:MM" in IST and may wrap past midnight. */
export function isWithinHours(openHours: string, now = new Date()): boolean {
  const [start, end] = openHours.split("-").map((t) => {
    const [h, m] = t.split(":").map(Number);
    return h * 60 + m;
  });
  const minutes = (now.getUTCHours() * 60 + now.getUTCMinutes() + 330) % 1440;
  return start <= end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
}
