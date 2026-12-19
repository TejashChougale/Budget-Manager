import { prefersReducedMotion } from './animate.js';
import { el } from './dom.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

const DONUT_PALETTE = Object.freeze([
  'var(--color-primary)',
  'var(--color-wallet-upi)',
  'var(--color-wallet-cash-bar)',
  'var(--color-negative)',
  'var(--color-text-muted)',
  'var(--color-warning-solid)',
]);

function svgEl(tag, attrs = {}, ...children) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null) continue;
    node.setAttribute(k, String(v));
  }
  for (const child of children) {
    if (child) node.appendChild(child);
  }
  return node;
}

function formatCompactINR(paise) {
  const absRs = Math.abs(paise) / 100;
  const sign = paise < 0 ? '-' : '';
  if (absRs >= 100000) return `${sign}₹${(absRs / 100000).toFixed(1)}L`;
  if (absRs >= 1000) return `${sign}₹${(absRs / 1000).toFixed(absRs >= 10000 ? 0 : 1)}k`;
  return `${sign}₹${Math.round(absRs)}`;
}

/**
 * Creates a progressive circular utilization ring SVG widget.
 * @param {{
 *   percent: number,
 *   centerText?: string,
 *   sublabel?: string,
 *   tone?: 'normal' | 'warning' | 'danger',
 *   ariaLabel: string,
 *   animate?: boolean
 * }} opts
 */
export function createSpendingRing({
  percent,
  centerText,
  sublabel = 'Used',
  tone = 'normal',
  ariaLabel,
  animate = true,
}) {
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  const r = 34;
  const circumference = Number((2 * Math.PI * r).toFixed(2));
  const targetOffset = Number((circumference * (1 - clamped / 100)).toFixed(2));

  const arcClass =
    tone === 'danger'
      ? 'spending-ring__arc spending-ring__arc--danger'
      : tone === 'warning'
        ? 'spending-ring__arc spending-ring__arc--warning'
        : 'spending-ring__arc';

  const shouldSweep = animate && !prefersReducedMotion() && !globalThis.__BUDGET_MANAGER_TEST_MODE__;
  const arcCircle = svgEl('circle', {
    class: arcClass,
    cx: 42,
    cy: 42,
    r,
    'stroke-dasharray': circumference,
    'stroke-dashoffset': shouldSweep ? circumference : targetOffset,
  });

  if (shouldSweep && typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (arcCircle.isConnected) {
          arcCircle.style.strokeDashoffset = String(targetOffset);
        }
      });
    });
  }

  const svg = svgEl(
    'svg',
    { class: 'spending-ring__svg', viewBox: '0 0 84 84', 'aria-hidden': 'true' },
    svgEl('circle', { class: 'spending-ring__track', cx: 42, cy: 42, r }),
    arcCircle
  );

  return el(
    'div',
    { class: 'spending-ring', role: 'img', 'aria-label': ariaLabel },
    svg,
    el(
      'div',
      { class: 'spending-ring__center' },
      el('span', { className: 'spending-ring__pct tabular' }, centerText ?? `${clamped}%`),
      el('span', { className: 'spending-ring__sub' }, sublabel)
    )
  );
}

/**
 * Renders a grouped Income vs Expense vs Saved bar chart using crisp theme-aware SVG.
 * @param {{
 *   periods: Array<{ label: string, incomePaise: number, expensePaise: number, savedPaise: number }>,
 *   fmt: (p: number) => string,
 *   emptyText?: string
 * }} opts
 */
