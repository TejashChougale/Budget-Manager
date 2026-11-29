const CIVIL_DATE_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Returns whether a year is a Gregorian leap year.
 * @param {number} year
 * @returns {boolean}
 */
export function isLeapYear(year) {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/**
 * Returns number of days in (year, month) where month is 1..12.
 * @param {number} year
 * @param {number} month
 * @returns {number}
 */
export function daysInMonth(year, month) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
    throw new RangeError(`Invalid year/month: ${year}-${month}`);
  }
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}

/**
 * Parses a civil date string "YYYY-MM-DD" and validates calendar existence.
 * Never uses Date.parse or UTC shortcuts.
 * @param {string} dateStr
 * @returns {{ year: number, month: number, day: number }}
 */
export function parseCivilDate(dateStr) {
  if (typeof dateStr !== 'string') {
    throw new TypeError('Civil date must be a string');
  }
  const match = CIVIL_DATE_REGEX.exec(dateStr);
  if (!match) {
    throw new SyntaxError(`Invalid civil date format: "${dateStr}"`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  if (month < 1 || month > 12) {
    throw new RangeError(`Invalid month in civil date: "${dateStr}"`);
  }
  const maxDay = daysInMonth(year, month);
  if (day < 1 || day > maxDay) {
    throw new RangeError(`Invalid day in civil date: "${dateStr}"`);
  }
  return { year, month, day };
}

/**
 * Returns true if dateStr is a valid "YYYY-MM-DD" calendar date.
 * @param {unknown} dateStr
 * @returns {boolean}
 */
export function isValidCivilDate(dateStr) {
  try {
    parseCivilDate(dateStr);
    return true;
  } catch {
    return false;
  }
}

/**
 * Formats (year, month, day) as "YYYY-MM-DD" after validating calendar bounds.
 * @param {number} year
 * @param {number} month
 * @param {number} day
 * @returns {string}
 */
export function formatCivilDate(year, month, day) {
  const maxDay = daysInMonth(year, month);
  if (!Number.isInteger(day) || day < 1 || day > maxDay) {
    throw new RangeError(`Invalid civil day ${day} for ${year}-${month}`);
  }
  const y = String(year).padStart(4, '0');
  const m = String(month).padStart(2, '0');
  const d = String(day).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Returns today's local civil date "YYYY-MM-DD" from the device local clock.
 * @param {Date} [now]
 * @returns {string}
 */
export function getTodayLocal(now = new Date()) {
  return formatCivilDate(now.getFullYear(), now.getMonth() + 1, now.getDate());
}

/**
 * Advances (year, month) by deltaMonths (positive or negative).
 * @param {number} year
 * @param {number} month
 * @param {number} deltaMonths
 * @returns {{ year: number, month: number }}
 */
export function addMonths(year, month, deltaMonths) {
  if (!Number.isInteger(deltaMonths)) {
    throw new TypeError('deltaMonths must be an integer');
  }
  const totalMonths = year * 12 + (month - 1) + deltaMonths;
  const newYear = Math.floor(totalMonths / 12);
  const newMonth = ((totalMonths % 12) + 12) % 12 + 1;
  return { year: newYear, month: newMonth };
}

/**
 * Converts a civil date to an integer Rata Die day count (pure integer calendar math).
 * @param {string} dateStr
 * @returns {number}
 */
function toEpochDays(dateStr) {
  const { year, month, day } = parseCivilDate(dateStr);
  const y = month <= 2 ? year - 1 : year;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const m = month + (month > 2 ? -3 : 9);
  const doy = Math.floor((153 * m + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

/**
 * Converts an integer Rata Die day count back to "YYYY-MM-DD".
 * @param {number} z
 * @returns {string}
 */
function fromEpochDays(z) {
  const shifted = z + 719468;
  const era = Math.floor((shifted >= 0 ? shifted : shifted - 146096) / 146097);
  const doe = shifted - era * 146097;
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365
  );
  const y = yoe + era * 400;
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp + (mp < 10 ? 3 : -9);
  const year = y + (month <= 2 ? 1 : 0);
  return formatCivilDate(year, month, day);
}

/**
 * Adds deltaDays to a civil date "YYYY-MM-DD".
 * @param {string} dateStr
 * @param {number} deltaDays
 * @returns {string}
 */
export function addDays(dateStr, deltaDays) {
  if (!Number.isSafeInteger(deltaDays)) {
    throw new TypeError('deltaDays must be a safe integer');
  }
  return fromEpochDays(toEpochDays(dateStr) + deltaDays);
}

/**
 * Signed day difference (endDateStr - startDateStr).
 * @param {string} startDateStr
 * @param {string} endDateStr
 * @returns {number}
 */
export function diffDays(startDateStr, endDateStr) {
  return toEpochDays(endDateStr) - toEpochDays(startDateStr);
}

/**
 * Compares two validated civil dates: returns -1, 0, or 1.
 * @param {string} a
 * @param {string} b
 * @returns {-1 | 0 | 1}
 */
export function compareCivilDates(a, b) {
  parseCivilDate(a);
  parseCivilDate(b);
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Returns civil weekday index (0 = Sunday .. 6 = Saturday) without UTC timezone drift.
 * 1970-01-01 (epoch day 0) was a Thursday (index 4).
 * @param {string} dateStr
 * @returns {number}
 */
export function getWeekdayIndex(dateStr) {
  const days = toEpochDays(dateStr);
  return (((days + 4) % 7) + 7) % 7;
}

export const WEEKDAY_NAMES = Object.freeze([
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
]);
