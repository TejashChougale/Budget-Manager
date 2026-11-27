export const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
export const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * Accepts either plain ungrouped digits or valid Indian (en-IN) 3-2-2 grouped digits,
 * with an optional 1-2 digit decimal part. Never strips commas prior to matching.
 */
const VALID_INR_INPUT_REGEX = /^(?:\d+|\d{1,2}(?:,\d{2})*,\d{3})(?:\.\d{1,2})?$/;

/**
 * Validates that a BigInt paise value fits within JS safe integer bounds
 * before converting to a Number.
 * @param {bigint} bigIntVal
 * @param {string} [label]
 * @returns {number}
 */
export function toSafePaiseNumber(bigIntVal, label = 'Monetary calculation') {
  if (typeof bigIntVal !== 'bigint') {
    throw new TypeError(`${label} expected BigInt value`);
  }
  if (bigIntVal < MIN_SAFE_BIGINT || bigIntVal > MAX_SAFE_BIGINT) {
    throw new RangeError(`${label} exceeded safe integer bounds`);
  }
  const num = Number(bigIntVal);
  if (!Number.isSafeInteger(num)) {
    throw new RangeError(`${label} produced an unsafe integer`);
  }
  return num;
}

/**
 * Validates that a value is a safe integer paise amount.
 * @param {unknown} value
 * @param {{ allowZero?: boolean, allowNegative?: boolean, label?: string }} [options]
 * @returns {number}
 */
export function assertSafePaiseInt(
  value,
  { allowZero = false, allowNegative = false, label = 'amountPaise' } = {}
) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new TypeError(`${label} must be a safe integer`);
  }
  if (!allowNegative && value < 0) {
    throw new RangeError(`${label} cannot be negative`);
  }
  if (!allowZero && value === 0) {
    throw new RangeError(`${label} must be non-zero`);
  }
  return value;
}

/**
 * Parses an INR string (ungrouped or Indian-grouped) into integer paise using BigInt.
 * Rejects malformed commas, >2 decimals, signs, currency symbols, and safe-int overflows.
 * @param {string} rawInput
 * @param {{ allowZero?: boolean }} [options]
 * @returns {number}
 */
export function parseINRToPaise(rawInput, { allowZero = false } = {}) {
  if (typeof rawInput !== 'string') {
    throw new TypeError('INR input must be a string');
  }
  const trimmed = rawInput.trim();
  if (!VALID_INR_INPUT_REGEX.test(trimmed)) {
    throw new SyntaxError(`Invalid INR format: "${rawInput}"`);
  }

  const [rupeesGrouped, paisePart = ''] = trimmed.split('.');
  const rupeesClean = rupeesGrouped.replaceAll(',', '');
  const paisePadded = paisePart.padEnd(2, '0');

  const paiseBig = BigInt(rupeesClean) * 100n + BigInt(paisePadded);
  if (!allowZero && paiseBig <= 0n) {
    throw new RangeError('Amount must be greater than zero');
  }
  if (allowZero && paiseBig < 0n) {
    throw new RangeError('Amount cannot be negative');
  }

  return toSafePaiseNumber(paiseBig, 'Parsed INR amount');
}

/**
 * Sums integer paise amounts using BigInt internally and checks safe integer limits.
 * @template T
 * @param {Iterable<T>} items
 * @param {(item: T) => number} selector
 * @param {string} [label]
 * @returns {bigint}
 */
export function sumPaiseBigInt(items, selector = (x) => x, label = 'Monetary sum') {
  let total = 0n;
  for (const item of items) {
    const val = selector(item);
    if (typeof val !== 'number' || !Number.isSafeInteger(val)) {
      throw new TypeError(`${label} encountered non-safe-integer entry`);
    }
    total += BigInt(val);
  }
  return total;
}

/**
 * Adds two safe-integer paise amounts via BigInt.
 * @param {number} a
 * @param {number} b
 * @returns {number}
 */
export function addPaise(a, b) {
  assertSafePaiseInt(a, { allowZero: true, allowNegative: true, label: 'operand a' });
  assertSafePaiseInt(b, { allowZero: true, allowNegative: true, label: 'operand b' });
  return toSafePaiseNumber(BigInt(a) + BigInt(b), 'Paise addition');
}

/**
 * Subtracts b from a in paise via BigInt.
 * @param {number} a
 * @param {number} b
 * @returns {number}
 */
export function subPaise(a, b) {
  assertSafePaiseInt(a, { allowZero: true, allowNegative: true, label: 'operand a' });
  assertSafePaiseInt(b, { allowZero: true, allowNegative: true, label: 'operand b' });
  return toSafePaiseNumber(BigInt(a) - BigInt(b), 'Paise subtraction');
}

/**
 * Integer floor division of a non-negative paise amount by a positive integer divisor.
 * Uses BigInt division to prevent any IEEE-754 precision loss.
 * @param {number} paise
 * @param {number} divisor
 * @returns {number}
 */
export function floorDividePaise(paise, divisor) {
  assertSafePaiseInt(paise, { allowZero: true, allowNegative: false, label: 'dividend paise' });
  if (typeof divisor !== 'number' || !Number.isSafeInteger(divisor) || divisor <= 0) {
    throw new RangeError('Divisor must be a positive safe integer');
  }
  return toSafePaiseNumber(BigInt(paise) / BigInt(divisor), 'Paise division');
}

const inrWholeFormatter = new Intl.NumberFormat('en-IN');

/**
 * Formats integer paise into Indian Rupee display string without float division.
 * @param {number} paise
 * @param {{ showPaise?: boolean }} [options]
 * @returns {string}
 */
export function formatPaiseINR(paise, { showPaise = true } = {}) {
  assertSafePaiseInt(paise, { allowZero: true, allowNegative: true, label: 'paise' });
  const pBig = BigInt(paise);
  const isNegative = pBig < 0n;
  const absBig = isNegative ? -pBig : pBig;
  const wholeRupeesBig = absBig / 100n;
  const remPaiseBig = absBig % 100n;

  const formattedRupees = inrWholeFormatter.format(wholeRupeesBig);
  const sign = isNegative ? '-' : '';

  if (!showPaise && remPaiseBig === 0n) {
    return `${sign}₹${formattedRupees}`;
  }
  const paiseSuffix = remPaiseBig.toString().padStart(2, '0');
  return `${sign}₹${formattedRupees}.${paiseSuffix}`;
}