export function createIncomeExpenseBarChart({ periods, fmt, emptyText = 'No cashflow activity recorded yet.' }) {
  if (!periods || periods.length === 0) {
    return el('p', { className: 'empty-hint' }, emptyText);
  }

  let maxVal = 0;
  for (const p of periods) {
    maxVal = Math.max(maxVal, p.incomePaise, p.expensePaise, p.savedPaise);
  }
  if (maxVal === 0) {
    return el('p', { className: 'empty-hint' }, emptyText);
  }

  const latest = periods[periods.length - 1];
  const readoutLabel = el('span', {}, `${latest.label}`);
  const readoutValues = el(
    'strong',
    { className: 'tabular' },
    `In ${fmt(latest.incomePaise)} · Out ${fmt(latest.expensePaise)} · Saved ${fmt(latest.savedPaise)}`
  );
  const tooltipBar = el('div', { className: 'chart-tooltip-bar' }, readoutLabel, readoutValues);

  const width = 460;
  const height = 168;
  const padLeft = 44;
  const padRight = 10;
  const padTop = 12;
  const padBottom = 26;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const svg = svgEl('svg', {
    class: 'chart-svg',
    viewBox: `0 0 ${width} ${height}`,
    role: 'img',
    'aria-label': `Income, expenses, and savings comparison across ${periods.length} ${periods.length === 1 ? 'period' : 'periods'}`,
  });

  // Gridlines + Y-axis labels
  for (const frac of [0, 0.5, 1]) {
    const y = Number((padTop + plotH * (1 - frac)).toFixed(1));
    svg.appendChild(svgEl('line', { class: 'chart-grid-line', x1: padLeft, y1: y, x2: width - padRight, y2: y }));
    const lbl = svgEl('text', {
      class: 'chart-axis-label tabular',
      x: padLeft - 6,
      y: y + 3,
      'text-anchor': 'end',
    });
    lbl.textContent = formatCompactINR(Math.round(maxVal * frac));
    svg.appendChild(lbl);
  }

  const slotW = plotW / periods.length;
  const innerGroupW = Math.min(82, slotW * 0.72);
  const barW = Math.max(8, Math.min(22, (innerGroupW - 8) / 3));
  let barSeq = 0;

  periods.forEach((p, idx) => {
    const cx = padLeft + slotW * idx + slotW / 2;
    const series = [
      { key: 'income', val: p.incomePaise, fill: 'var(--color-chart-income)', name: 'Income' },
      { key: 'expense', val: p.expensePaise, fill: 'var(--color-chart-expense)', name: 'Expenses' },
      { key: 'saved', val: p.savedPaise, fill: 'var(--color-chart-savings)', name: 'Saved' },
    ];
    const totalW = barW * series.length + 4 * (series.length - 1);
    const startX = cx - totalW / 2;

    const groupNode = svgEl('g', {
      class: 'chart-bar-group',
      tabindex: '0',
      role: 'group',
      'aria-label': `${p.label}: Income ${fmt(p.incomePaise)}, Expenses ${fmt(p.expensePaise)}, Saved ${fmt(p.savedPaise)}`,
    });

    const updateReadout = () => {
      readoutLabel.textContent = p.label;
      readoutValues.textContent = `In ${fmt(p.incomePaise)} · Out ${fmt(p.expensePaise)} · Saved ${fmt(p.savedPaise)}`;
    };
    groupNode.addEventListener('mouseenter', updateReadout);
    groupNode.addEventListener('focus', updateReadout);

    series.forEach((s, sIdx) => {
      const h = s.val > 0 ? Math.max(3, (s.val / maxVal) * plotH) : 0;
      const rect = svgEl('rect', {
        class: 'chart-bar-rect',
        x: Number((startX + sIdx * (barW + 4)).toFixed(1)),
        y: Number((padTop + plotH - h).toFixed(1)),
        width: Number(barW.toFixed(1)),
        height: Number(h.toFixed(1)),
        rx: 3,
        fill: s.fill,
      });
      rect.style.setProperty('--bar-index', String(barSeq++));
      groupNode.appendChild(rect);
    });

    const xLabel = svgEl('text', {
      class: 'chart-axis-label',
      x: Number(cx.toFixed(1)),
      y: height - 6,
      'text-anchor': 'middle',
    });
    xLabel.textContent = p.label;
    groupNode.appendChild(xLabel);
    svg.appendChild(groupNode);
  });

  const legend = el(
    'div',
    { className: 'chart-legend' },
    el('span', { className: 'chart-legend__item' }, el('span', { className: 'chart-legend__dot', style: 'background: var(--color-chart-income)' }), 'Income'),
    el('span', { className: 'chart-legend__item' }, el('span', { className: 'chart-legend__dot', style: 'background: var(--color-chart-expense)' }), 'Expenses'),
    el('span', { className: 'chart-legend__item' }, el('span', { className: 'chart-legend__dot', style: 'background: var(--color-chart-savings)' }), 'Saved')
  );

  return el(
    'div',
    { className: 'chart-svg-wrap' },
    legend,
    el('div', { style: 'margin-top: 0.45rem' }, svg),
    tooltipBar
  );
}

