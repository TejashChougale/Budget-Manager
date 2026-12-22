import { buildRefundedByOriginalMap, reconcilePeriodExpenses, resolveTrackingStartDate } from './analytics.js';
import { computeBucketBalances, computePeriodCashflow } from './balances.js';
import { EXPENSE_CATEGORIES, LEDGER_ENTRY_TYPES } from './constants.js';
import { addDays, diffDays, getTodayLocal, getWeekdayIndex, parseCivilDate } from './dates.js';
import { computeUnpaidFixedTotal } from './fixedExpenses.js';
import { computeLeftoverForGoalTransfer, computeTotalAllocatedGoalsPaise } from './goals.js';
import { assertSafePaiseInt, formatPaiseINR, toSafePaiseNumber } from './money.js';
import { getActivePeriod, getSortedPeriods } from './periods.js';
import { calculateNextRecurringDueDate } from './recurring.js';
import { selectSplitSummary } from './splits.js';

export const MAX_RECURRING_PROJECTION_STEPS = 4096;
const MIN_ELAPSED_DAYS_FOR_PROJECTION = 3;
const MIN_SAMPLE_FOR_CATEGORY_OUTLIER = 4;
const MIN_SAMPLE_FOR_OVERALL_OUTLIER = 5;
const MIN_DAYS_FOR_DAY_OUTLIER = 4;
const MIN_OUTLIER_AMOUNT_PAISE = 50000n; // ₹500
const MIN_OUTLIER_DELTA_PAISE = 30000n; // ₹300 above median
const MIN_CATEGORY_DELTA_PAISE = 10000n; // ₹100 materiality threshold
const MIN_MATERIAL_CATEGORY_SHIFT_PAISE = 25000n; // ₹250 direct shift floor

function validateLedgerEntriesForInsights(ledger) {
  if (!Array.isArray(ledger)) {
    throw new TypeError('state.ledger must be an array');
  }
  for (let i = 0; i < ledger.length; i += 1) {
    const entry = ledger[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new TypeError(`Ledger entry at index ${i} must be an object`);
    }
    if (!LEDGER_ENTRY_TYPES.includes(entry.type)) {
      throw new TypeError(`Invalid entry type on "${entry.id ?? i}": "${entry.type}"`);
    }
    assertSafePaiseInt(entry.amountPaise, {
      allowZero: false,
      allowNegative: false,
      label: `entry(${entry.id ?? i}).amountPaise`,
    });
    parseCivilDate(entry.effectiveDate);
    parseCivilDate(entry.periodKey);
    if (
      (entry.type === 'expense' || entry.type === 'fixed_expense' || entry.type === 'refund') &&
      !EXPENSE_CATEGORIES.includes(entry.category)
    ) {
      throw new TypeError(`Invalid expense category on "${entry.id ?? i}": "${entry.category}"`);
    }
  }
}

function validatePeriodsForInsights(periods) {
  if (!periods || typeof periods !== 'object' || Array.isArray(periods)) {
    throw new TypeError('state.periods must be an object');
  }
  for (const period of Object.values(periods)) {
    if (!period || typeof period !== 'object') {
      throw new TypeError('Period record must be an object');
    }
    parseCivilDate(period.startDate);
    parseCivilDate(period.endDate);
    if (period.startDate > period.endDate) {
      throw new RangeError(`Period "${period.periodKey}" startDate exceeds endDate`);
    }
  }
}

function roundedPctBigInt(numBig, denBig) {
  if (denBig <= 0n) return null;
  const absNum = numBig < 0n ? -numBig : numBig;
  const roundedAbs = (absNum * 100n + denBig / 2n) / denBig;
  return Number(numBig < 0n ? -roundedAbs : roundedAbs);
}

function safeRatePctChange(currTotalBig, currDays, prevTotalBig, prevDays) {
  if (currDays <= 0 || prevDays <= 0 || prevTotalBig <= 0n) return null;
  const currScaled = currTotalBig * BigInt(prevDays);
  const prevScaled = prevTotalBig * BigInt(currDays);
  return roundedPctBigInt(currScaled - prevScaled, prevScaled);
}

function computeMedianBigInt(sortedValues) {
  const n = sortedValues.length;
  if (n === 0) return 0n;
  const mid = Math.floor(n / 2);
  if (n % 2 === 1) {
    return sortedValues[mid];
  }
  return (sortedValues[mid - 1] + sortedValues[mid]) / 2n;
}

function resolvePeriodDateBounds(state, period, ledger, today) {
  const totalPeriodDays = diffDays(period.startDate, period.endDate) + 1;
  const isClosed = period.status === 'closed';
  const effectiveEndDate = isClosed
    ? period.endDate
    : today < period.startDate
      ? period.startDate
      : today > period.endDate
        ? period.endDate
        : today;

  let effectiveStartDate = period.startDate;
  const trackingStart = resolveTrackingStartDate(state);
  if (
    trackingStart &&
    trackingStart > period.startDate &&
    trackingStart <= period.endDate &&
    trackingStart <= effectiveEndDate
  ) {
    effectiveStartDate = trackingStart;
  }

  for (const entry of ledger) {
    if (
      entry.periodKey === period.periodKey &&
      (entry.type === 'expense' || entry.type === 'fixed_expense') &&
      entry.effectiveDate >= period.startDate &&
      entry.effectiveDate <= effectiveEndDate &&
      entry.effectiveDate < effectiveStartDate
    ) {
      effectiveStartDate = entry.effectiveDate;
    }
  }

  if (isClosed) {
    const trackedSpan = diffDays(effectiveStartDate, effectiveEndDate) + 1;
    const activeElapsedDays = Math.max(1, Math.min(totalPeriodDays, trackedSpan));
    return {
      totalPeriodDays,
      activeElapsedDays,
      remainingDays: 0,
      effectiveStartDate,
      effectiveEndDate,
    };
  }

  const rawElapsed =
    today < period.startDate ? 0 : diffDays(effectiveStartDate, effectiveEndDate) + 1;
  const activeElapsedDays = Math.max(1, Math.min(totalPeriodDays, rawElapsed));
  const remainingDays = today > period.endDate ? 0 : Math.max(0, diffDays(today, period.endDate));

  return {
    totalPeriodDays,
    activeElapsedDays,
    remainingDays,
    effectiveStartDate,
    effectiveEndDate,
  };
}

function buildPostedRecurringSets(state, ledger) {
  const postedOccurrenceEntryIds = new Set();
  const processedRuleDateKeys = new Set();
  for (const occ of state.recurringOccurrences || []) {
    if (occ && occ.ruleId && occ.scheduledDate) {
      processedRuleDateKeys.add(`${occ.ruleId}\0${occ.scheduledDate}`);
    }
    if (occ && occ.status === 'posted' && occ.ledgerEntryId) {
      postedOccurrenceEntryIds.add(occ.ledgerEntryId);
    }
  }
  for (const entry of ledger) {
    if (entry.recurringRuleId && entry.recurringScheduledDate) {
      processedRuleDateKeys.add(`${entry.recurringRuleId}\0${entry.recurringScheduledDate}`);
    }
  }
  return { postedOccurrenceEntryIds, processedRuleDateKeys };
}

function computeUpcomingRecurringExpenseInPeriod(state, period, processedRuleDateKeys) {
  if (period.status !== 'active') {
    return {
      upcomingBig: 0n,
      upcomingCount: 0,
      overdueBacklogBig: 0n,
      overdueBacklogCount: 0,
      truncated: false,
      truncatedRuleIds: [],
    };
  }

  let upcomingBig = 0n;
  let upcomingCount = 0;
  let overdueBacklogBig = 0n;
  let overdueBacklogCount = 0;
  let truncated = false;
  const truncatedRuleIds = [];

  for (const rule of state.recurringRules || []) {
    if (
      !rule ||
      rule.status !== 'active' ||
      rule.kind !== 'expense' ||
      typeof rule.nextDueDate !== 'string'
    ) {
      continue;
    }
    parseCivilDate(rule.nextDueDate);
    assertSafePaiseInt(rule.amountPaise, {
      allowZero: false,
      allowNegative: false,
      label: `recurringRule(${rule.id}).amountPaise`,
    });

    const amtBig = BigInt(rule.amountPaise);
    let cursor = rule.nextDueDate;
    for (let step = 0; step < MAX_RECURRING_PROJECTION_STEPS && cursor <= period.endDate; step += 1) {
      const pairKey = `${rule.id}\0${cursor}`;
      if (!processedRuleDateKeys.has(pairKey)) {
        if (cursor < period.startDate) {
          overdueBacklogBig += amtBig;
          overdueBacklogCount += 1;
        } else {
          upcomingBig += amtBig;
          upcomingCount += 1;
        }
      }
      const next = calculateNextRecurringDueDate({
        frequency: rule.frequency,
        currentDueDate: cursor,
        anchorDay: rule.anchorDay,
      });
      if (next <= cursor) {
        truncated = true;
        truncatedRuleIds.push(rule.id);
        break;
      }
      cursor = next;
    }

    if (cursor <= period.endDate && !truncatedRuleIds.includes(rule.id)) {
      truncated = true;
      truncatedRuleIds.push(rule.id);
    }
  }

  return {
    upcomingBig,
    upcomingCount,
    overdueBacklogBig,
    overdueBacklogCount,
    truncated,
    truncatedRuleIds,
  };
}

