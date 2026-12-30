/**
 * Lebanese public holidays, so no free call is offered or booked on one.
 *
 * Worked out rather than listed, so nothing has to be updated each year. The
 * Islamic ones follow the Umm al-Qura calendar: the official date depends on
 * the moon and can fall a day either side, which is what the "days off" in
 * Settings → Chat assistant → Free call is for.
 */

const FIXED: Record<string, string> = {
  '1-1': "New Year's Day",
  '1-6': 'Armenian Christmas',
  '2-9': "St Maron's Day",
  '3-25': 'Annunciation',
  '5-1': 'Labour Day',
  '5-25': 'Liberation Day',
  '8-15': 'Assumption',
  '11-22': 'Independence Day',
  '12-25': 'Christmas',
};

/** Hijri month-day. Both Eids are three days. */
const ISLAMIC: Record<string, string> = {
  '1-1': 'Hijri New Year',
  '1-10': 'Ashura',
  '3-12': "The Prophet's Birthday",
  '10-1': 'Eid al-Fitr', '10-2': 'Eid al-Fitr', '10-3': 'Eid al-Fitr',
  '12-10': 'Eid al-Adha', '12-11': 'Eid al-Adha', '12-12': 'Eid al-Adha',
};

const DAY = 24 * 60 * 60 * 1000;

/** Easter Sunday in the Western calendar (Gregorian computus). */
function westernEaster(year: number): number {
  const a = year % 19, b = Math.floor(year / 100), c = year % 100;
  const d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const n = h + l - 7 * m + 114;
  return Date.UTC(year, Math.floor(n / 31) - 1, (n % 31) + 1);
}

/** Easter Sunday for the Orthodox churches (Julian computus; +13 days holds until 2100). */
function orthodoxEaster(year: number): number {
  const d = (19 * (year % 19) + 15) % 30;
  const e = (2 * (year % 4) + 4 * (year % 7) - d + 34) % 7;
  const n = d + e + 114;
  return Date.UTC(year, Math.floor(n / 31) - 1, (n % 31) + 1) + 13 * DAY;
}

const hijri = new Intl.DateTimeFormat('en-u-ca-islamic-umalqura', { timeZone: 'UTC', month: 'numeric', day: 'numeric' });

/** The holiday on a calendar date (month 0–11, like Date), or null. */
export function holidayOn(year: number, month: number, day: number): string | null {
  const at = Date.UTC(year, month, day);
  const fixed = FIXED[`${month + 1}-${day}`];
  if (fixed) return fixed;
  for (const [easter, church] of [[westernEaster(year), ''], [orthodoxEaster(year), 'Orthodox ']] as const) {
    if (at === easter - 2 * DAY) return `${church}Good Friday`;
    if (at === easter) return `${church}Easter`;
    if (at === easter + DAY) return `${church}Easter Monday`;
  }
  const parts = hijri.formatToParts(new Date(at));
  const part = (type: string) => parts.find((p) => p.type === type)?.value;
  return ISLAMIC[`${part('month')}-${part('day')}`] ?? null;
}
