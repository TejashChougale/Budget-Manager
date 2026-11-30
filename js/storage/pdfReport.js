import { assertSafePaiseInt } from '../domain/money.js';
import { CATEGORY_LABELS, formatCivilDateHuman } from '../ui/formatters.js';

const PAGE_WIDTH = 595;
const PAGE_HEIGHT = 842;
const MARGIN_X = 44;
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN_X * 2;
const TOP_Y = 796;
const BOTTOM_Y = 58;

const inrWholeFormatter = new Intl.NumberFormat('en-IN');

/**
 * Formats integer paise using BigInt as ASCII "Rs. X,XX,XXX.XX" for standard PDF Type1 Helvetica.
 * @param {number} paise
 * @returns {string}
 */
export function formatPaisePDF(paise) {
  assertSafePaiseInt(paise, { allowZero: true, allowNegative: true, label: 'PDF paise' });
  const pBig = BigInt(paise);
  const isNegative = pBig < 0n;
  const absBig = isNegative ? -pBig : pBig;
  const wholeBig = absBig / 100n;
  const remBig = absBig % 100n;
  const formattedWhole = inrWholeFormatter.format(wholeBig);
  const decimals = remBig.toString().padStart(2, '0');
  return `${isNegative ? '-' : ''}Rs. ${formattedWhole}.${decimals}`;
}

/**
 * Sanitizes arbitrary user/domain strings to strict printable ASCII safe for WinAnsi PDF streams.
 * Prevents encoding errors or broken parentheses/backslashes inside Type1 Helvetica text operators.
 * @param {unknown} raw
 * @returns {string}
 */
export function sanitizePdfText(raw) {
  const normalized = String(raw ?? '')
    .replaceAll('₹', 'Rs. ')
    .replaceAll('→', '->')
    .replace(/[–—]/g, '-')
    .replaceAll('·', '-')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return normalized;
}

function escapePdfLiteral(text) {
  return sanitizePdfText(text)
    .replaceAll('\\', '\\\\')
    .replaceAll('(', '\\(')
    .replaceAll(')', '\\)');
}

function truncateText(text, maxChars) {
  const clean = sanitizePdfText(text);
  if (clean.length <= maxChars) return clean;
  if (maxChars <= 3) return clean.slice(0, maxChars);
  return `${clean.slice(0, maxChars - 3)}...`;
}

const FIXED_STATUS_LABELS = Object.freeze({
  paid: 'Paid',
  partial: 'Partial',
  pending: 'Pending',
  skipped: 'Skipped',
  carried_over: 'Carried Over',
});

/**
 * Generates an A4 multi-page PDF 1.4 binary document from buildMonthlyReportData() output.
 * Zero external dependencies; exact 20-byte /XRef offsets tracked directly from byte counts.
 *
 * @param {object} report
 * @returns {{ bytes: Uint8Array, blob: Blob, filename: string, pageCount: number, pdfAscii: string }}
 */
