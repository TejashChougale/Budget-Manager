import { assertSafePaiseInt, sumPaiseBigInt, toSafePaiseNumber } from './money.js';

/**
 * Derives repaidPaise, outstandingPaise, and status for a SplitRecord strictly from ledger refunds.
 * Never mutates counters separately from the ledger.
 *
 * @param {object} split
 * @param {object[]} ledger
 * @returns {{
 *   repaidPaise: number,
 *   outstandingPaise: number,
 *   status: 'open' | 'partial' | 'settled',
 *   repaymentEntries: object[]
 * }}
 */
export function deriveSplitRecordState(split, ledger) {
  const owedBig = BigInt(
    assertSafePaiseInt(split.owedPaise, {
      allowZero: false,
      allowNegative: false,
      label: 'split.owedPaise',
    })
  );

  const repaymentEntries = [];
  for (const entry of ledger) {
    if (
      entry.type === 'refund' &&
      entry.relatedEntryId === split.sourceEntryId &&
      entry.splitId === split.id
    ) {
      repaymentEntries.push(entry);
    }
  }

  const repaidBig = sumPaiseBigInt(
    repaymentEntries,
    (e) => e.amountPaise,
    `Split(${split.id}) repayments`
  );

  const outstandingBig = owedBig > repaidBig ? owedBig - repaidBig : 0n;
  const repaidPaise = toSafePaiseNumber(repaidBig, 'Split repaidPaise');
  const outstandingPaise = toSafePaiseNumber(outstandingBig, 'Split outstandingPaise');

  let status = 'open';
  if (outstandingPaise === 0) status = 'settled';
  else if (repaidPaise > 0) status = 'partial';

  return {
    repaidPaise,
    outstandingPaise,
    status,
    repaymentEntries,
  };
}

/**
 * Returns total outstanding split receivables and enriched split view objects.
 * @param {object} state
 * @returns {{ totalOwedPaise: number, totalRepaidPaise: number, totalOutstandingPaise: number, items: Array<{ split: object, sourceEntry: object | null, derived: object }> }}
 */
export function selectSplitSummary(state) {
  const splits = state.splitRecords || [];
  let totalOwedBig = 0n;
  let totalRepaidBig = 0n;
  let totalOutstandingBig = 0n;

  const byId = new Map(state.ledger.map((e) => [e.id, e]));
  const items = [];

  for (const split of splits) {
    const derived = deriveSplitRecordState(split, state.ledger);
    totalOwedBig += BigInt(split.owedPaise);
    totalRepaidBig += BigInt(derived.repaidPaise);
    totalOutstandingBig += BigInt(derived.outstandingPaise);
    items.push({
      split,
      sourceEntry: byId.get(split.sourceEntryId) ?? null,
      derived,
    });
  }

  items.sort((a, b) => {
    const aOpen = a.derived.outstandingPaise > 0 ? 0 : 1;
    const bOpen = b.derived.outstandingPaise > 0 ? 0 : 1;
    if (aOpen !== bOpen) return aOpen - bOpen;
    if (a.split.effectiveDate !== b.split.effectiveDate) {
      return a.split.effectiveDate > b.split.effectiveDate ? -1 : 1;
    }
    return a.split.createdAt > b.split.createdAt ? -1 : 1;
  });

  return {
    totalOwedPaise: toSafePaiseNumber(totalOwedBig, 'Total owed splits'),
    totalRepaidPaise: toSafePaiseNumber(totalRepaidBig, 'Total repaid splits'),
    totalOutstandingPaise: toSafePaiseNumber(totalOutstandingBig, 'Total outstanding splits'),
    items,
  };
}
