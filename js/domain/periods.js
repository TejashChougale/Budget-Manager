import { computeBucketBalances, computePeriodCashflow } from './balances.js';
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
import { deriveFixedInstanceState, materializeRulesForPeriod } from './fixedExpenses.js';
import { toSafePaiseNumber } from './money.js';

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
    summary: null,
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
 * Sequentially closes elapsed active periods using settings.rolloverMode
 * ('carry_forward' or 'sweep_to_savings'), preserving unpaid fixed bills,
 * protected reserves, wallet balances, and savings isolation.
 * Captures a closing summary snapshot on each closed period.
 *
 * @param {object} draftState
 * @param {string} targetDate "YYYY-MM-DD"
 * @param {string} [closedAtIso]
 * @returns {{ changed: boolean, closedPeriodKeys: string[], activePeriodKey: string | null }}
 */
export function advancePeriodsWithRollover(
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

    const nextKey = nextDates.startDate;
    const nextPeriod = {
      periodKey: nextKey,
      startDate: nextDates.startDate,
      endDate: nextDates.endDate,
      cycleStartDaySnapshot: nextDates.cycleStartDaySnapshot,
      status: 'active',
      rolloverApplied: false,
      rolloverSweptPaise: 0,
      closedAt: null,
      summary: null,
    };

    if (!Object.prototype.hasOwnProperty.call(draftState.fixedExpenseInstances, nextKey)) {
      draftState.fixedExpenseInstances[nextKey] = [];
    }

    // Carry forward any unpaid fixed bills from closing period into next period
    let carriedUnpaidBig = 0n;
    const closingInstances = draftState.fixedExpenseInstances[active.periodKey] ?? [];
    for (const inst of closingInstances) {
      const derived = deriveFixedInstanceState(inst, draftState.ledger);
      if (derived.status === 'pending' || derived.status === 'partial') {
        const unpaidPaise = derived.remainingUnpaidPaise;
        if (unpaidPaise > 0) {
          carriedUnpaidBig += BigInt(unpaidPaise);
          inst.isCarriedOver = true;
          inst.manualSettlement = null;

          const carryId = `fxi_carry_${inst.instanceId}`;
          const alreadyExists = draftState.fixedExpenseInstances[nextKey].some(
            (d) => d.instanceId === carryId
          );
          if (!alreadyExists) {
            draftState.fixedExpenseInstances[nextKey].push({
              instanceId: carryId,
              ruleId: inst.ruleId,
              periodKey: nextKey,
              titleSnapshot: inst.titleSnapshot,
              expectedAmountPaise: unpaidPaise,
              category: inst.category,
              preferredBucket: inst.preferredBucket,
              dueDay: inst.dueDay,
              isSkipped: false,
              manualSettlement: null,
              isCarriedOver: false,
              originPeriodKey: active.periodKey,
            });
          }
        }
      }
    }

    // Compute closing balances and eligible leftover surplus above reserves
    const preSweepBalances = computeBucketBalances(draftState.ledger);
    const spendableBig = BigInt(preSweepBalances.spendableBalance);
    const protectedBig = BigInt(draftState.settings.protectedReservePaise);
    const mandatoryKeepBig = carriedUnpaidBig + protectedBig;
    const reserveSafeSurplusBig =
      spendableBig > mandatoryKeepBig ? spendableBig - mandatoryKeepBig : 0n;

    const mode = draftState.settings.rolloverMode;
    let targetSweepBig = 0n;
    let capBig = null;

    if (mode === 'sweep_to_savings') {
      targetSweepBig = reserveSafeSurplusBig;
    } else if (mode === 'cap_carryover') {
      const cap = draftState.settings.carryoverCapPaise;
      if (typeof cap !== 'number' || !Number.isSafeInteger(cap) || cap < 0) {
        throw new RangeError('cap_carryover requires a valid non-negative carryoverCapPaise');
      }
      capBig = BigInt(cap);
      targetSweepBig =
        reserveSafeSurplusBig > capBig ? reserveSafeSurplusBig - capBig : 0n;
    } else if (mode !== 'carry_forward') {
      throw new TypeError(`Unsupported rolloverMode: "${mode}"`);
    }

    const posUpiBig = BigInt(preSweepBalances.upi) > 0n ? BigInt(preSweepBalances.upi) : 0n;
    const posCashBig = BigInt(preSweepBalances.cash) > 0n ? BigInt(preSweepBalances.cash) : 0n;
    const totalSweepableLiquidityBig = posUpiBig + posCashBig;

    const maxAllowedSweepBig =
      targetSweepBig < reserveSafeSurplusBig ? targetSweepBig : reserveSafeSurplusBig;
    const actualTotalSweepBig =
      maxAllowedSweepBig < totalSweepableLiquidityBig
        ? maxAllowedSweepBig
        : totalSweepableLiquidityBig;

    const upiSweepBig =
      actualTotalSweepBig < posUpiBig ? actualTotalSweepBig : posUpiBig;
    const cashSweepBig = actualTotalSweepBig - upiSweepBig;

    if (upiSweepBig > 0n) {
      const upiSwept = toSafePaiseNumber(upiSweepBig, 'UPI rollover sweep');
      const sweepId = `rollover_sweep_${active.periodKey}_upi`;
      if (!draftState.ledger.some((e) => e.id === sweepId)) {
        draftState.ledger.push({
          id: sweepId,
          type: 'transfer',
          transferKind: 'rollover_sweep',
          fromBucket: 'upi',
          toBucket: 'savings',
          amountPaise: upiSwept,
          effectiveDate: active.endDate,
          periodKey: active.periodKey,
          note: `Auto-rollover UPI leftover to Savings (${active.periodKey})`,
          createdAt: closedAtIso,
          updatedAt: closedAtIso,
        });
      }
    }

    if (cashSweepBig > 0n) {
      const cashSwept = toSafePaiseNumber(cashSweepBig, 'Cash rollover sweep');
      const sweepId = `rollover_sweep_${active.periodKey}_cash`;
      if (!draftState.ledger.some((e) => e.id === sweepId)) {
        draftState.ledger.push({
          id: sweepId,
          type: 'transfer',
          transferKind: 'rollover_sweep',
          fromBucket: 'cash',
          toBucket: 'savings',
          amountPaise: cashSwept,
          effectiveDate: active.endDate,
          periodKey: active.periodKey,
          note: `Auto-rollover Cash leftover to Savings (${active.periodKey})`,
          createdAt: closedAtIso,
          updatedAt: closedAtIso,
        });
      }
    }

    const sweptPaise = toSafePaiseNumber(actualTotalSweepBig, 'Total rollover sweep');

    const postSweepBalances = computeBucketBalances(draftState.ledger);
    const cashflow = computePeriodCashflow(draftState.ledger, active.periodKey);

    let netSavedBig = 0n;
    for (const e of draftState.ledger) {
      if (e.periodKey === active.periodKey && e.type === 'transfer') {
        if (e.transferKind === 'save') netSavedBig += BigInt(e.amountPaise);
        else if (e.transferKind === 'withdraw_savings') netSavedBig -= BigInt(e.amountPaise);
      }
    }

    const eligibleLeftoverPaise = toSafePaiseNumber(reserveSafeSurplusBig, 'Eligible leftover');
    const carriedForwardPaise = toSafePaiseNumber(
      reserveSafeSurplusBig - BigInt(sweptPaise),
      'Carried forward leftover'
    );

    active.status = 'closed';
    active.rolloverApplied = true;
    active.rolloverSweptPaise = sweptPaise;
    active.closedAt = closedAtIso;
    active.summary = {
      periodKey: active.periodKey,
      startDate: active.startDate,
      endDate: active.endDate,
      rolloverModeApplied: draftState.settings.rolloverMode,
      capAppliedPaise: capBig !== null ? toSafePaiseNumber(capBig, 'Cap applied') : null,
      capAchieved:
        capBig !== null ? reserveSafeSurplusBig - actualTotalSweepBig <= capBig : null,
      allowancePaise: cashflow.allowancePaise,
      extraIncomePaise: cashflow.extraIncomePaise,
      variableExpensePaise: cashflow.variableExpensePaise,
      fixedExpensePaise: cashflow.fixedExpensePaise,
      refundPaise: cashflow.refundPaise,
      netSavedPaise: toSafePaiseNumber(netSavedBig > 0n ? netSavedBig : 0n, 'Summary net saved'),
      carriedUnpaidBillsPaise: toSafePaiseNumber(carriedUnpaidBig, 'Carried unpaid bills'),
      eligibleLeftoverPaise,
      sweptToSavingsPaise: sweptPaise,
      carriedForwardPaise,
      closingCashPaise: postSweepBalances.cash,
      closingUpiPaise: postSweepBalances.upi,
      closingSavingsPaise: postSweepBalances.savings,
    };

    closedPeriodKeys.push(active.periodKey);

    draftState.periods[nextKey] = nextPeriod;
    materializeRulesForPeriod(draftState, nextKey);

    if (nextDates.appliedPendingChange) {
      draftState.settings.cycleStartDay = nextDates.cycleStartDaySnapshot;
      draftState.settings.pendingCycleStartDay = null;
    }

    draftState.lastCompletedRolloverPeriodKey = active.periodKey;
    active = nextPeriod;
  }

  return {
    changed: closedPeriodKeys.length > 0,
    closedPeriodKeys,
    activePeriodKey: active.periodKey,
  };
}

// Backward-compatible alias for existing callers/tests
export const advancePeriodsCarryForward = advancePeriodsWithRollover;