export function generateMonthlyReportPdf(report) {
  const pages = [];
  let currentCmds = [];
  let cursorY = TOP_Y;

  function startNewPage() {
    if (currentCmds.length > 0) {
      pages.push(currentCmds);
    }
    currentCmds = [];
    cursorY = TOP_Y;
  }

  function ensureSpace(heightPt) {
    if (cursorY - heightPt < BOTTOM_Y) {
      startNewPage();
    }
  }

  function drawText(x, y, text, { bold = false, size = 10, colorRgb = '0.06 0.09 0.16' } = {}) {
    const fontKey = bold ? '/F2' : '/F1';
    const literal = escapePdfLiteral(text);
    currentCmds.push(
      `BT ${fontKey} ${size} Tf ${colorRgb} rg 1 0 0 1 ${x} ${y} Tm (${literal}) Tj ET`
    );
  }

  function drawRightText(rightX, y, text, { bold = false, size = 10, colorRgb = '0.06 0.09 0.16' } = {}) {
    const clean = sanitizePdfText(text);
    // Approximate Helvetica character width (~0.52 * size) for clean right-column alignment
    const estWidth = Math.round(clean.length * size * (bold ? 0.54 : 0.50));
    const startX = Math.max(MARGIN_X, rightX - estWidth);
    drawText(startX, y, clean, { bold, size, colorRgb });
  }

  function drawDivider(y, colorRgb = '0.84 0.87 0.90') {
    currentCmds.push(
      `q ${colorRgb} RG 0.7 w ${MARGIN_X} ${y} m ${MARGIN_X + CONTENT_WIDTH} ${y} l S Q`
    );
  }

  function drawSectionHeader(title, subtitle = '') {
    ensureSpace(34);
    cursorY -= 6;
    drawText(MARGIN_X, cursorY, truncateText(title, 64), {
      bold: true,
      size: 11,
      colorRgb: '0.06 0.46 0.43',
    });
    if (subtitle) {
      drawRightText(MARGIN_X + CONTENT_WIDTH, cursorY, truncateText(subtitle, 46), {
        size: 8.5,
        colorRgb: '0.39 0.45 0.55',
      });
    }
    cursorY -= 6;
    drawDivider(cursorY);
    cursorY -= 14;
  }

  function drawKeyValueRow(label, value, { valueBold = false, valueColor = '0.06 0.09 0.16' } = {}) {
    ensureSpace(17);
    drawText(MARGIN_X, cursorY, truncateText(label, 54), { size: 9.5, colorRgb: '0.28 0.33 0.41' });
    drawRightText(MARGIN_X + CONTENT_WIDTH, cursorY, truncateText(value, 38), {
      bold: valueBold,
      size: 9.5,
      colorRgb: valueColor,
    });
    cursorY -= 15;
  }

  // Page 1 Header
  const statusLabel = report.status === 'closed' ? 'Closed Period' : 'Active Period';
  const periodRange = `${formatCivilDateHuman(report.startDate)} - ${formatCivilDateHuman(report.endDate)}`;
  drawText(MARGIN_X, cursorY, 'Budget Manager - Monthly Financial Report', {
    bold: true,
    size: 16,
    colorRgb: '0.06 0.09 0.16',
  });
  cursorY -= 18;
  drawText(
    MARGIN_X,
    cursorY,
    truncateText(`${report.monthYearLabel} (${periodRange}) | Status: ${statusLabel}`, 92),
    { size: 9.5, colorRgb: '0.28 0.33 0.41' }
  );
  cursorY -= 10;
  drawDivider(cursorY, '0.06 0.46 0.43');
  cursorY -= 16;

  // 1. Overview: Income, Expenses, Budget
  drawSectionHeader('1. Budget & Cashflow Overview', `Cycle Start Day ${report.cycleStartDay}`);
  drawKeyValueRow(
    report.expectedAllowancePaise > 0 ? 'Monthly Allowance Target' : 'Allowance Baseline',
    formatPaisePDF(report.allowanceBaselinePaise)
  );
  drawKeyValueRow('Received Allowance', formatPaisePDF(report.receivedAllowancePaise));
  drawKeyValueRow('Extra Income', formatPaisePDF(report.extraIncomePaise));
  drawKeyValueRow('Total Income (Allowance + Extra)', formatPaisePDF(report.totalIncomePaise), { valueBold: true });
  drawKeyValueRow('Total Eligible Expenses (Net of Refunds)', formatPaisePDF(report.totalExpensesPaise), { valueBold: true });
  drawKeyValueRow('Remaining Budget (Allowance - Expenses)', formatPaisePDF(report.remainingBudgetPaise), {
    valueBold: true,
    valueColor: report.remainingBudgetPaise < 0 ? '0.86 0.15 0.15' : '0.08 0.50 0.24',
  });
  if (report.rolloverSummary) {
    drawKeyValueRow(
      'Period Close Rollover',
      report.rolloverSummary.sweptToSavingsPaise > 0
        ? `Swept ${formatPaisePDF(report.rolloverSummary.sweptToSavingsPaise)} to Savings`
        : `Carried ${formatPaisePDF(report.rolloverSummary.carriedForwardPaise)} forward`
    );
  }
  cursorY -= 4;

  // 2. Payment Breakdown & Highlights
  drawSectionHeader('2. Payment Breakdown & Spending Peaks');
  if (!report.hasExpenses) {
    drawKeyValueRow('Expenses', 'No expenses in this period');
  } else {
    drawKeyValueRow(
      `Cash (${report.cashPercent}%) vs UPI (${report.upiPercent}%)`,
      `${formatPaisePDF(report.cashSpentPaise)} / ${formatPaisePDF(report.upiSpentPaise)}`,
      { valueBold: true }
    );
    drawKeyValueRow(
      'Top Spending Category',
      report.topCategory
        ? `${CATEGORY_LABELS[report.topCategory.category] || report.topCategory.category} (${formatPaisePDF(report.topCategory.amountPaise)})`
        : 'None'
    );
    drawKeyValueRow(
      'Highest Spending Day',
      report.highestSpendingDay
        ? `${formatCivilDateHuman(report.highestSpendingDay.date)} (${formatPaisePDF(report.highestSpendingDay.amountPaise)})`
        : 'None'
    );
    drawKeyValueRow(
      'Highest Spending Weekday',
      report.highestWeekday
        ? `${report.highestWeekday.weekdayName} (${formatPaisePDF(report.highestWeekday.amountPaise)})`
        : 'None'
    );
  }
  cursorY -= 4;

  // 3. Category-Wise Spending
  drawSectionHeader('3. Category-Wise Spending');
  if (report.categories.length === 0) {
    drawKeyValueRow('Categories', 'No category spending');
  } else {
    for (const cat of report.categories) {
      const catLabel = CATEGORY_LABELS[cat.category] || cat.category;
      drawKeyValueRow(catLabel, `${formatPaisePDF(cat.amountPaise)} (${cat.percent}%)`);
    }
  }
  cursorY -= 4;

  // 4. Daily Spending Summary
  drawSectionHeader('4. Daily Spending Summary');
  if (report.dailySummary.length === 0) {
    drawKeyValueRow('Daily Activity', 'No daily spending entries');
  } else {
    for (const day of report.dailySummary) {
      drawKeyValueRow(
        `${formatCivilDateHuman(day.date)} (${day.weekdayName.slice(0, 3)}, ${day.txCount} tx)`,
        formatPaisePDF(day.amountPaise)
      );
    }
  }
  cursorY -= 4;

  // 5. Fixed Monthly Bills Summary
  drawSectionHeader('5. Fixed Bills Summary');
  if (report.fixedBills.length === 0) {
    drawKeyValueRow('Fixed Bills', 'No scheduled fixed bills');
  } else {
    for (const bill of report.fixedBills) {
      const label = `${truncateText(bill.title, 28)} (${FIXED_STATUS_LABELS[bill.status] || bill.status})`;
      const val =
        bill.netPaidPaise > 0
          ? `Paid ${formatPaisePDF(bill.netPaidPaise)} / ${formatPaisePDF(bill.expectedAmountPaise)}`
          : `Expected ${formatPaisePDF(bill.expectedAmountPaise)}`;
      drawKeyValueRow(label, val);
    }
  }
  cursorY -= 4;

  // 6. Savings Goals Progress (Current Status)
  drawSectionHeader('6. Savings Goals Progress', 'Current Status (As of Report Generation)');
  drawKeyValueRow(
    'Total Savings Wallet / Unallocated',
    `${formatPaisePDF(report.savingsSnapshot.totalSavingsPaise)} / ${formatPaisePDF(report.savingsSnapshot.unallocatedSavingsPaise)}`
  );
  if (report.savingsSnapshot.goals.length === 0) {
    drawKeyValueRow('Savings Goals', 'No savings goals created.');
  } else {
    for (const goal of report.savingsSnapshot.goals) {
      const dueStr = goal.targetDate ? ` (Due ${formatCivilDateHuman(goal.targetDate)})` : '';
      drawKeyValueRow(
        `${truncateText(goal.name, 26)}${dueStr}`,
        `${formatPaisePDF(goal.savedPaise)} / ${formatPaisePDF(goal.targetPaise)} (${goal.percent}%)`
      );
    }
  }
  cursorY -= 4;

  // 7. Pending Friend Settlements (Current Status)
  drawSectionHeader('7. Pending Friend Settlements', 'Current Status (As of Report Generation)');
  if (report.pendingSettlements.items.length === 0) {
    drawKeyValueRow('Pending Paybacks', 'All settled (Rs. 0.00 pending)');
  } else {
    drawKeyValueRow(
      'Total Pending Owed to You',
      formatPaisePDF(report.pendingSettlements.totalOutstandingPaise),
      { valueBold: true }
    );
    for (const item of report.pendingSettlements.items) {
      const noteText = item.note ? ` - ${truncateText(item.note, 20)}` : '';
      drawKeyValueRow(
        `${truncateText(item.friendName, 22)} (${formatCivilDateHuman(item.effectiveDate)}${noteText})`,
        `${formatPaisePDF(item.outstandingPaise)} of ${formatPaisePDF(item.owedPaise)}`
      );
    }
  }

  if (currentCmds.length > 0) {
    pages.push(currentCmds);
  }
  if (pages.length === 0) {
    pages.push([]);
  }

  const pageCount = pages.length;
  const generatedLabel = report.generatedDate
    ? `Generated ${formatCivilDateHuman(report.generatedDate)}`
    : 'Generated from Budget Manager';

  for (let i = 0; i < pageCount; i += 1) {
    const cmds = pages[i];
    cmds.push(`q 0.84 0.87 0.90 RG 0.5 w ${MARGIN_X} 42 m ${MARGIN_X + CONTENT_WIDTH} 42 l S Q`);
    cmds.push(
      `BT /F1 8 Tf 0.45 0.50 0.58 rg 1 0 0 1 ${MARGIN_X} 28 Tm (${escapePdfLiteral(`Budget Manager | ${generatedLabel}`)}) Tj ET`
    );
    const pageText = `Page ${i + 1} of ${pageCount}`;
    const estW = Math.round(pageText.length * 8 * 0.5);
    cmds.push(
      `BT /F1 8 Tf 0.45 0.50 0.58 rg 1 0 0 1 ${MARGIN_X + CONTENT_WIDTH - estW} 28 Tm (${escapePdfLiteral(pageText)}) Tj ET`
    );
  }

  // Assemble deterministic PDF 1.4 objects with exact byte offsets
  const objects = [];
  const pageObjNums = [];

  // Obj 1: Catalog, Obj 2: Pages, Obj 3: Helvetica, Obj 4: Helvetica-Bold
  objects.push(null); // placeholder 1
  objects.push(null); // placeholder 2
  objects.push('3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>\nendobj\n');
  objects.push('4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>\nendobj\n');

  let nextObjNum = 5;
  for (let i = 0; i < pageCount; i += 1) {
    const pageObjNum = nextObjNum;
    const streamObjNum = nextObjNum + 1;
    nextObjNum += 2;
    pageObjNums.push(pageObjNum);

    const streamBody = `${pages[i].join('\n')}\n`;
    const streamByteLen = streamBody.length; // guaranteed 1-byte ASCII via sanitizePdfText

    objects.push(
      `${pageObjNum} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${streamObjNum} 0 R >>\nendobj\n`
    );
    objects.push(
      `${streamObjNum} 0 obj\n<< /Length ${streamByteLen} >>\nstream\n${streamBody}endstream\nendobj\n`
    );
  }

  objects[0] = '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n';
  objects[1] = `2 0 obj\n<< /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(' ')}] /Count ${pageCount} >>\nendobj\n`;

  const header = '%PDF-1.4\n%BM\n';
  const chunks = [header];
  const offsets = [0];
  let byteOffset = header.length;

  for (const objStr of objects) {
    offsets.push(byteOffset);
    chunks.push(objStr);
    byteOffset += objStr.length;
  }

  const xrefStart = byteOffset;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \r\n`;
  for (let i = 1; i < offsets.length; i += 1) {
    xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \r\n`;
  }
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  chunks.push(xref, trailer);

  const pdfAscii = chunks.join('');
  const encoder = new TextEncoder();
  const bytes = encoder.encode(pdfAscii);
  const blob = new Blob([bytes], { type: 'application/pdf' });
  const filename = `budget-manager-report-${report.startDate}.pdf`;

  return { bytes, blob, filename, pageCount, pdfAscii };
}