/**
 * Renders daily net spending trend bars for a budget period with optional daily limit line.
 * @param {{
 *   days: Array<{ date: string, label: string, weekdayName: string, amountPaise: number, txCount: number }>,
 *   dailyCapPaise?: number | null,
 *   fmt: (p: number) => string
 * }} opts
 */
export function createDailySpendingChart({ days, dailyCapPaise = null, fmt }) {
  if (!days || days.length === 0) {
    return el('p', { className: 'empty-hint' }, 'Daily trend appears once expenses are recorded in this period.');
  }

  let peak = days[0];
  let maxVal = 0;
  for (const d of days) {
    if (d.amountPaise > maxVal) {
      maxVal = d.amountPaise;
      peak = d;
    }
  }
  const showCapLine = Number.isInteger(dailyCapPaise) && dailyCapPaise > 0 && dailyCapPaise <= maxVal * 1.8;
  const chartCeiling = Math.max(1, showCapLine ? Math.max(maxVal, dailyCapPaise) : maxVal);

  const readoutLeft = el('span', {}, `Peak: ${peak.label} (${peak.weekdayName.slice(0, 3)})`);
  const readoutRight = el('strong', { className: 'tabular' }, `${fmt(peak.amountPaise)} · ${peak.txCount} tx`);
  const tooltipBar = el('div', { className: 'chart-tooltip-bar' }, readoutLeft, readoutRight);

  const width = 460;
  const height = 160;
  const padLeft = 44;
  const padRight = 10;
  const padTop = 12;
  const padBottom = 24;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const svg = svgEl('svg', {
    class: 'chart-svg',
    viewBox: `0 0 ${width} ${height}`,
    role: 'img',
    'aria-label': `Daily spending trend across ${days.length} active spending days`,
  });

  for (const frac of [0, 0.5, 1]) {
    const y = Number((padTop + plotH * (1 - frac)).toFixed(1));
    svg.appendChild(svgEl('line', { class: 'chart-grid-line', x1: padLeft, y1: y, x2: width - padRight, y2: y }));
    const lbl = svgEl('text', {
      class: 'chart-axis-label tabular',
      x: padLeft - 6,
      y: y + 3,
      'text-anchor': 'end',
    });
    lbl.textContent = formatCompactINR(Math.round(chartCeiling * frac));
    svg.appendChild(lbl);
  }

  if (showCapLine) {
    const capY = Number((padTop + plotH * (1 - dailyCapPaise / chartCeiling)).toFixed(1));
    svg.appendChild(svgEl('line', { class: 'chart-ref-line', x1: padLeft, y1: capY, x2: width - padRight, y2: capY }));
  }

  const slotW = plotW / days.length;
  const barW = Math.max(4, Math.min(26, slotW * 0.68));
  const labelStride = Math.max(1, Math.ceil(days.length / 7));

  days.forEach((d, idx) => {
    const cx = padLeft + slotW * idx + slotW / 2;
    const h = d.amountPaise > 0 ? Math.max(3, (d.amountPaise / chartCeiling) * plotH) : 0;
    const isOverCap = showCapLine && d.amountPaise > dailyCapPaise;

    const group = svgEl('g', {
      class: 'chart-bar-group',
      tabindex: '0',
      role: 'group',
      'aria-label': `${d.label}: ${fmt(d.amountPaise)} across ${d.txCount} transactions`,
    });

    const onSelect = () => {
      readoutLeft.textContent = `${d.label} (${d.weekdayName.slice(0, 3)})`;
      readoutRight.textContent = `${fmt(d.amountPaise)} · ${d.txCount} ${d.txCount === 1 ? 'entry' : 'entries'}`;
    };
    group.addEventListener('mouseenter', onSelect);
    group.addEventListener('focus', onSelect);

    const rect = svgEl('rect', {
      class: 'chart-bar-rect',
      x: Number((cx - barW / 2).toFixed(1)),
      y: Number((padTop + plotH - h).toFixed(1)),
      width: Number(barW.toFixed(1)),
      height: Number(h.toFixed(1)),
      rx: 3,
      fill: isOverCap ? 'var(--color-chart-expense)' : 'var(--color-primary)',
    });
    rect.style.setProperty('--bar-index', String(idx));
    group.appendChild(rect);

    if (idx % labelStride === 0 || idx === days.length - 1) {
      const txt = svgEl('text', {
        class: 'chart-axis-label',
        x: Number(cx.toFixed(1)),
        y: height - 6,
        'text-anchor': 'middle',
      });
      txt.textContent = d.label;
      group.appendChild(txt);
    }
    svg.appendChild(group);
  });

  return el('div', { className: 'chart-svg-wrap' }, svg, tooltipBar);
}

