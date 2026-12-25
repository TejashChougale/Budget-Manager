import { el } from './dom.js';
import { createIcon } from './icons.js';

const SEVERITY_META = Object.freeze({
  danger: {
    cardClass: 'smart-insight-card--danger',
    pillClass: 'pill--danger',
    label: 'Alert',
    icon: 'alert',
  },
  warning: {
    cardClass: 'smart-insight-card--warning',
    pillClass: 'pill--warning',
    label: 'Watch',
    icon: 'alert',
  },
  positive: {
    cardClass: 'smart-insight-card--positive',
    pillClass: 'pill--income',
    label: 'Positive',
    icon: 'check',
  },
  savings: {
    cardClass: 'smart-insight-card--savings',
    pillClass: 'pill--savings',
    label: 'Savings',
    icon: 'savings',
  },
  analytics: {
    cardClass: 'smart-insight-card--analytics',
    pillClass: 'pill--analytics',
    label: 'Insight',
    icon: 'analytics',
  },
});

const KIND_LABELS = Object.freeze({
  warning: 'Alert',
  trend: 'Trend',
  pattern: 'Pattern',
  suggestion: 'Suggestion',
  savings: 'Savings',
  recurring: 'Commitments',
});

function sanitizeDomIdPart(raw) {
  return String(raw ?? 'item').replace(/[^a-zA-Z0-9_-]/g, '_');
}

function getInsightBadgeMeta(card) {
  const base = SEVERITY_META[card?.severity] ?? SEVERITY_META.analytics;
  const kindLabel = KIND_LABELS[card?.kind] ?? null;
  let iconName = base.icon;
  if (card?.kind === 'recurring') iconName = 'calendar';
  else if (card?.kind === 'savings') iconName = 'savings';
  else if (card?.kind === 'suggestion' && card?.severity === 'analytics') iconName = 'split';
  return {
    ...base,
    kindLabel,
    iconName,
  };
}

/**
 * Renders a single Smart Spending Insight card with severity semantics,
 * expandable "Why am I seeing this?" disclosure, and optional action navigation.
 *
 * @param {object} card
 * @param {{
 *   onAction?: ((action: object, card: object) => void) | null,
 *   idPrefix?: string,
 *   index?: number,
 *   compact?: boolean
 * }} [options]
 * @returns {HTMLElement}
 */
export function renderSmartInsightCard(
  card,
  { onAction = null, idPrefix = 'insight', index = 0, compact = false } = {}
) {
  const meta = getInsightBadgeMeta(card);
  const safePrefix = sanitizeDomIdPart(idPrefix);
  const safeId = sanitizeDomIdPart(card.id);
  const titleId = `${safePrefix}-title-${index}-${safeId}`;
  const panelId = `${safePrefix}-why-${index}-${safeId}`;
  const whyBtnId = `${panelId}-btn`;

  const whyPanel = el(
    'div',
    {
      id: panelId,
      className: 'smart-insight-why-panel',
      role: 'region',
      'aria-labelledby': whyBtnId,
      hidden: true,
    },
    el('p', { className: 'smart-insight-why-text' }, card.explanation || card.summary || '')
  );

  const whyBtn = el(
    'button',
    {
      id: whyBtnId,
      type: 'button',
      className: 'smart-insight-why-btn',
      'aria-expanded': 'false',
      'aria-controls': panelId,
      'aria-describedby': titleId,
      onClick: () => {
        const nextExpanded = whyBtn.getAttribute('aria-expanded') !== 'true';
        whyBtn.setAttribute('aria-expanded', String(nextExpanded));
        whyPanel.hidden = !nextExpanded;
      },
    },
    el('span', {}, 'Why am I seeing this?'),
    createIcon('chevronDown', 14)
  );

  const actionBtn =
    card.action && typeof onAction === 'function'
      ? el(
          'button',
          {
            type: 'button',
            className: 'btn btn--xs btn--secondary smart-insight-action-btn',
            dataset: { insightRoute: card.action.route || '' },
            'aria-describedby': titleId,
            onClick: (e) => onAction(card.action, card, e.currentTarget),
          },
          el('span', {}, card.action.label),
          createIcon('chevronRight', 13)
        )
      : null;

  return el(
    'article',
    {
      className: `smart-insight-card ${meta.cardClass}${compact ? ' smart-insight-card--compact' : ''}`,
      'aria-labelledby': titleId,
      dataset: {
        insightId: card.id,
        insightKind: card.kind || 'pattern',
        insightSeverity: card.severity || 'analytics',
      },
    },
    el(
      'div',
      { className: 'smart-insight-card__head' },
      el(
        'span',
        { className: `pill ${meta.pillClass} smart-insight-pill` },
        createIcon(meta.iconName, 12),
        el('span', {}, meta.label)
      ),
      meta.kindLabel && meta.kindLabel !== meta.label
        ? el('span', { className: 'smart-insight-kind-tag' }, meta.kindLabel)
        : null
    ),
    el('h3', { id: titleId, className: 'smart-insight-card__title' }, card.title),
    el('p', { className: 'smart-insight-card__summary tabular' }, card.summary),
    el('div', { className: 'smart-insight-card__controls' }, whyBtn, actionBtn),
    whyPanel
  );
}

