const MAX_TIME = 8_640_000_000_000_000;
const ISO_DUE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|([+-])(\d{2}):(\d{2}))$/;

export function parseZoneIsoDate(value: string): number {
  const match = ISO_DUE.exec(value);
  if (!match) throw new Error('请使用带时区的有效日期');
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6] ?? '0');
  const fraction = match[7] ?? '';
  const zone = match[8] ?? '';
  const sign = match[9] ?? '';
  const offsetHour = Number(match[10] ?? '0');
  const offsetMinute = Number(match[11] ?? '0');
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    throw new Error('请使用带时区的有效日期');
  }
  const millisecond = fraction ? Number(fraction.padEnd(3, '0')) : 0;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, millisecond);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second ||
    date.getUTCMilliseconds() !== millisecond
  ) {
    throw new Error('请使用带时区的有效日期');
  }
  let offsetMinutes = 0;
  if (zone !== 'Z') {
    if ((sign !== '+' && sign !== '-') || offsetHour > 23 || offsetMinute > 59) {
      throw new Error('请使用带时区的有效日期');
    }
    offsetMinutes = (offsetHour * 60 + offsetMinute) * (sign === '+' ? 1 : -1);
  }
  const utc = date.getTime() - offsetMinutes * 60_000;
  if (!Number.isSafeInteger(utc) || utc < 0 || utc > MAX_TIME) {
    throw new Error('请使用带时区的有效日期');
  }
  return utc;
}