function computePeriodSpendComposition(
  state,
  period,
  reconciled,
  refundedByOrig,
  postedOccurrenceEntryIds
) {
  const totalSpentBig = reconciled.cashBig + reconciled.upiBig;
  let linkedPaidFixedBig = 0n;
  let linkedPostedRecurringBig = 0n;
  let linkedDiscretionaryBig = 0n;
  const linkedDiscretionaryByCat = new Map();
  const linkedCommittedByCat = new Map();

  for (const entry of state.ledger) {
    if (entry.periodKey !== period.periodKey) continue;
    if (entry.type !== 'expense' && entry.type !== 'fixed_expense') continue;
    const grossBig = BigInt(entry.amountPaise);
    const refundedBig = refundedByOrig.get(entry.id) ?? 0n;
    const netBig = grossBig > refundedBig ? grossBig - refundedBig : 0n;
    if (netBig === 0n) continue;

    if (entry.type === 'fixed_expense') {
      linkedPaidFixedBig += netBig;
      linkedCommittedByCat.set(entry.category, (linkedCommittedByCat.get(entry.category) ?? 0n) + netBig);
    } else if (Boolean(entry.recurringRuleId) || postedOccurrenceEntryIds.has(entry.id)) {
      linkedPostedRecurringBig += netBig;
      linkedCommittedByCat.set(entry.category, (linkedCommittedByCat.get(entry.category) ?? 0n) + netBig);
    } else {
      linkedDiscretionaryBig += netBig;
      linkedDiscretionaryByCat.set(
        entry.category,
        (linkedDiscretionaryByCat.get(entry.category) ?? 0n) + netBig
      );
    }
  }

  // Reconcile any unlinked period refunds applied by reconcilePeriodExpenses() so parts equal totalSpentBig exactly
  const linkedSumBig = linkedPaidFixedBig + linkedPostedRecurringBig + linkedDiscretionaryBig;
  let unlinkedDeltaBig = linkedSumBig > totalSpentBig ? linkedSumBig - totalSpentBig : 0n;

  const takeFromDiscretionary =
    unlinkedDeltaBig < linkedDiscretionaryBig ? unlinkedDeltaBig : linkedDiscretionaryBig;
  const discretionarySpentBig = linkedDiscretionaryBig - takeFromDiscretionary;
  unlinkedDeltaBig -= takeFromDiscretionary;

  const takeFromRecurring =
    unlinkedDeltaBig < linkedPostedRecurringBig ? unlinkedDeltaBig : linkedPostedRecurringBig;
  const postedRecurringExpenseBig = linkedPostedRecurringBig - takeFromRecurring;
  unlinkedDeltaBig -= takeFromRecurring;

  const takeFromFixed = unlinkedDeltaBig < linkedPaidFixedBig ? unlinkedDeltaBig : linkedPaidFixedBig;
  const paidFixedBig = linkedPaidFixedBig - takeFromFixed;

  // Separate per-category reconciled spend cleanly into discretionary vs committed (fixed + recurring)
  const discretionaryCategorySums = new Map();
  const committedCategorySums = new Map();
  for (const cat of EXPENSE_CATEGORIES) {
    const reconciledCatBig = reconciled.categorySums.get(cat) ?? 0n;
    const rawDiscBig = linkedDiscretionaryByCat.get(cat) ?? 0n;
    const rawCommBig = linkedCommittedByCat.get(cat) ?? 0n;
    const rawTotalBig = rawDiscBig + rawCommBig;
    if (reconciledCatBig === 0n || rawTotalBig === 0n) continue;

    let catUnlinkedDelta = rawTotalBig > reconciledCatBig ? rawTotalBig - reconciledCatBig : 0n;
    const catTakeDisc = catUnlinkedDelta < rawDiscBig ? catUnlinkedDelta : rawDiscBig;
    const discCatBig = rawDiscBig - catTakeDisc;
    catUnlinkedDelta -= catTakeDisc;
    const catTakeComm = catUnlinkedDelta < rawCommBig ? catUnlinkedDelta : rawCommBig;
    const commCatBig = rawCommBig - catTakeComm;

    if (discCatBig > 0n) discretionaryCategorySums.set(cat, discCatBig);
    if (commCatBig > 0n) committedCategorySums.set(cat, commCatBig);
  }

  return {
    totalSpentBig,
    discretionarySpentBig,
    postedRecurringExpenseBig,
    paidFixedBig,
    discretionaryCategorySums,
    committedCategorySums,
  };
}

function computeSavingsSnapshotForPeriod(state, period, totalIncomeBig) {
  let savedBig = 0n;
  let withdrawnBig = 0n;
  let sweptBig = 0n;

  for (const entry of state.ledger || []) {
    if (entry.periodKey !== period.periodKey || entry.type !== 'transfer') continue;
    const amtBig = BigInt(entry.amountPaise);
    if (entry.transferKind === 'save') {
      savedBig += amtBig;
    } else if (entry.transferKind === 'withdraw_savings') {
      withdrawnBig += amtBig;
    } else if (entry.transferKind === 'rollover_sweep') {
      sweptBig += amtBig;
    }
  }

  const netManualSavedBig = savedBig > withdrawnBig ? savedBig - withdrawnBig : 0n;
  const netWithdrawnBig = withdrawnBig > savedBig ? withdrawnBig - savedBig : 0n;
  const savingsRatePct =
    totalIncomeBig > 0n
      ? Number((netManualSavedBig * 100n + totalIncomeBig / 2n) / totalIncomeBig)
      : null;

  return {
    savedTransfersBig: savedBig,
    withdrawnSavingsBig: withdrawnBig,
    netManualSavedBig,
    netWithdrawnBig,
    rolloverSweptBig: sweptBig,
    savingsRatePct,
  };
}

function computeWeekendWeekdayStats(state, period, ledger, reconciled, today) {
  const { effectiveStartDate, effectiveEndDate } = resolvePeriodDateBounds(state, period, ledger, today);
  let weekdayDays = 0;
  let weekendDays = 0;

  if (effectiveStartDate <= effectiveEndDate) {
    const span = diffDays(effectiveStartDate, effectiveEndDate) + 1;
    for (let i = 0; i < span; i += 1) {
      const wd = getWeekdayIndex(addDays(effectiveStartDate, i));
      if (wd === 0 || wd === 6) weekendDays += 1;
      else weekdayDays += 1;
    }
  }

  let weekdayTotalBig = 0n;
  let weekendTotalBig = 0n;
  for (const [wd, sumBig] of reconciled.weekdaySums.entries()) {
    if (wd === 0 || wd === 6) weekendTotalBig += sumBig;
    else weekdayTotalBig += sumBig;
  }

  const totalBig = weekdayTotalBig + weekendTotalBig;
  const weekdayAvgBig = weekdayDays > 0 ? weekdayTotalBig / BigInt(weekdayDays) : 0n;
  const weekendAvgBig = weekendDays > 0 ? weekendTotalBig / BigInt(weekendDays) : 0n;
  const weekendSharePct = totalBig > 0n ? roundedPctBigInt(weekendTotalBig, totalBig) ?? 0 : 0;

  const available = weekdayDays > 0 && weekendDays > 0 && totalBig >= 10000n;
  let dominant = null;
  if (available) {
    if (weekendAvgBig * 100n >= weekdayAvgBig * 125n && weekendAvgBig > 0n) {
      dominant = 'weekend';
    } else if (weekdayAvgBig * 100n >= weekendAvgBig * 125n && weekdayAvgBig > 0n) {
      dominant = 'weekday';
    } else {
      dominant = 'balanced';
    }
  }

  return {
    available,
    weekdayDays,
    weekendDays,
    weekdayTotalPaise: toSafePaiseNumber(weekdayTotalBig, 'Weekday spending'),
    weekendTotalPaise: toSafePaiseNumber(weekendTotalBig, 'Weekend spending'),
    weekdayAvgPaise: toSafePaiseNumber(weekdayAvgBig, 'Weekday daily average'),
    weekendAvgPaise: toSafePaiseNumber(weekendAvgBig, 'Weekend daily average'),
    weekendSharePct,
    dominant,
  };
}