/**
 * Renders the Smart Spending Insights card section for Analytics (full prioritized list)
 * or compact previews (e.g. Dashboard top 1-2 insights).
 *
 * @param {object | null} insights
 * @param {{
 *   title?: string,
 *   periodLabel?: string,
 *   compact?: boolean,
 *   maxCards?: number | null,
 *   wide?: boolean,
 *   idPrefix?: string,
 *   showInsufficiency?: boolean,
 *   onAction?: ((action: object, card: object) => void) | null,
 *   onViewAll?: (() => void) | null,
 *   viewAllLabel?: string
 * }} [options]
 * @returns {HTMLElement}
 */
export function createSmartInsightsSection(
  insights,
  {
    title = 'Smart Spending Insights',
    periodLabel = '',
    compact = false,
    maxCards = null,
    wide = false,
    idPrefix = compact ? 'dash-insights' : 'analytics-insights',
    showInsufficiency = !compact,
    onAction = null,
    onViewAll = null,
    viewAllLabel = 'See all insights',
  } = {}
) {
  const allCards = Array.isArray(insights?.cards)
    ? [...insights.cards].sort(
        (a, b) =>
          (Number(b?.priority) || 0) - (Number(a?.priority) || 0) ||
          String(a?.id ?? '').localeCompare(String(b?.id ?? ''))
      )
    : [];
  const visibleCards =
    Number.isInteger(maxCards) && maxCards > 0 ? allCards.slice(0, maxCards) : allCards;

  const reasons = Array.isArray(insights?.insufficiency?.reasons)
    ? insights.insufficiency.reasons
    : [];
  const isTruncated = Boolean(insights?.insufficiency?.recurringProjectionTruncated);

  const countPill =
    insights?.hasPeriod && allCards.length > 0
      ? el(
          'span',
          { className: 'pill pill--analytics tabular' },
          `${allCards.length} ${allCards.length === 1 ? 'insight' : 'insights'}`
        )
      : null;

  const cycleHint =
    periodLabel ||
    (insights?.hasPeriod
      ? insights.isActivePeriod
        ? `Day ${insights.metrics?.activeElapsedDays ?? 1} of ${insights.metrics?.totalPeriodDays ?? 1}`
        : 'Closed cycle analysis'
      : '');

  const hasHeadRight = Boolean(cycleHint) || typeof onViewAll === 'function';
  const headRight = hasHeadRight
    ? el(
        'div',
        { className: 'smart-insights-head-right' },
        cycleHint ? el('span', { className: 'field-hint' }, cycleHint) : null,
        typeof onViewAll === 'function'
          ? el(
              'button',
              {
                type: 'button',
                className: 'link-btn smart-insights-view-all-btn',
                onClick: () => onViewAll(),
              },
              viewAllLabel
            )
          : null
      )
    : null;

  const section = el(
    'section',
    {
      className: `glass-card card-accent--violet smart-insights-section${wide ? ' analytics-card--wide' : ''}${compact ? ' smart-insights-section--compact' : ''}`,
      'aria-label': title,
    },
    el(
      'div',
      { className: 'card-head' },
      el(
        'div',
        { className: 'card-title-wrap' },
        el('span', { className: 'card-badge card-badge--violet' }, createIcon('analytics', 15)),
        el('h2', { className: 'card-title' }, title),
        countPill
      ),
      headRight
    )
  );

  if (!insights || !insights.hasPeriod) {
    section.appendChild(
      el(
        'div',
        { className: 'empty-state smart-insights-empty' },
        el('div', { className: 'empty-state__icon' }, createIcon('analytics', 20)),
        el('h3', {}, 'No active insight window yet'),
        el(
          'p',
          {},
          reasons[0] || 'Complete onboarding and log expenses to generate Smart Spending Insights.'
        )
      )
    );
    return section;
  }

  if (visibleCards.length === 0) {
    const emptyTitle = insights.hasData
      ? 'Not enough pattern signals yet'
      : 'No expenses or income logged in this period yet';
    const emptyBody = insights.hasData
      ? 'Continue logging everyday expenses across a few days to unlock spending pace, category, and outlier insights.'
      : 'Log expenses, income, or recurring bills in this period to populate Smart Spending Insights.';

    const emptyBox = el(
      'div',
      { className: 'smart-insights-empty-box' },
      el('div', { className: 'smart-insights-empty-box__title' }, emptyTitle),
      el('p', { className: 'empty-hint' }, emptyBody)
    );

    const displayedReasons = compact ? reasons.slice(0, 2) : reasons;
    if (displayedReasons.length > 0) {
      emptyBox.appendChild(
        el(
          'ul',
          { className: 'smart-insights-reason-list' },
          ...displayedReasons.map((r) => el('li', {}, r))
        )
      );
    }

    section.appendChild(emptyBox);
    return section;
  }

  const grid = el(
    'div',
    { className: `smart-insights-grid${compact ? ' smart-insights-grid--compact' : ''}` },
    ...visibleCards.map((card, index) =>
      renderSmartInsightCard(card, { onAction, idPrefix, index, compact })
    )
  );
  section.appendChild(grid);

  if (showInsufficiency && reasons.length > 0) {
    section.appendChild(
      el(
        'div',
        {
          className: `smart-insights-insufficiency${isTruncated ? ' smart-insights-insufficiency--warning' : ''}`,
          role: 'note',
        },
        el(
          'div',
          { className: 'smart-insights-insufficiency__head' },
          createIcon(isTruncated ? 'alert' : 'info', 14),
          el(
            'strong',
            {},
            isTruncated ? 'Partial projection notice & data status' : 'How to unlock more insights'
          )
        ),
        el(
          'ul',
          { className: 'smart-insights-reason-list' },
          ...reasons.map((r) => el('li', {}, r))
        )
      )
    );
  }

  return section;
}

/**
 * Resolves a History filter preset scoped cleanly to the insight's analyzed period
 * while preserving explicit date bounds (e.g. single-day outlier insights).
 *
 * @param {object} action
 * @param {object | null} [card]
 * @param {object | null} [insights]
 * @returns {object}
 */
export function resolveInsightHistoryPreset(action, card = null, insights = null) {
  const preset =
    action?.historyPreset && typeof action.historyPreset === 'object'
      ? { ...action.historyPreset }
      : {};
  if (insights?.hasPeriod && insights.startDate && insights.endDate) {
    if (!preset.fromDate && !preset.toDate) {
      preset.fromDate = insights.startDate;
      preset.toDate = insights.endDate;
    }
  }
  if (card?.id === 'wallet_distribution' && !preset.typeFilter) {
    preset.typeFilter = 'expense';
  }
  return preset;
}
