import { assertSafePaiseInt, sumPaiseBigInt, toSafePaiseNumber } from './money.js';

/**
 * Deterministically derives payment totals, refund totals, settlement state, and canonical status
 * for a FixedExpenseInstance by replaying ledger events sorted by (effectiveDate, createdAt, id).
 *
 * @param {object} instance
 * @param {object[]} ledger
 * @returns {{
 *   paidAmountPaise: number,
 *   refundedAmountPaise: number,
 *   netPaidPaise: number,
 *   remainingUnpaidPaise: number,
 *   isSettled: boolean,
 *   status: 'pending' | 'partial' | 'paid' | 'skipped' | 'carried_over',
 *   linkedEntryIds: string[]
 * }}
 */
export function deriveFixedInstanceState(instance, ledger) {
  const expectedBig = BigInt(
    assertSafePaiseInt(instance.expectedAmountPaise, {
      allowZero: false,
      allowNegative: false,
      label: 'instance.expectedAmountPaise',
    })
  );

  const linkedPayments = [];
  const paymentIds = new Set();

  for (const entry of ledger) {
    if (entry.type === 'fixed_expense' && entry.instanceId === instance.instanceId) {
      linkedPayments.push(entry);
      paymentIds.add(entry.id);
    }
  }

  const linkedRefunds = [];
  for (const entry of ledger) {
    if (entry.type === 'refund' && entry.relatedEntryId && paymentIds.has(entry.relatedEntryId)) {
      linkedRefunds.push(entry);
    }
  }

  const paidBig = sumPaiseBigInt(linkedPayments, (e) => e.amountPaise, 'Fixed bill paid sum');
  const refundedBig = sumPaiseBigInt(linkedRefunds, (e) => e.amountPaise, 'Fixed bill refund sum');
  const netPaidBig = paidBig > refundedBig ? paidBig - refundedBig : 0n;

  const paidAmountPaise = toSafePaiseNumber(paidBig, 'paidAmountPaise');
  const refundedAmountPaise = toSafePaiseNumber(refundedBig, 'refundedAmountPaise');
  const netPaidPaise = toSafePaiseNumber(netPaidBig, 'netPaidPaise');

  const timeline = [];
  for (const p of linkedPayments) {
    timeline.push({
      kind: 'payment',
      effectiveDate: p.effectiveDate,
      createdAt: p.createdAt,
      id: p.id,
      amountPaise: p.amountPaise,
      settleOnPayment: Boolean(p.settleOnPayment),
    });
  }
  for (const r of linkedRefunds) {
    timeline.push({
      kind: 'refund',
      effectiveDate: r.effectiveDate,
      createdAt: r.createdAt,
      id: r.id,
      amountPaise: r.amountPaise,
      reopenFixedBill: Boolean(r.reopenFixedBill),
    });
  }
  if (instance.manualSettlement) {
    timeline.push({
      kind: 'manual_settle',
      effectiveDate: instance.manualSettlement.effectiveDate,
      createdAt: instance.manualSettlement.createdAt,
      id: instance.manualSettlement.id,
    });
  }

  timeline.sort((a, b) => {
    if (a.effectiveDate !== b.effectiveDate) return a.effectiveDate < b.effectiveDate ? -1 : 1;
    if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
    if (a.id !== b.id) return a.id < b.id ? -1 : 1;
    return 0;
  });

  let settled = false;
  let runningNet = 0n;

  for (const ev of timeline) {
    if (ev.kind === 'payment') {
      runningNet += BigInt(ev.amountPaise);
      if (runningNet >= expectedBig || ev.settleOnPayment) {
        settled = true;
      }
    } else if (ev.kind === 'manual_settle') {
      settled = true;
    } else if (ev.kind === 'refund') {
      runningNet -= BigInt(ev.amountPaise);
      if (ev.reopenFixedBill) {
        settled = runningNet >= expectedBig;
      }
    }
  }

  let isSettled = false;
  let status = 'pending';

  if (instance.isCarriedOver) {
    isSettled = false;
    status = 'carried_over';
  } else if (instance.isSkipped) {
    isSettled = true;
    status = 'skipped';
  } else if (netPaidBig >= expectedBig) {
    isSettled = true;
    status = 'paid';
  } else if (settled) {
    isSettled = true;
    status = 'paid';
  } else if (netPaidBig > 0n) {
    isSettled = false;
    status = 'partial';
  }

  const remainingUnpaidBig =
    status === 'pending' || status === 'partial'
      ? expectedBig > netPaidBig
        ? expectedBig - netPaidBig
        : 0n
      : 0n;

  return {
    paidAmountPaise,
    refundedAmountPaise,
    netPaidPaise,
    remainingUnpaidPaise: toSafePaiseNumber(remainingUnpaidBig, 'remainingUnpaidPaise'),
    isSettled,
    status,
    linkedEntryIds: linkedPayments.map((e) => e.id),
  };
}

/**
 * Computes total unpaid fixed commitment reservation F_unpaid for a given periodKey.
 * @param {object} state
 * @param {string} periodKey
 * @returns {number}
 */
export function computeUnpaidFixedTotal(state, periodKey) {
  const instances = state.fixedExpenseInstances?.[periodKey] ?? [];
  let totalBig = 0n;
  for (const instance of instances) {
    const derived = deriveFixedInstanceState(instance, state.ledger);
    totalBig += BigInt(derived.remainingUnpaidPaise);
  }
  return toSafePaiseNumber(totalBig, 'Unpaid fixed commitments');
}

/**
 * Creates a FixedExpenseInstance for a rule in targetPeriodKey.
 * @param {object} rule
 * @param {string} periodKey
 * @returns {object}
 */
export function createInstanceFromRule(rule, periodKey) {
  return {
    instanceId: `fxi_${periodKey}_${rule.id}`,
    ruleId: rule.id,
    periodKey,
    titleSnapshot: rule.title,
    expectedAmountPaise: rule.defaultAmountPaise,
    category: rule.category,
    preferredBucket: rule.preferredBucket,
    dueDay: rule.dueDay,
    isSkipped: false,
    manualSettlement: null,
    isCarriedOver: false,
    originPeriodKey: null,
  };
}

/**
 * Materializes missing active FixedExpenseRule instances into draftState.fixedExpenseInstances[periodKey].
 * Idempotent: skips rules that already have an instance in that period.
 * @param {object} draftState
 * @param {string} periodKey
 */
export function materializeRulesForPeriod(draftState, periodKey) {
  if (!draftState.fixedExpenseInstances[periodKey]) {
    draftState.fixedExpenseInstances[periodKey] = [];
  }
  const existing = draftState.fixedExpenseInstances[periodKey];
  const existingRuleIds = new Set(
    existing.filter((i) => i.ruleId !== null && i.originPeriodKey === null).map((i) => i.ruleId)
  );

  for (const rule of draftState.fixedExpenseRules) {
    if (!rule.isActive) continue;
    if (existingRuleIds.has(rule.id)) continue;
    existing.push(createInstanceFromRule(rule, periodKey));
  }
}

/**
 * Finds a FixedExpenseInstance anywhere in state.fixedExpenseInstances by instanceId.
 * @param {object} state
 * @param {string} instanceId
 * @returns {object | null}
 */
export function findFixedInstanceById(state, instanceId) {
  for (const list of Object.values(state.fixedExpenseInstances || {})) {
    for (const inst of list) {
      if (inst.instanceId === instanceId) return inst;
    }
  }
  return null;
}