function detectUnusualActivity(state, period, ledger, reconciled, refundedByOrig, postedOccurrenceEntryIds) {
  const byCategoryHistorical = new Map();
  const allHistoricalNet = [];
  const periodCandidates = [];

  for (const entry of ledger) {
    if (entry.type !== 'expense') continue;
    if (Boolean(entry.recurringRuleId) || postedOccurrenceEntryIds.has(entry.id)) continue;

    const grossBig = BigInt(entry.amountPaise);
    const refundedBig = refundedByOrig.get(entry.id) ?? 0n;
    const netBig = grossBig > refundedBig ? grossBig - refundedBig : 0n;
    if (netBig === 0n) continue;

    allHistoricalNet.push(netBig);
    let catList = byCategoryHistorical.get(entry.category);
    if (!catList) {
      catList = [];
      byCategoryHistorical.set(entry.category, catList);
    }
    catList.push(netBig);

    if (entry.periodKey === period.periodKey) {
      periodCandidates.push({ entry, netBig });
    }
  }

  const sortedAll = [...allHistoricalNet].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const sortedByCat = new Map();
  for (const [cat, vals] of byCategoryHistorical.entries()) {
    sortedByCat.set(cat, [...vals].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  }

  const unusualTransactions = [];
  for (const { entry, netBig } of periodCandidates) {
    if (netBig < MIN_OUTLIER_AMOUNT_PAISE) continue;
    const catSorted = sortedByCat.get(entry.category) ?? [];
    let scope = null;
    let baselineMedianBig = 0n;

    if (catSorted.length >= MIN_SAMPLE_FOR_CATEGORY_OUTLIER) {
      scope = 'category';
      baselineMedianBig = computeMedianBigInt(catSorted);
    } else if (sortedAll.length >= MIN_SAMPLE_FOR_OVERALL_OUTLIER) {
      scope = 'overall';
      baselineMedianBig = computeMedianBigInt(sortedAll);
    }
    if (!scope || baselineMedianBig <= 0n) continue;

    if (netBig >= baselineMedianBig * 2n && netBig - baselineMedianBig >= MIN_OUTLIER_DELTA_PAISE) {
      const ratioTimes10 = Number((netBig * 10n + baselineMedianBig / 2n) / baselineMedianBig);
      unusualTransactions.push({
        entryId: entry.id,
        category: entry.category,
        effectiveDate: entry.effectiveDate,
        note: entry.note || '',
        netAmountPaise: toSafePaiseNumber(netBig, 'Outlier transaction net amount'),
        baselineMedianPaise: toSafePaiseNumber(baselineMedianBig, 'Outlier baseline median'),
        ratioTimes10,
        scope,
      });
    }
  }

  unusualTransactions.sort(
    (a, b) =>
      b.netAmountPaise - a.netAmountPaise ||
      b.ratioTimes10 - a.ratioTimes10 ||
      b.effectiveDate.localeCompare(a.effectiveDate)
  );

  // Detect unusually high-spend days within selected period
  const activeDayValues = [...reconciled.dailyMap.values()]
    .map((d) => d.netBig)
    .filter((v) => v > 0n)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const dayMedianBig =
    activeDayValues.length >= MIN_DAYS_FOR_DAY_OUTLIER ? computeMedianBigInt(activeDayValues) : 0n;
  const unusualDays = [];
  const snapshots = state.dailyCapSnapshots || {};

  for (const [date, info] of reconciled.dailyMap.entries()) {
    const netBig = info.netBig;
    if (netBig < MIN_OUTLIER_AMOUNT_PAISE) continue;

    const capVal = snapshots[date];
    const hasSealedCap = typeof capVal === 'number' && Number.isSafeInteger(capVal) && capVal > 0;
    const isDaySpike =
      dayMedianBig > 0n &&
      netBig >= dayMedianBig * 2n &&
      netBig - dayMedianBig >= MIN_OUTLIER_DELTA_PAISE;
    const isCapSpike =
      hasSealedCap &&
      netBig * 100n >= BigInt(capVal) * 150n &&
      netBig - BigInt(capVal) >= MIN_OUTLIER_DELTA_PAISE;

    if (isDaySpike || isCapSpike) {
      const baselineBig = isDaySpike ? dayMedianBig : BigInt(capVal);
      const ratioTimes10 = Number((netBig * 10n + baselineBig / 2n) / baselineBig);
      unusualDays.push({
        date,
        amountPaise: toSafePaiseNumber(netBig, 'Outlier day spend'),
        baselinePaise: toSafePaiseNumber(baselineBig, 'Outlier day baseline'),
        ratioTimes10,
        reason: isDaySpike ? 'spike' : 'cap_exceeded',
      });
    }
  }

  unusualDays.sort((a, b) => b.amountPaise - a.amountPaise || b.date.localeCompare(a.date));

  const hasSufficientBaselineForOutliers =
    sortedAll.length >= MIN_SAMPLE_FOR_OVERALL_OUTLIER ||
    [...sortedByCat.values()].some((arr) => arr.length >= MIN_SAMPLE_FOR_CATEGORY_OUTLIER) ||
    activeDayValues.length >= MIN_DAYS_FOR_DAY_OUTLIER;

  return {
    unusualTransactions,
    unusualDays,
    hasSufficientBaselineForOutliers,
  };
}

function createZeroInsightsResult(today) {
  return {
    hasPeriod: false,
    hasData: false,
    periodKey: null,
    startDate: null,
    endDate: null,
    isActivePeriod: false,
    referenceDate: today,
    insufficiency: {
      hasPreviousPeriod: false,
      hasSufficientElapsedDaysForProjection: false,
      hasSufficientBaselineForOutliers: false,
      recurringProjectionTruncated: false,
      reasons: ['Complete onboarding and log expenses to generate Smart Spending Insights.'],
    },
    metrics: {
      totalSpentPaise: 0,
      discretionarySpentPaise: 0,
      postedRecurringExpensePaise: 0,
      paidFixedPaise: 0,
      unpaidFixedPaise: 0,
      upcomingDueRecurringExpensePaise: 0,
      totalCommittedPaise: 0,
      totalIncomePaise: 0,
      allowanceBaselinePaise: 0,
      dailyAveragePaise: 0,
      discretionaryDailyAveragePaise: 0,
      activeElapsedDays: 0,
      totalPeriodDays: 0,
      remainingDays: 0,
      projection: {
        available: false,
        projectedTotalSpentPaise: null,
        projectedDiscretionaryPaise: null,
        projectedVariancePaise: null,
        isProjectedOverspend: false,
      },
      periodComparison: {
        available: false,
        previousPeriodKey: null,
        previousTotalSpentPaise: null,
        previousDiscretionarySpentPaise: null,
        previousDailyAveragePaise: null,
        previousTotalDailyAveragePaise: null,
        dailyRateChangePct: null,
        direction: null,
        previousHasZeroSpend: false,
        previousHasZeroDiscretionarySpend: false,
      },
      categoryChanges: [],
      topCategories: [],
      unusualTransactions: [],
      unusualDays: [],
      weekendWeekday: {
        available: false,
        weekdayDays: 0,
        weekendDays: 0,
        weekdayTotalPaise: 0,
        weekendTotalPaise: 0,
        weekdayAvgPaise: 0,
        weekendAvgPaise: 0,
        weekendSharePct: 0,
        dominant: null,
      },
      walletDistribution: {
        cashSpentPaise: 0,
        upiSpentPaise: 0,
        cashPercent: 0,
        upiPercent: 0,
        cashPercentDelta: null,
      },
      savings: {
        netManualSavedPaise: 0,
        withdrawnFromSavingsPaise: 0,
        rolloverSweptPaise: 0,
        savingsTargetPaise: 0,
        savingsRatePct: null,
        previousSavingsRatePct: null,
        unallocatedSavingsPaise: 0,
        leftoverSurplusPaise: 0,
      },
      commitments: {
        paidFixedPaise: 0,
        unpaidFixedPaise: 0,
        postedRecurringExpensePaise: 0,
        upcomingDueRecurringExpensePaise: 0,
        upcomingDueRecurringCount: 0,
        overdueRecurringBacklogPaise: 0,
        overdueRecurringBacklogCount: 0,
        recurringProjectionTruncated: false,
        totalCommittedPaise: 0,
        previousTotalCommittedPaise: null,
        commitmentChangePaise: null,
        commitmentChangePct: null,
        recurringShareOfSpendPct: null,
        committedShareOfBaselinePct: null,
      },
    },
    cards: [],
  };
}

/**
 * Computes pure, deterministic Smart Spending Insights for a selected or active budget period.
 * Uses reconciled BigInt monetary sums, excludes transfers/savings/opening balances from expenses,
 * handles linked split refunds without double-counting, and normalizes partial-period rates.
 *
 * @param {object} state
 * @param {string | null} [periodKey]
 * @param {{
 *   today?: string | null,
 *   categoryLabels?: Record<string, string>,
 *   showPaise?: boolean
 * }} [options]
 */
export function computeSmartSpendingInsights(
  state,
  periodKey = null,
  { today = null, categoryLabels = {}, showPaise = false } = {}
) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    throw new TypeError('AppState must be an object');
  }
  const refToday = today === null || today === undefined ? getTodayLocal() : today;
  parseCivilDate(refToday);

  const ledger = state.ledger ?? [];
  validatePeriodsForInsights(state.periods ?? {});
  validateLedgerEntriesForInsights(ledger);

  const fmt = (p) => formatPaiseINR(p, { showPaise });
  const catLabel = (cat) => categoryLabels[cat] || cat;

  if (!state.onboardingCompleted || !state.periods || Object.keys(state.periods).length === 0) {
    return createZeroInsightsResult(refToday);
  }

  const targetKey = periodKey ?? getActivePeriod(state)?.periodKey ?? null;
  if (periodKey !== null && periodKey !== undefined && !state.periods[periodKey]) {
    throw new Error(`Period "${periodKey}" does not exist`);
  }
  const period = targetKey ? state.periods[targetKey] ?? null : null;
  if (!period) {
    return createZeroInsightsResult(refToday);
  }

  const reconciled = reconcilePeriodExpenses(state, period.periodKey);
  const refundedByOrig = buildRefundedByOriginalMap(ledger);
  const { postedOccurrenceEntryIds, processedRuleDateKeys } = buildPostedRecurringSets(state, ledger);

  const {
    totalPeriodDays,
    activeElapsedDays,
    remainingDays,
  } = resolvePeriodDateBounds(state, period, ledger, refToday);

  const composition = computePeriodSpendComposition(
    state,
    period,
    reconciled,
    refundedByOrig,
    postedOccurrenceEntryIds
  );

  const cashflow = computePeriodCashflow(ledger, period.periodKey);
  const totalIncomeBig = BigInt(cashflow.allowancePaise) + BigInt(cashflow.extraIncomePaise);
  const expectedAllowanceBig = BigInt(state.allowancePlan?.expectedMonthlyPaise ?? 0);
  const allowanceBaselineBig =
    expectedAllowanceBig > 0n ? expectedAllowanceBig : BigInt(cashflow.allowancePaise);

  const unpaidFixedPaise = computeUnpaidFixedTotal(state, period.periodKey);
  const unpaidFixedBig = BigInt(unpaidFixedPaise);
  const recurringProjection = computeUpcomingRecurringExpenseInPeriod(
    state,
    period,
    processedRuleDateKeys
  );
  const upcomingDueRecurringBig = recurringProjection.upcomingBig;

  const totalCommittedBig =
    composition.paidFixedBig +
    unpaidFixedBig +
    composition.postedRecurringExpenseBig +
    upcomingDueRecurringBig;

  const dailyAverageBig = composition.totalSpentBig / BigInt(activeElapsedDays);
  const discretionaryDailyAverageBig = composition.discretionarySpentBig / BigInt(activeElapsedDays);

  // Projection (active period only, once >= MIN_ELAPSED_DAYS_FOR_PROJECTION elapsed)
  const isActivePeriod = period.status === 'active';
  const hasSufficientElapsedDaysForProjection =
    isActivePeriod && activeElapsedDays >= MIN_ELAPSED_DAYS_FOR_PROJECTION;

  let projectedTotalSpentPaise = null;
  let projectedDiscretionaryPaise = null;
  let projectedVariancePaise = null;
  let isProjectedOverspend = false;

  if (hasSufficientElapsedDaysForProjection) {
    const halfElapsed = BigInt(activeElapsedDays) / 2n;
    const remainingDiscretionaryBig =
      (composition.discretionarySpentBig * BigInt(remainingDays) + halfElapsed) /
      BigInt(activeElapsedDays);
    const projectedDiscretionaryBig =
      composition.discretionarySpentBig + remainingDiscretionaryBig;
    const projectedTotalBig =
      composition.totalSpentBig +
      remainingDiscretionaryBig +
      unpaidFixedBig +
      upcomingDueRecurringBig;

    projectedDiscretionaryPaise = toSafePaiseNumber(projectedDiscretionaryBig, 'Projected discretionary spend');
    projectedTotalSpentPaise = toSafePaiseNumber(projectedTotalBig, 'Projected total spend');
    if (allowanceBaselineBig > 0n) {
      const varianceBig = allowanceBaselineBig - projectedTotalBig;
      projectedVariancePaise = toSafePaiseNumber(varianceBig, 'Projected variance');
      isProjectedOverspend = projectedTotalBig > allowanceBaselineBig;
    }
  }

  // Previous period comparison (normalized discretionary daily pace + separate commitment delta)
  const sortedPeriods = getSortedPeriods(state);
  const periodIdx = sortedPeriods.findIndex((p) => p.periodKey === period.periodKey);
  const prevPeriod = periodIdx > 0 ? sortedPeriods[periodIdx - 1] : null;
  const hasPreviousPeriod = Boolean(prevPeriod);

  let previousTotalSpentPaise = null;
  let previousDiscretionarySpentPaise = null;
  let previousDailyAveragePaise = null;
  let previousTotalDailyAveragePaise = null;
  let dailyRateChangePct = null;
  let periodDirection = null;
  let previousHasZeroSpend = false;
  let previousHasZeroDiscretionarySpend = false;
  let prevReconciled = null;
  let prevComposition = null;
  let prevElapsedDays = 1;
  let previousSavingsRatePct = null;
  let cashPercentDelta = null;
  let previousTotalCommittedPaise = null;
  let commitmentChangePaise = null;
  let commitmentChangePct = null;

  if (prevPeriod) {
    prevReconciled = reconcilePeriodExpenses(state, prevPeriod.periodKey);
    prevComposition = computePeriodSpendComposition(
      state,
      prevPeriod,
      prevReconciled,
      refundedByOrig,
      postedOccurrenceEntryIds
    );
    const prevTotalBig = prevComposition.totalSpentBig;
    const prevDiscBig = prevComposition.discretionarySpentBig;
    prevElapsedDays = resolvePeriodDateBounds(state, prevPeriod, ledger, refToday).activeElapsedDays;
    previousTotalSpentPaise = toSafePaiseNumber(prevTotalBig, 'Previous period spent');
    previousDiscretionarySpentPaise = toSafePaiseNumber(prevDiscBig, 'Previous discretionary spent');
    previousDailyAveragePaise = toSafePaiseNumber(
      prevDiscBig / BigInt(prevElapsedDays),
      'Previous discretionary daily avg'
    );
    previousTotalDailyAveragePaise = toSafePaiseNumber(
      prevTotalBig / BigInt(prevElapsedDays),
      'Previous total daily avg'
    );
    previousHasZeroSpend = prevTotalBig === 0n;
    previousHasZeroDiscretionarySpend = prevDiscBig === 0n;

    if (prevDiscBig > 0n) {
      dailyRateChangePct = safeRatePctChange(
        composition.discretionarySpentBig,
        activeElapsedDays,
        prevDiscBig,
        prevElapsedDays
      );
      if (dailyRateChangePct >= 5) periodDirection = 'up';
      else if (dailyRateChangePct <= -5) periodDirection = 'down';
      else periodDirection = 'flat';
    } else if (composition.discretionarySpentBig > 0n) {
      periodDirection = 'up';
    }

    const prevUnpaidFixedBig = BigInt(computeUnpaidFixedTotal(state, prevPeriod.periodKey));
    const prevUpcomingBig = computeUpcomingRecurringExpenseInPeriod(
      state,
      prevPeriod,
      processedRuleDateKeys
    ).upcomingBig;
    const prevCommittedBig =
      prevComposition.paidFixedBig +
      prevUnpaidFixedBig +
      prevComposition.postedRecurringExpenseBig +
      prevUpcomingBig;
    previousTotalCommittedPaise = toSafePaiseNumber(prevCommittedBig, 'Previous committed spend');
    commitmentChangePaise = toSafePaiseNumber(
      totalCommittedBig - prevCommittedBig,
      'Commitment cycle delta'
    );
    if (prevCommittedBig > 0n) {
      commitmentChangePct = roundedPctBigInt(totalCommittedBig - prevCommittedBig, prevCommittedBig);
    }

    const prevCashflow = computePeriodCashflow(ledger, prevPeriod.periodKey);
    const prevIncomeBig = BigInt(prevCashflow.allowancePaise) + BigInt(prevCashflow.extraIncomePaise);
    previousSavingsRatePct = computeSavingsSnapshotForPeriod(state, prevPeriod, prevIncomeBig).savingsRatePct;
  }

  // Category ranking & period-over-period variable/discretionary shifts
  const catOrder = new Map(EXPENSE_CATEGORIES.map((c, i) => [c, i]));
  const topCategories = [...reconciled.categorySums.entries()]
    .filter(([, amtBig]) => amtBig > 0n)
    .sort((a, b) => {
      if (a[1] !== b[1]) return a[1] > b[1] ? -1 : 1;
      return (catOrder.get(a[0]) ?? 999) - (catOrder.get(b[0]) ?? 999);
    })
    .map(([category, amtBig]) => ({
      category,
      amountPaise: toSafePaiseNumber(amtBig, `Category spend ${category}`),
      percent:
        composition.totalSpentBig > 0n
          ? roundedPctBigInt(amtBig, composition.totalSpentBig) ?? 0
          : 0,
    }));

  const categoryChanges = [];
  if (prevReconciled && prevComposition) {
    for (const category of EXPENSE_CATEGORIES) {
      const currCatBig = reconciled.categorySums.get(category) ?? 0n;
      const prevCatBig = prevReconciled.categorySums.get(category) ?? 0n;
      if (currCatBig === 0n && prevCatBig === 0n) continue;

      const currDiscCatBig = composition.discretionaryCategorySums.get(category) ?? 0n;
      const prevDiscCatBig = prevComposition.discretionaryCategorySums.get(category) ?? 0n;
      const currCommCatBig = composition.committedCategorySums.get(category) ?? 0n;
      const prevCommCatBig = prevComposition.committedCategorySums.get(category) ?? 0n;

      const currDiscDailyBig = currDiscCatBig / BigInt(activeElapsedDays);
      const prevDiscDailyBig = prevDiscCatBig / BigInt(prevElapsedDays);

      const currentPaise = toSafePaiseNumber(currCatBig, 'Current cat');
      const previousPaise = toSafePaiseNumber(prevCatBig, 'Previous cat');
      const currentDiscretionaryPaise = toSafePaiseNumber(currDiscCatBig, 'Current cat disc');
      const previousDiscretionaryPaise = toSafePaiseNumber(prevDiscCatBig, 'Previous cat disc');
      const currentCommittedPaise = toSafePaiseNumber(currCommCatBig, 'Current cat comm');
      const previousCommittedPaise = toSafePaiseNumber(prevCommCatBig, 'Previous cat comm');
      const currentDailyPaise = toSafePaiseNumber(currDiscDailyBig, 'Current cat disc daily');
      const previousDailyPaise = toSafePaiseNumber(prevDiscDailyBig, 'Previous cat disc daily');

      if (prevDiscCatBig === 0n) {
        let status = 'flat';
        if (currDiscCatBig >= MIN_MATERIAL_CATEGORY_SHIFT_PAISE) {
          status = prevCatBig === 0n ? 'new' : 'up';
        }
        categoryChanges.push({
          category,
          currentPaise,
          previousPaise,
          currentDiscretionaryPaise,
          previousDiscretionaryPaise,
          currentCommittedPaise,
          previousCommittedPaise,
          currentDailyPaise,
          previousDailyPaise,
          dailyRateChangePct: null,
          status,
        });
        continue;
      }

      const maxDiscCatBig = currDiscCatBig > prevDiscCatBig ? currDiscCatBig : prevDiscCatBig;
      const pct = safeRatePctChange(currDiscCatBig, activeElapsedDays, prevDiscCatBig, prevElapsedDays);
      let status = 'flat';
      if (maxDiscCatBig >= MIN_CATEGORY_DELTA_PAISE && pct !== null) {
        if (pct >= 15) status = 'up';
        else if (pct <= -15) status = 'down';
      }

      categoryChanges.push({
        category,
        currentPaise,
        previousPaise,
        currentDiscretionaryPaise,
        previousDiscretionaryPaise,
        currentCommittedPaise,
        previousCommittedPaise,
        currentDailyPaise,
        previousDailyPaise,
        dailyRateChangePct: pct,
        status,
      });
    }

    categoryChanges.sort((a, b) => {
      const deltaA = Math.abs(a.currentDailyPaise - a.previousDailyPaise);
      const deltaB = Math.abs(b.currentDailyPaise - b.previousDailyPaise);
      return (
        deltaB - deltaA ||
        b.currentDiscretionaryPaise - a.currentDiscretionaryPaise ||
        b.currentPaise - a.currentPaise ||
        a.category.localeCompare(b.category)
      );
    });
  }

  // Wallet distribution
  let cashPercent = 0;
  let upiPercent = 0;
  if (composition.totalSpentBig > 0n) {
    cashPercent = roundedPctBigInt(reconciled.cashBig, composition.totalSpentBig) ?? 0;
    upiPercent = 100 - cashPercent;
    if (prevReconciled) {
      const prevTotalBig = prevReconciled.cashBig + prevReconciled.upiBig;
      if (prevTotalBig > 0n) {
        const prevCashPct = roundedPctBigInt(prevReconciled.cashBig, prevTotalBig) ?? 0;
        cashPercentDelta = cashPercent - prevCashPct;
      }
    }
  }

  // Weekend vs weekday patterns & unusual activity
  const weekendWeekday = computeWeekendWeekdayStats(state, period, ledger, reconciled, refToday);
  const anomalies = detectUnusualActivity(
    state,
    period,
    ledger,
    reconciled,
    refundedByOrig,
    postedOccurrenceEntryIds
  );

  // Savings rate & goals opportunities
  const periodSavings = computeSavingsSnapshotForPeriod(state, period, totalIncomeBig);
  const rawGoals = state.savingsGoals || [];
  const incompleteGoals = rawGoals.filter((g) => (g.savedPaise ?? 0) < (g.targetPaise ?? 0));
  const balances = computeBucketBalances(ledger);
  const allocatedGoalsBig = BigInt(computeTotalAllocatedGoalsPaise(rawGoals));
  const totalSavingsWalletBig = BigInt(balances.savings);
  const unallocatedSavingsPaise = toSafePaiseNumber(
    totalSavingsWalletBig > allocatedGoalsBig ? totalSavingsWalletBig - allocatedGoalsBig : 0n,
    'Insights unallocated savings'
  );
  const leftoverSurplusPaise = isActivePeriod
    ? computeLeftoverForGoalTransfer(state).totalSurplusPaise
    : 0;

  const savingsTargetPaise = state.settings?.monthlySavingsTargetPaise ?? 0;
  const savingsTargetBig = BigInt(savingsTargetPaise);

  const totalSpentPaise = toSafePaiseNumber(composition.totalSpentBig, 'Period total spent');
  const discretionarySpentPaise = toSafePaiseNumber(composition.discretionarySpentBig, 'Discretionary spend');
  const postedRecurringExpensePaise = toSafePaiseNumber(composition.postedRecurringExpenseBig, 'Posted recurring spend');
  const paidFixedPaise = toSafePaiseNumber(composition.paidFixedBig, 'Paid fixed spend');
  const upcomingDueRecurringExpensePaise = toSafePaiseNumber(upcomingDueRecurringBig, 'Upcoming recurring spend');
  const overdueRecurringBacklogPaise = toSafePaiseNumber(
    recurringProjection.overdueBacklogBig,
    'Overdue recurring backlog'
  );
  const totalCommittedPaise = toSafePaiseNumber(totalCommittedBig, 'Total committed spend');
  const totalIncomePaise = toSafePaiseNumber(totalIncomeBig, 'Period income');
  const allowanceBaselinePaise = toSafePaiseNumber(allowanceBaselineBig, 'Allowance baseline');
  const dailyAveragePaise = toSafePaiseNumber(dailyAverageBig, 'Daily avg spend');
  const discretionaryDailyAveragePaise = toSafePaiseNumber(discretionaryDailyAverageBig, 'Discretionary daily avg');
  const cashSpentPaise = toSafePaiseNumber(reconciled.cashBig, 'Cash spent');
  const upiSpentPaise = toSafePaiseNumber(reconciled.upiBig, 'UPI spent');
  const netManualSavedPaise = toSafePaiseNumber(periodSavings.netManualSavedBig, 'Net manual saved');
  const withdrawnFromSavingsPaise = toSafePaiseNumber(periodSavings.withdrawnSavingsBig, 'Withdrawn savings');
  const rolloverSweptPaise = toSafePaiseNumber(periodSavings.rolloverSweptBig, 'Rollover swept');

  // Commitments ratio metrics
  const paidCommitmentsBig = composition.paidFixedBig + composition.postedRecurringExpenseBig;
  const recurringShareOfSpendPct =
    composition.totalSpentBig > 0n
      ? roundedPctBigInt(paidCommitmentsBig, composition.totalSpentBig)
      : null;
  const commitmentDenominatorBig =
    allowanceBaselineBig > 0n ? allowanceBaselineBig : totalIncomeBig;
  const committedShareOfBaselinePct =
    commitmentDenominatorBig > 0n
      ? roundedPctBigInt(totalCommittedBig, commitmentDenominatorBig)
      : null;

  // Data sufficiency tracking
  const insufficiencyReasons = [];
  if (
    composition.totalSpentBig === 0n &&
    totalCommittedBig === 0n &&
    recurringProjection.overdueBacklogBig === 0n
  ) {
    insufficiencyReasons.push('No expenses or commitments recorded in this period yet.');
  }
  if (!hasPreviousPeriod) {
    insufficiencyReasons.push('Period-over-period comparisons require at least one closed prior cycle.');
  } else if (previousHasZeroSpend) {
    insufficiencyReasons.push('Previous cycle had ₹0 spending, so percentage growth is omitted.');
  } else if (previousHasZeroDiscretionarySpend) {
    insufficiencyReasons.push('Previous cycle had ₹0 discretionary spending, so variable pace growth is omitted.');
  }
  if (isActivePeriod && !hasSufficientElapsedDaysForProjection) {
    insufficiencyReasons.push(`End-of-period projection unlocks after ${MIN_ELAPSED_DAYS_FOR_PROJECTION} active cycle days.`);
  }
  if (!anomalies.hasSufficientBaselineForOutliers) {
    insufficiencyReasons.push('Unusual spend detection unlocks once at least 5 variable expenses or 4 active spending days are logged.');
  }
  if (recurringProjection.truncated) {
    insufficiencyReasons.push(
      `Recurring projection reached the ${MAX_RECURRING_PROJECTION_STEPS}-interval safety limit (${recurringProjection.truncatedRuleIds.length} rule${recurringProjection.truncatedRuleIds.length === 1 ? '' : 's'}); advance or skip stale rules for full scheduling.`
    );
  }

  // Generate prioritized, explainable insight cards
  const cards = [];

  // 1. Actual overshoot or Active Projection
  if (allowanceBaselineBig > 0n && composition.totalSpentBig > allowanceBaselineBig) {
    const overPaise = toSafePaiseNumber(composition.totalSpentBig - allowanceBaselineBig, 'Budget overrun');
    cards.push({
      id: 'budget_exceeded',
      kind: 'warning',
      severity: 'danger',
      priority: 96,
      title: 'Budget Baseline Exceeded',
      summary: `Spent ${fmt(totalSpentPaise)} — ${fmt(overPaise)} above your ${fmt(allowanceBaselinePaise)} baseline.`,
      explanation: `Reconciled expenses (${fmt(totalSpentPaise)}, net of refunds and excluding transfers) have surpassed your period baseline of ${fmt(allowanceBaselinePaise)}.`,
      action: { label: 'Review Spending', route: 'history', historyPreset: { typeFilter: 'expense' } },
    });
  } else if (hasSufficientElapsedDaysForProjection && allowanceBaselineBig > 0n && projectedTotalSpentPaise !== null) {
    if (isProjectedOverspend && projectedVariancePaise !== null) {
      const overshootPaise = Math.abs(projectedVariancePaise);
      const pctOver = roundedPctBigInt(BigInt(overshootPaise), allowanceBaselineBig) ?? 0;
      if (overshootPaise >= 10000 && pctOver >= 5) {
        const remainingAllowanceBig = allowanceBaselineBig - composition.totalSpentBig - unpaidFixedBig - upcomingDueRecurringBig;
        const targetDailyPaise =
          remainingDays > 0 && remainingAllowanceBig > 0n
            ? toSafePaiseNumber(remainingAllowanceBig / BigInt(remainingDays), 'Target daily pace')
            : 0;
        const remainingCommittedPaise = toSafePaiseNumber(
          unpaidFixedBig + upcomingDueRecurringBig,
          'Remaining committed'
        );
        cards.push({
          id: 'projection_overspend',
          kind: 'warning',
          severity: 'warning',
          priority: 88,
          title: 'On Pace to Exceed Budget',
          summary: `Projected total ${fmt(projectedTotalSpentPaise)} (+${fmt(overshootPaise)} over ${fmt(allowanceBaselinePaise)}).`,
          explanation: `At your discretionary daily pace of ${fmt(discretionaryDailyAveragePaise)}/day over ${activeElapsedDays} active days plus ${fmt(remainingCommittedPaise)} in remaining bills/recurring dues across ${remainingDays} remaining days, trimming discretionary spend to ${fmt(targetDailyPaise)}/day keeps you within baseline.`,
          action: { label: 'View Budget & Bills', route: 'bills' },
        });
      }
    } else if (
      projectedVariancePaise !== null &&
      projectedVariancePaise > 0 &&
      composition.totalSpentBig > 0n
    ) {
      const settledCommittedPaise = toSafePaiseNumber(
        composition.paidFixedBig + composition.postedRecurringExpenseBig,
        'Settled committed'
      );
      const remainingCommittedPaise = toSafePaiseNumber(
        unpaidFixedBig + upcomingDueRecurringBig,
        'Remaining committed'
      );
      cards.push({
        id: 'projection_ontrack',
        kind: 'trend',
        severity: 'positive',
        priority: 46,
        title: 'Projected Under Budget',
        summary: `Tracking toward ${fmt(projectedTotalSpentPaise)} — leaving ~${fmt(projectedVariancePaise)} buffer.`,
        explanation: `Discretionary pace is ${fmt(discretionaryDailyAveragePaise)}/day over ${activeElapsedDays} active days, combined with ${fmt(settledCommittedPaise)} settled and ${fmt(remainingCommittedPaise)} remaining committed bills across this ${totalPeriodDays}-day cycle.`,
        action: null,
      });
    }
  }

  // 2. Unusual Transaction Spike
  if (anomalies.unusualTransactions.length > 0) {
    const topOutlier = anomalies.unusualTransactions[0];
    const ratioLabel = (topOutlier.ratioTimes10 / 10).toFixed(1).replace(/\.0$/, '');
    const catName = catLabel(topOutlier.category);
    cards.push({
      id: `unusual_tx_${topOutlier.entryId}`,
      kind: 'warning',
      severity: 'warning',
      priority: 80,
      title: `Unusual ${catName} Expense`,
      summary: `${fmt(topOutlier.netAmountPaise)} on ${topOutlier.effectiveDate} (${ratioLabel}x typical ${fmt(topOutlier.baselineMedianPaise)}).`,
      explanation: `After deducting linked refunds/split repayments, this ${topOutlier.scope === 'category' ? `${catName} transaction` : 'expense'} is ${ratioLabel}x higher than your historical median of ${fmt(topOutlier.baselineMedianPaise)}.`,
      action: {
        label: 'Inspect in History',
        route: 'history',
        historyPreset: { typeFilter: 'expense', categoryFilter: topOutlier.category },
      },
    });
  } else if (anomalies.unusualDays.length > 0) {
    const topDay = anomalies.unusualDays[0];
    const ratioLabel = (topDay.ratioTimes10 / 10).toFixed(1).replace(/\.0$/, '');
    cards.push({
      id: `unusual_day_${topDay.date}`,
      kind: 'pattern',
      severity: 'analytics',
      priority: 69,
      title: 'High-Spend Day Detected',
      summary: `${fmt(topDay.amountPaise)} spent on ${topDay.date} (${ratioLabel}x ${topDay.reason === 'cap_exceeded' ? 'daily limit' : 'typical day'}).`,
      explanation: `Reconciled daily spend on ${topDay.date} reached ${fmt(topDay.amountPaise)} vs a baseline of ${fmt(topDay.baselinePaise)}.`,
      action: {
        label: 'View Day Entries',
        route: 'history',
        historyPreset: { typeFilter: 'expense', fromDate: topDay.date, toDate: topDay.date },
      },
    });
  }

  // 3. Period-over-Period Normalized Discretionary Daily Pace Comparison
  if (
    prevPeriod &&
    !previousHasZeroDiscretionarySpend &&
    dailyRateChangePct !== null &&
    previousDailyAveragePaise !== null
  ) {
    const absPct = Math.abs(dailyRateChangePct);
    const currDiscDailyNum = toSafePaiseNumber(
      discretionaryDailyAverageBig,
      'Current discretionary daily avg'
    );
    const allowUpCard =
      !isActivePeriod ||
      activeElapsedDays >= MIN_ELAPSED_DAYS_FOR_PROJECTION ||
      composition.discretionarySpentBig >= MIN_OUTLIER_AMOUNT_PAISE;
    const allowDownCard =
      !isActivePeriod ||
      (activeElapsedDays >= MIN_ELAPSED_DAYS_FOR_PROJECTION &&
        composition.discretionarySpentBig > 0n);

    if (dailyRateChangePct >= 15 && allowUpCard) {
      cards.push({
        id: 'period_pace_up',
        kind: 'trend',
        severity: 'warning',
        priority: 76,
        title: 'Variable Spending Pace Increased',
        summary: `Daily discretionary burn is up +${absPct}% (${fmt(currDiscDailyNum)}/day vs ${fmt(previousDailyAveragePaise)}/day).`,
        explanation: `Compares discretionary expenses over ${activeElapsedDays} active days against ${prevElapsedDays} tracked days in the previous cycle (${fmt(previousDiscretionarySpentPaise)} variable), excluding lump-sum fixed and recurring bills.`,
        action: null,
      });
    } else if (dailyRateChangePct <= -15 && allowDownCard) {
      cards.push({
        id: 'period_pace_down',
        kind: 'trend',
        severity: 'positive',
        priority: 62,
        title: 'Variable Spending Pace Improved',
        summary: `Daily discretionary burn is down ${absPct}% (${fmt(currDiscDailyNum)}/day vs ${fmt(previousDailyAveragePaise)}/day).`,
        explanation: `Compares average daily discretionary spend over ${activeElapsedDays} active days against ${prevElapsedDays} tracked days in the previous cycle, excluding lump-sum fixed and recurring bills.`,
        action: null,
      });
    }
  }

  // 4. Category Variable Spike or Top Spending Driver
  const topSurge = categoryChanges.find((c) => {
    if (c.status === 'new') return true;
    if (c.status !== 'up') return false;
    return (
      !isActivePeriod ||
      activeElapsedDays >= MIN_ELAPSED_DAYS_FOR_PROJECTION ||
      c.currentDiscretionaryPaise >= Number(MIN_OUTLIER_AMOUNT_PAISE)
    );
  });
  if (topSurge) {
    const name = catLabel(topSurge.category);
    const hasBillsContext =
      topSurge.currentCommittedPaise > 0 || topSurge.previousCommittedPaise > 0;
    const summaryText =
      topSurge.status === 'new'
        ? `${fmt(topSurge.currentDiscretionaryPaise)} spent in ${name} (₹0 last cycle).`
        : topSurge.dailyRateChangePct !== null
          ? `${name} variable pace up +${topSurge.dailyRateChangePct}% (${fmt(topSurge.currentDailyPaise)}/day vs ${fmt(topSurge.previousDailyPaise)}/day).`
          : `${fmt(topSurge.currentDiscretionaryPaise)} variable spend added in ${name} (₹0 variable last cycle).`;
    cards.push({
      id: `category_shift_${topSurge.category}`,
      kind: 'trend',
      severity: 'warning',
      priority: 72,
      title: `${name} Spending ${topSurge.status === 'new' ? 'Added' : 'Rising'}`,
      summary: summaryText,
      explanation: `Variable ${name} spend reached ${fmt(topSurge.currentDiscretionaryPaise)} vs ${fmt(topSurge.previousDiscretionaryPaise)} in the prior cycle${hasBillsContext ? ` (${fmt(topSurge.currentPaise)} total including fixed/recurring bills)` : ''}.`,
      action: {
        label: `Filter ${name}`,
        route: 'history',
        historyPreset: { typeFilter: 'expense', categoryFilter: topSurge.category },
      },
    });
  } else if (topCategories.length > 0 && composition.totalSpentBig > 0n) {
    const leader = topCategories[0];
    const leaderName = catLabel(leader.category);
    cards.push({
      id: 'top_category_driver',
      kind: 'pattern',
      severity: leader.percent >= 50 ? 'warning' : 'analytics',
      priority: 52,
      title: `${leaderName} Leads Spending`,
      summary: `Accounts for ${leader.percent}% (${fmt(leader.amountPaise)}) of reconciled period expenses.`,
      explanation: `${leaderName} is your highest net expense category after deducting refunds and excluding non-expense wallet transfers.`,
      action: {
        label: `View ${leaderName}`,
        route: 'history',
        historyPreset: { typeFilter: 'expense', categoryFilter: leader.category },
      },
    });
  }

  // 5. Personalized Rule-Based Saving Suggestions & Savings Rate
  if (isActivePeriod && savingsTargetBig > periodSavings.netManualSavedBig && leftoverSurplusPaise >= 10000) {
    const shortfall = Number(savingsTargetBig - periodSavings.netManualSavedBig);
    const suggestedMove = Math.min(shortfall, leftoverSurplusPaise);
    cards.push({
      id: 'suggestion_meet_savings_target',
      kind: 'suggestion',
      severity: 'savings',
      priority: 74,
      title: 'Savings Target Opportunity',
      summary: `Move up to ${fmt(suggestedMove)} to close your ${fmt(shortfall)} savings target gap.`,
      explanation: `You saved ${fmt(Number(periodSavings.netManualSavedBig))} manually toward your ${fmt(savingsTargetPaise)} goal, while ${fmt(leftoverSurplusPaise)} remains safely above unpaid bills and protected reserve.`,
      action: { label: 'Transfer to Savings', route: 'dashboard' },
    });
  } else if (unallocatedSavingsPaise >= 10000 && incompleteGoals.length > 0) {
    const firstGoal = incompleteGoals[0];
    cards.push({
      id: 'suggestion_allocate_goal',
      kind: 'suggestion',
      severity: 'savings',
      priority: 66,
      title: 'Unallocated Savings Ready',
      summary: `${fmt(unallocatedSavingsPaise)} in Savings can fund "${firstGoal.name}".`,
      explanation: `Allocating unallocated Savings balance lets you track goal completion toward your ${fmt(firstGoal.targetPaise)} target without spending new cash.`,
      action: { label: 'Allocate to Goal', route: 'dashboard' },
    });
  }

  if (periodSavings.savingsRatePct !== null && (periodSavings.netManualSavedBig > 0n || periodSavings.rolloverSweptBig > 0n)) {
    cards.push({
      id: 'savings_rate_summary',
      kind: 'savings',
      severity: periodSavings.savingsRatePct >= 20 ? 'positive' : 'savings',
      priority: 58,
      title: 'Period Savings Rate',
      summary: `Saved ${periodSavings.savingsRatePct}% (${fmt(netManualSavedPaise)}) of period income${rolloverSweptPaise > 0 ? ` (+ ${fmt(rolloverSweptPaise)} rollover sweep)` : ''}.`,
      explanation: `Calculated from manual Save minus Withdrawals against ${fmt(totalIncomePaise)} period income; automated rollover sweeps are tracked separately so savings rate isn’t inflated.`,
      action: null,
    });
  }

  // 6. Recurring & Fixed Commitments Impact (+ Overdue Backlog kept separate)
  if (totalCommittedBig > 0n) {
    const shareText =
      committedShareOfBaselinePct !== null
        ? `${committedShareOfBaselinePct}% of baseline`
        : recurringShareOfSpendPct !== null
          ? `${recurringShareOfSpendPct}% of spent`
          : fmt(totalCommittedPaise);
    const remainingCommittedPaise = toSafePaiseNumber(
      unpaidFixedBig + upcomingDueRecurringBig,
      'Remaining committed obligations'
    );
    const deltaNote =
      commitmentChangePct !== null &&
      commitmentChangePaise !== null &&
      Math.abs(commitmentChangePct) >= 10 &&
      Math.abs(commitmentChangePaise) >= 10000
        ? ` Cycle commitments are ${commitmentChangePaise > 0 ? `+${commitmentChangePct}% (+${fmt(commitmentChangePaise)})` : `${commitmentChangePct}% (-${fmt(Math.abs(commitmentChangePaise))})`} vs the previous cycle (${fmt(previousTotalCommittedPaise)}).`
        : '';
    cards.push({
      id: 'commitments_impact',
      kind: 'recurring',
      severity: (committedShareOfBaselinePct ?? 0) >= 60 ? 'warning' : 'analytics',
      priority: 64,
      title: 'Fixed & Recurring Impact',
      summary: `${fmt(totalCommittedPaise)} committed (${shareText}) — ${fmt(remainingCommittedPaise)} still upcoming.`,
      explanation: `Includes ${fmt(paidFixedPaise)} paid fixed bills, ${fmt(unpaidFixedPaise)} unpaid reserved bills, ${fmt(postedRecurringExpensePaise)} confirmed recurring expenses, and ${fmt(upcomingDueRecurringExpensePaise)} upcoming recurring expenses scheduled in this cycle without double-counting.${deltaNote}`,
      action: { label: 'Manage Bills', route: 'bills' },
    });
  }

  if (isActivePeriod && recurringProjection.overdueBacklogCount > 0) {
    cards.push({
      id: 'overdue_recurring_backlog',
      kind: 'recurring',
      severity: 'warning',
      priority: 70,
      title: 'Overdue Recurring Obligations',
      summary: `${recurringProjection.overdueBacklogCount} prior-cycle recurring occurrence${recurringProjection.overdueBacklogCount === 1 ? '' : 's'} (${fmt(overdueRecurringBacklogPaise)}) still pending${recurringProjection.truncated ? ` (scan capped at ${MAX_RECURRING_PROJECTION_STEPS} intervals)` : ''}.`,
      explanation: `Kept separate from this cycle’s ${fmt(upcomingDueRecurringExpensePaise)} upcoming schedule so overdue history does not distort monthly projections. Confirming an overdue item posts it into the active cycle.`,
      action: { label: 'Manage Bills', route: 'bills' },
    });
  }

  // 7. Weekend vs Weekday Pattern
  if (weekendWeekday.available && (weekendWeekday.dominant === 'weekend' || weekendWeekday.dominant === 'weekday')) {
    const isWeekendHeavy = weekendWeekday.dominant === 'weekend';
    cards.push({
      id: 'weekend_weekday_pattern',
      kind: 'pattern',
      severity: 'analytics',
      priority: 48,
      title: isWeekendHeavy ? 'Higher Weekend Daily Spend' : 'Higher Weekday Daily Spend',
      summary: isWeekendHeavy
        ? `Weekends average ${fmt(weekendWeekday.weekendAvgPaise)}/day vs ${fmt(weekendWeekday.weekdayAvgPaise)}/day on weekdays.`
        : `Weekdays average ${fmt(weekendWeekday.weekdayAvgPaise)}/day vs ${fmt(weekendWeekday.weekendAvgPaise)}/day on weekends.`,
      explanation: `Computed across ${weekendWeekday.weekendDays} weekend and ${weekendWeekday.weekdayDays} weekday days in range (${weekendWeekday.weekendSharePct}% of total spend occurred on Sat–Sun).`,
      action: null,
    });
  }

  // 8. Wallet Split Distribution
  if (composition.totalSpentBig > 0n && (cashPercent >= 70 || upiPercent >= 70)) {
    const isCashDom = cashPercent >= 70;
    const domLabel = isCashDom ? 'Cash' : 'UPI';
    const domPct = isCashDom ? cashPercent : upiPercent;
    const domAmt = isCashDom ? cashSpentPaise : upiSpentPaise;
    cards.push({
      id: 'wallet_distribution',
      kind: 'pattern',
      severity: 'analytics',
      priority: 36,
      title: `${domLabel}-Primary Spending`,
      summary: `${domLabel} covers ${domPct}% (${fmt(domAmt)}) of period spending.`,
      explanation: `Reconciled Cash (${fmt(cashSpentPaise)}, ${cashPercent}%) vs UPI (${fmt(upiSpentPaise)}, ${upiPercent}%) excluding wallet-to-wallet transfers.`,
      action: {
        label: `Filter ${domLabel}`,
        route: 'history',
        historyPreset: { bucketFilter: isCashDom ? 'cash' : 'upi' },
      },
    });
  }

  // 9. Pending Friend Payback Suggestion
  const splitSummary = selectSplitSummary(state);
  if (isActivePeriod && splitSummary.totalOutstandingPaise >= 10000) {
    const openCount = splitSummary.items.filter((i) => i.derived.outstandingPaise > 0).length;
    cards.push({
      id: 'suggestion_collect_splits',
      kind: 'suggestion',
      severity: 'analytics',
      priority: 55,
      title: 'Pending Split Repayments',
      summary: `${fmt(splitSummary.totalOutstandingPaise)} recoverable across ${openCount} open split${openCount === 1 ? '' : 's'}.`,
      explanation: `Settling open friend repayments restores spendable Cash/UPI balance and offsets split share expenses once recorded.`,
      action: { label: 'Settle in Bills', route: 'bills' },
    });
  }

  cards.sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));

  return {
    hasPeriod: true,
    hasData:
      composition.totalSpentBig > 0n ||
      totalCommittedBig > 0n ||
      totalIncomeBig > 0n ||
      recurringProjection.overdueBacklogBig > 0n,
    periodKey: period.periodKey,
    startDate: period.startDate,
    endDate: period.endDate,
    isActivePeriod,
    referenceDate: refToday,
    insufficiency: {
      hasPreviousPeriod,
      hasSufficientElapsedDaysForProjection,
      hasSufficientBaselineForOutliers: anomalies.hasSufficientBaselineForOutliers,
      recurringProjectionTruncated: recurringProjection.truncated,
      reasons: insufficiencyReasons,
    },
    metrics: {
      totalSpentPaise,
      discretionarySpentPaise,
      postedRecurringExpensePaise,
      paidFixedPaise,
      unpaidFixedPaise,
      upcomingDueRecurringExpensePaise,
      totalCommittedPaise,
      totalIncomePaise,
      allowanceBaselinePaise,
      dailyAveragePaise,
      discretionaryDailyAveragePaise,
      activeElapsedDays,
      totalPeriodDays,
      remainingDays,
      projection: {
        available: hasSufficientElapsedDaysForProjection,
        projectedTotalSpentPaise,
        projectedDiscretionaryPaise,
        projectedVariancePaise,
        isProjectedOverspend,
      },
      periodComparison: {
        available: Boolean(
          prevPeriod && !previousHasZeroDiscretionarySpend && dailyRateChangePct !== null
        ),
        previousPeriodKey: prevPeriod?.periodKey ?? null,
        previousTotalSpentPaise,
        previousDiscretionarySpentPaise,
        previousDailyAveragePaise,
        previousTotalDailyAveragePaise,
        dailyRateChangePct,
        direction: periodDirection,
        previousHasZeroSpend,
        previousHasZeroDiscretionarySpend,
      },
      categoryChanges,
      topCategories,
      unusualTransactions: anomalies.unusualTransactions,
      unusualDays: anomalies.unusualDays,
      weekendWeekday,
      walletDistribution: {
        cashSpentPaise,
        upiSpentPaise,
        cashPercent,
        upiPercent,
        cashPercentDelta,
      },
      savings: {
        netManualSavedPaise,
        withdrawnFromSavingsPaise,
        rolloverSweptPaise,
        savingsTargetPaise,
        savingsRatePct: periodSavings.savingsRatePct,
        previousSavingsRatePct,
        unallocatedSavingsPaise,
        leftoverSurplusPaise,
      },
      commitments: {
        paidFixedPaise,
        unpaidFixedPaise,
        postedRecurringExpensePaise,
        upcomingDueRecurringExpensePaise,
        upcomingDueRecurringCount: recurringProjection.upcomingCount,
        overdueRecurringBacklogPaise,
        overdueRecurringBacklogCount: recurringProjection.overdueBacklogCount,
        recurringProjectionTruncated: recurringProjection.truncated,
        totalCommittedPaise,
        previousTotalCommittedPaise,
        commitmentChangePaise,
        commitmentChangePct,
        recurringShareOfSpendPct,
        committedShareOfBaselinePct,
      },
    },
    cards,
  };
}