/**
 * Renders a progressive Category Breakdown SVG donut chart + accessible interactive legend.
 * @param {{
 *   categories: Array<{ category: string, amountPaise: number, percent: number }>,
 *   totalPaise: number,
 *   labels: Record<string, string>,
 *   fmt: (p: number) => string
 * }} opts
 */
export function createCategoryDonutChart({ categories, totalPaise, labels, fmt }) {
  if (!categories || categories.length === 0 || totalPaise <= 0) {
    return el('p', { className: 'empty-hint' }, 'No categorized spending in this period yet.');
  }

  const r = 52;
  const c = 2 * Math.PI * r;
  const topCats = categories.slice(0, 6);
  const svg = svgEl('svg', {
    class: 'chart-donut-svg',
    viewBox: '0 0 140 140',
    role: 'img',
    'aria-label': `Category spending donut chart totaling ${fmt(totalPaise)}`,
  });

  svg.appendChild(
    svgEl('circle', {
      cx: 70,
      cy: 70,
      r,
      fill: 'none',
      stroke: 'var(--color-track)',
      'stroke-width': 16,
    })
  );

  const centerVal = svgEl('text', {
    x: 70,
    y: 68,
    'text-anchor': 'middle',
    fill: 'var(--color-text)',
    'font-size': '13',
    'font-weight': '700',
  });
  centerVal.textContent = formatCompactINR(totalPaise);

  const centerSub = svgEl('text', {
    x: 70,
    y: 84,
    'text-anchor': 'middle',
    fill: 'var(--color-text-muted)',
    'font-size': '9.5',
  });
  centerSub.textContent = `${categories.length} ${categories.length === 1 ? 'category' : 'categories'}`;

  let cumulativeFraction = 0;
  const legendRows = [];

  topCats.forEach((item, idx) => {
    const fraction = item.amountPaise / totalPaise;
    const segLen = Math.max(2, fraction * c);
    const offset = c * (1 - cumulativeFraction) + c * 0.25;
    cumulativeFraction += fraction;
    const color = DONUT_PALETTE[idx % DONUT_PALETTE.length];

    const seg = svgEl('circle', {
      cx: 70,
      cy: 70,
      r,
      fill: 'none',
      stroke: color,
      'stroke-width': 16,
      'stroke-dasharray': `${segLen.toFixed(2)} ${(c - segLen).toFixed(2)}`,
      'stroke-dashoffset': offset.toFixed(2),
    });
    svg.appendChild(seg);

    const catName = labels[item.category] || item.category;
    const row = el(
      'div',
      { className: 'chart-donut-row', tabIndex: 0 },
      el(
        'div',
        { className: 'chart-donut-row__left' },
        el('span', { className: 'chart-legend__dot', style: `background: ${color}` }),
        el('span', { className: 'chart-donut-row__name' }, catName)
      ),
      el('span', { className: 'chart-donut-row__val tabular' }, `${fmt(item.amountPaise)} (${item.percent}%)`)
    );
    row.addEventListener('mouseenter', () => {
      centerVal.textContent = fmt(item.amountPaise);
      centerSub.textContent = `${catName} (${item.percent}%)`;
    });
    row.addEventListener('mouseleave', () => {
      centerVal.textContent = formatCompactINR(totalPaise);
      centerSub.textContent = `${categories.length} ${categories.length === 1 ? 'category' : 'categories'}`;
    });
    row.addEventListener('focus', () => {
      centerVal.textContent = fmt(item.amountPaise);
      centerSub.textContent = `${catName} (${item.percent}%)`;
    });
    legendRows.push(row);
  });

  svg.appendChild(centerVal);
  svg.appendChild(centerSub);

  return el(
    'div',
    { className: 'chart-donut-wrap' },
    svg,
    el('div', { className: 'chart-donut-legend' }, legendRows)
  );
}
