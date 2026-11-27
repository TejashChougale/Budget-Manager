import {
  MAX_CYCLE_START_DAY,
  MIN_CYCLE_START_DAY,
  TRANSITION_MIN_DAYS,
} from './constants.js';
import {
  addDays,
  addMonths,
  diffDays,
  formatCivilDate,
  parseCivilDate,
} from './dates.js';

/**
 * Validates cycleStartDay is an integer in 1..28.
 * @param {unknown} day
 * @returns {number}
 */
export function assertCycleStartDay(day) {
  if (
    typeof day !== 'number' ||
    !Number.isInteger(day) ||
    day < MIN_CYCLE_START_DAY ||
    day > MAX_CYCLE_START_DAY
  ) {
    throw new RangeError(
      `cycleStartDay must be an integer between ${MIN_CYCLE_START_DAY} and ${MAX_CYCLE_START_DAY}`
    );
  }
  return day;
}

/**
 * Creates the initial active PeriodRecord P0 containing onboardingDate.
 * @param {string} onboardingDate "YYYY-MM-DD"
 * @param {number} cycleStartDay 1..28
 * @returns {object}
 */
export function createInitialPeriod(onboardingDate, cycleStartDay) {
  const { year, month, day } = parseCivilDate(onboardingDate);
  const s = assertCycleStartDay(cycleStartDay);

  let startDate;
  let nextAnchor;

  if (day >= s) {
    startDate = formatCivilDate(year, month, s);
    const next = addMonths(year, month, 1);
    nextAnchor = formatCivilDate(next.year, next.month, s);
  } else {
    const prev = addMonths(year, month, -1);
    startDate = formatCivilDate(prev.year, prev.month, s);
    nextAnchor = formatCivilDate(year, month, s);
  }

  const endDate = addDays(nextAnchor, -1);

  return {
    periodKey: startDate,
    startDate,
    endDate,
    cycleStartDaySnapshot: s,
    status: 'active',
    rolloverApplied: false,
    rolloverSweptPaise: 0,
    closedAt: null,
  };
}

/**
 * Computes gapless, non-overlapping boundaries for the period immediately following closingPeriod.
 * @param {object} closingPeriod
 * @param {number | null} [pendingCycleStartDay]
 * @returns {{ startDate: string, endDate: string, cycleStartDaySnapshot: number, appliedPendingChange: boolean }}
 */
export function computeNextPeriodDates(closingPeriod, pendingCycleStartDay = null) {
  const sPrev = assertCycleStartDay(closingPeriod.cycleStartDaySnapshot);
  const nominalStart = addDays(closingPeriod.endDate, 1);
  const { year: yNom, month: mNom } = parseCivilDate(nominalStart);

  if (pendingCycleStartDay === null || pendingCycleStartDay === sPrev) {
    const c0 = formatCivilDate(yNom, mNom, sPrev);
    let anchor;
    if (nominalStart < c0) {
      anchor = c0;
    } else {
      const next = addMonths(yNom, mNom, 1);
      anchor = formatCivilDate(next.year, next.month, sPrev);
    }
    return {
      startDate: nominalStart,
      endDate: addDays(anchor, -1),
      cycleStartDaySnapshot: sPrev,
      appliedPendingChange: false,
    };
  }

  const sNew = assertCycleStartDay(pendingCycleStartDay);
  let anchor = null;
  for (let offset = 0; offset <= 2; offset += 1) {
    const ym = addMonths(yNom, mNom, offset);
    const candidate = formatCivilDate(ym.year, ym.month, sNew);
    if (diffDays(nominalStart, candidate) >= TRANSITION_MIN_DAYS) {
      anchor = candidate;
      break;
    }
  }

  if (!anchor) {
    throw new Error('Unable to compute transition anchor date');
  }

  return {
    startDate: nominalStart,
    endDate: addDays(anchor, -1),
    cycleStartDaySnapshot: sNew,
    appliedPendingChange: true,
  };
}

/**
 * Returns all PeriodRecords sorted chronologically by startDate ASC.
 * @param {object} state
 * @returns {object[]}
 */
export function getSortedPeriods(state) {
  return Object.values(state.periods).sort((a, b) =>
    a.startDate < b.startDate ? -1 : a.startDate > b.startDate ? 1 : 0
  );
}

/**
 * Returns the single active PeriodRecord, or null if none exists.
 * @param {object} state
 * @returns {object | null}
 */
export function getActivePeriod(state) {
  const active = Object.values(state.periods).filter((p) => p.status === 'active');
  if (active.length > 1) {
    throw new Error('Invariant violation: multiple active periods detected');
  }
  return active[0] ?? null;
}

/**
 * Finds the PeriodRecord whose inclusive range [startDate, endDate] contains dateStr.
 * @param {object} state
 * @param {string} dateStr
 * @returns {object | null}
 */
export function findPeriodForDate(state, dateStr) {
  parseCivilDate(dateStr);
  for (const period of Object.values(state.periods)) {
    if (period.startDate <= dateStr && dateStr <= period.endDate) {
      return period;
    }
  }
  return null;
}

/**
 * Sequentially closes elapsed active periods using Phase 1 carry_forward-only rollover
 * until activePeriod.endDate >= targetDate. Mutates the provided draft state in place.
 * Never creates rollover_sweep entries.
 * @param {object} draftState
 * @param {string} targetDate "YYYY-MM-DD"
 * @param {string} [closedAtIso]
 * @returns {{ changed: boolean, closedPeriodKeys: string[], activePeriodKey: string | null }}
 */
export function advancePeriodsCarryForward(
  draftState,
  targetDate,
  closedAtIso = new Date().toISOString()
) {
  parseCivilDate(targetDate);
  let active = getActivePeriod(draftState);
  if (!active || active.endDate >= targetDate) {
    return {
      changed: false,
      closedPeriodKeys: [],
      activePeriodKey: active ? active.periodKey : null,
    };
  }

  const closedPeriodKeys = [];

  while (active.endDate < targetDate) {
    if (active.rolloverApplied) {
      throw new Error(`Active period ${active.periodKey} already marked rolloverApplied`);
    }

    const nextDates = computeNextPeriodDates(
      active,
      draftState.settings.pendingCycleStartDay
    );

    if (Object.prototype.hasOwnProperty.call(draftState.periods, nextDates.startDate)) {
      throw new Error(`Duplicate period transition target: ${nextDates.startDate}`);
    }

    active.status = 'closed';
    active.rolloverApplied = true;
    active.rolloverSweptPaise = 0;
    active.closedAt = closedAtIso;
    closedPeriodKeys.push(active.periodKey);

    const nextPeriod = {
      periodKey: nextDates.startDate,
      startDate: nextDates.startDate,
      endDate: nextDates.endDate,
      cycleStartDaySnapshot: nextDates.cycleStartDaySnapshot,
      status: 'active',
      rolloverApplied: false,
      rolloverSweptPaise: 0,
      closedAt: null,
    };

    draftState.periods[nextPeriod.periodKey] = nextPeriod;
    if (!Object.prototype.hasOwnProperty.call(draftState.fixedExpenseInstances, nextPeriod.periodKey)) {
      draftState.fixedExpenseInstances[nextPeriod.periodKey] = [];
    }

    if (nextDates.appliedPendingChange) {
      draftState.settings.cycleStartDay = nextDates.cycleStartDaySnapshot;
      draftState.settings.pendingCycleStartDay = null;
    }

    active = nextPeriod;
  }

  return {
    changed: closedPeriodKeys.length > 0,
    closedPeriodKeys,
    activePeriodKey: active.periodKey,
  };
}
