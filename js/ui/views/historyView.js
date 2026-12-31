import { EXPENSE_CATEGORIES } from '../../domain/constants.js';
import { getSortedPeriods } from '../../domain/periods.js';
import {
  HISTORY_PAGE_SIZE,
  countAdvancedHistoryFilters,
  createDefaultHistoryFilters,
  hasActiveHistoryFilters,
  prepareHistorySearchContext,
  selectHistoryResults,
} from '../../state/selectors.js';
import { applyRouteEntrance } from '../animate.js';
import { el, showToast } from '../dom.js';
import {
  CATEGORY_LABELS,
  formatCivilDateHuman,
  formatDateGroupLabel,
} from '../formatters.js';
import { createIcon } from '../icons.js';

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function noteContainsBoundaryPhrase(noteStr, phrase) {
  const trimmed = String(phrase ?? '').trim();
  if (!trimmed) return false;
  const pattern = new RegExp(
    `(?:^|[\\s(\\[·,/:-])${escapeRegExp(trimmed)}(?=$|[\\s)\\]:·,/;.!?-])`,
    'i'
  );
  return pattern.test(noteStr);
}

function noteContainsSplitWord(noteStr) {
  const match = /(?:^|[\s([·,/:])Split(?=$|[\s)\]:·,/;.!?-])/i.exec(noteStr);
  if (!match) return false;
  const before = noteStr.slice(0, match.index).trim();
  return !/\b(?:non|not)$/i.test(before);
}

function resolveDisplayMetaPart(part, note) {
  const partStr = String(part ?? '').trim();
  const noteStr = String(note ?? '').trim();
  if (!partStr) return null;
  if (!noteStr) return partStr;

  if (partStr === 'Recurring') {
    if (noteStr.toLowerCase() === 'recurring') return null;
    const match = /(?:^|[\s(·,])Recurring(?=$|[\s):·,])/.exec(noteStr);
    if (!match) return partStr;
    const before = noteStr.slice(0, match.index).trim();
    return /\b(?:non|not)$/i.test(before) ? partStr : null;
  }

  if (partStr === 'Split') {
    return noteContainsSplitWord(noteStr) ? null : partStr;
  }

  if (partStr.startsWith('Split: ')) {
    if (noteStr.toLowerCase().includes(partStr.toLowerCase())) {
      return null;
    }
    const hasSplitInNote = noteContainsSplitWord(noteStr);
    const rawFriendsStr = partStr.slice('Split: '.length).trim();
    const rawFriends = rawFriendsStr
      .split(',')
      .map((f) => f.trim())
      .filter(Boolean);

    let remainingFriendsStr = '';
    if (rawFriendsStr && !noteContainsBoundaryPhrase(noteStr, rawFriendsStr)) {
      if (rawFriends.length > 1) {
        remainingFriendsStr = rawFriends
          .filter((friend) => !noteContainsBoundaryPhrase(noteStr, friend))
          .join(', ');
      } else {
        remainingFriendsStr = rawFriendsStr;
      }
    }

    if (!remainingFriendsStr) {
      return hasSplitInNote ? null : 'Split';
    }
    return hasSplitInNote ? remainingFriendsStr : `Split: ${remainingFriendsStr}`;
  }

  return noteStr.toLowerCase().includes(partStr.toLowerCase()) ? null : partStr;
}

/**
 * Renders the Transaction History view with live search, advanced filters,
 * sorting, incremental pagination, date grouping, edit, duplicate, and two-step delete.
 * @param {object} store
 * @param {{
 *   onOpenEntryModal: (opts: object) => void,
 *   filterState?: object,
 *   onFilterChange?: (next: object) => void,
 *   animateEntrance?: boolean,
 *   newlyAddedEntryId?: string | null
 * }} opts
 */
export function renderHistoryView(
  store,
  {
    onOpenEntryModal,
    filterState,
    onFilterChange,
    animateEntrance = false,
    newlyAddedEntryId = null,
  } = {}
) {
  const today = store.getToday();
  let state = store.getState();
  let historyContext = prepareHistorySearchContext(state);
  const defaults = createDefaultHistoryFilters();
  const filters = filterState ?? createDefaultHistoryFilters();
  for (const [k, v] of Object.entries(defaults)) {
    if (filters[k] === undefined) filters[k] = v;
  }

  let confirmDeleteId = null;

  const root = el('section', {
    className: `history-layout${animateEntrance ? ' bm-page-enter' : ''}`,
  });
  const listMount = el('div', { className: 'history-groups' });
  const resultsCountEl = el('span', { className: 'history-results-count', 'aria-live': 'polite' });
  const validationNoteEl = el('div', {
    id: 'history-filter-validation',
    className: 'history-filter-note',
    role: 'status',
    hidden: true,
  });
  const clearAllBtn = el('button', {
    type: 'button',
    className: 'btn btn--xs btn--ghost history-clear-btn',
    hidden: true,
    onClick: () => clearAllFilters(),
  }, 'Clear All Filters');

  const sortedPeriods = [...getSortedPeriods(state)].reverse();
  const findMatchingPeriodKey = (from, to) => {
    if (!from || !to) return '';
    const match = sortedPeriods.find((p) => p.startDate === from && p.endDate === to);
    return match ? match.periodKey : '';
  };

  function resetPaginationAndConfirm() {
    confirmDeleteId = null;
    filters.visibleLimit = HISTORY_PAGE_SIZE;
  }

  function syncToolbarIndicators() {
    const active = hasActiveHistoryFilters(filters);
    clearAllBtn.hidden = !active;
    const advCount = countAdvancedHistoryFilters(filters);
    toggleAdvBtn.textContent = advCount > 0 ? `Filters (${advCount})` : 'Filters';
    toggleAdvBtn.classList.toggle('history-toggle-btn--active', filters.advancedOpen || advCount > 0);
    toggleAdvBtn.setAttribute('aria-expanded', filters.advancedOpen ? 'true' : 'false');
    advancedPanel.hidden = !filters.advancedOpen;
  }

  function syncControlInputsFromFilters() {
    for (const b of pillButtons) {
      const isSelected = b.dataset.val === filters.typeFilter;
      b.classList.toggle('filter-pill--active', isSelected);
      b.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
    }
    searchInput.value = filters.query;
    sortSelect.value = filters.sortBy;
    bucketSelect.value = filters.bucketFilter;
    categorySelect.value = filters.categoryFilter;
    fromDateInput.value = filters.fromDate;
    toDateInput.value = filters.toDate;
    minAmountInput.value = filters.minAmountText;
    maxAmountInput.value = filters.maxAmountText;
    periodPresetSelect.value = findMatchingPeriodKey(filters.fromDate, filters.toDate);
  }

  function syncValidationAria(result) {
    const invalidSet = new Set(result.invalidFields || []);
    const hasMessages =
      (Array.isArray(result.validationMessages) && result.validationMessages.length > 0) ||
      Boolean(result.validationMessage);

    const inputStates = [
      ['fromDate', fromDateInput],
      ['toDate', toDateInput],
      ['minAmount', minAmountInput],
      ['maxAmount', maxAmountInput],
    ];

    for (const [fieldKey, inputEl] of inputStates) {
      if (invalidSet.has(fieldKey)) {
        inputEl.setAttribute('aria-invalid', 'true');
        if (hasMessages) {
          inputEl.setAttribute('aria-describedby', validationNoteEl.id);
        } else {
          inputEl.removeAttribute('aria-describedby');
        }
      } else {
        inputEl.removeAttribute('aria-invalid');
        inputEl.removeAttribute('aria-describedby');
      }
    }
  }

  function findRowElement(container, entryId) {
    const rows = container?.querySelectorAll('.tx-row--history') ?? [];
    for (const row of rows) {
      if (row.dataset.entryId === entryId) {
        return row;
      }
    }
    return null;
  }

  function restoreFocusAfterRowRemoval(containerRoot, deletedIndex) {
    if (!containerRoot) return;
    const rows = Array.from(containerRoot.querySelectorAll('.tx-row--history'));
    if (rows.length > 0) {
      const clamped = Math.max(0, Math.min(deletedIndex, rows.length - 1));
      for (let i = clamped; i < rows.length; i += 1) {
        const btn = rows[i].querySelector('.tx-actions button');
        if (btn) {
          btn.focus();
          return;
        }
      }
      for (let i = clamped - 1; i >= 0; i -= 1) {
        const btn = rows[i].querySelector('.tx-actions button');
        if (btn) {
          btn.focus();
          return;
        }
      }
    }
    const showMoreBtn = containerRoot.querySelector('.history-show-more-btn');
    if (showMoreBtn) {
      showMoreBtn.focus();
      return;
    }
    const emptyBtn = containerRoot.querySelector('.empty-state button');
    if (emptyBtn) {
      emptyBtn.focus();
      return;
    }
    const fallbackSearch = containerRoot.querySelector('input[type="search"]');
    fallbackSearch?.focus();
  }

  function clearAllFilters() {
    const keepExpanded = filters.advancedOpen;
    Object.assign(filters, createDefaultHistoryFilters(), { advancedOpen: keepExpanded });
    confirmDeleteId = null;
    syncControlInputsFromFilters();
    syncToolbarIndicators();
    onFilterChange?.({ ...filters });
    renderGroups();
    searchInput.focus();
  }

  function renderTransactionRow({ entry, info, permissions, metaLabel, metaParts }, showInlineDate) {
    const isConfirming = confirmDeleteId === entry.id;
    const isNew = Boolean(newlyAddedEntryId && entry.id === newlyAddedEntryId);
    const actionsEl = el('div', { className: 'tx-actions' });

    if (permissions.editable || permissions.deletable || permissions.duplicable) {
      if (isConfirming && permissions.deletable) {
        actionsEl.append(
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn--xs btn--danger',
              'data-history-action': 'confirm-delete',
              onClick: () => {
                const containerParent = root.parentElement;
                const rowsBefore = Array.from(listMount.querySelectorAll('.tx-row--history'));
                const deletedIndex = rowsBefore.findIndex((r) => r.dataset.entryId === entry.id);
                try {
                  store.deleteEntry(entry.id);
                  confirmDeleteId = null;
                  const undoMeta =
                    typeof store.getPendingUndoMeta === 'function'
                      ? store.getPendingUndoMeta()
                      : null;
                  if (undoMeta) {
                    showToast('Transaction deleted.', 'info', {
                      actionLabel: 'Undo',
                      durationMs: 7000,
                      toastClass: 'toast--undo',
                      onAction: () => {
                        try {
                          const res = store.undoDelete(undoMeta.undoId);
                          showToast('Transaction restored.', 'success');
                          const restoredId = res?.entry?.id;
                          const activeHistoryRoot = root.isConnected
                            ? root
                            : (containerParent?.querySelector('.history-layout') ?? null);
                          if (activeHistoryRoot && restoredId) {
                            const restoredRow = findRowElement(
                              activeHistoryRoot.querySelector('.history-groups-mount') ||
                                activeHistoryRoot,
                              restoredId
                            );
                            const focusTarget =
                              restoredRow?.querySelector('.tx-actions button') ||
                              activeHistoryRoot.querySelector('.history-clear-btn') ||
                              activeHistoryRoot.querySelector('input[type="search"]');
                            focusTarget?.focus();
                          }
                        } catch (undoErr) {
                          showToast(
                            undoErr?.message || 'Unable to undo transaction deletion.',
                            undoErr?.code === 'CONCURRENT_STORAGE_WRITE' ? 'warning' : 'danger'
                          );
                        }
                      },
                    });
                  } else {
                    showToast('Transaction deleted.', 'info');
                  }
                  if (root.isConnected) {
                    renderGroups({ refreshState: true });
                  }
                  const activeRoot = root.isConnected
                    ? root
                    : (containerParent?.querySelector('.history-layout') ?? root);
                  restoreFocusAfterRowRemoval(activeRoot, Math.max(0, deletedIndex));
                } catch (err) {
                  showToast(err.message || 'Unable to delete transaction.', 'danger');
                }
              },
            },
            'Confirm Delete'
          ),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn--xs btn--ghost',
              'data-history-action': 'cancel',
              onClick: () => {
                confirmDeleteId = null;
                renderGroups();
                const rowEl = findRowElement(listMount, entry.id);
                const deleteBtn = rowEl?.querySelector('button[data-history-action="delete"]');
                (deleteBtn ?? rowEl?.querySelector('.tx-actions button') ?? searchInput)?.focus();
              },
            },
            'Cancel'
          )
        );
      } else {
        if (permissions.duplicable) {
          actionsEl.appendChild(
            el(
              'button',
              {
                type: 'button',
                className: 'icon-btn',
                'data-history-action': 'duplicate',
                'aria-label': `Duplicate ${info.title}`,
                title: 'Duplicate transaction',
                onClick: () => onOpenEntryModal({ duplicatingEntry: entry }),
              },
              createIcon('copy', 15)
            )
          );
        }
        if (permissions.editable) {
          actionsEl.appendChild(
            el(
              'button',
              {
                type: 'button',
                className: 'icon-btn',
                'data-history-action': 'edit',
                'aria-label': `Edit ${info.title}`,
                title: 'Edit transaction',
                onClick: () => onOpenEntryModal({ editingEntry: entry }),
              },
              createIcon('edit', 15)
            )
          );
        }
        if (permissions.deletable) {
          actionsEl.appendChild(
            el(
              'button',
              {
                type: 'button',
                className: 'icon-btn icon-btn--danger',
                'data-history-action': 'delete',
                'aria-label': `Delete ${info.title}`,
                title: 'Delete transaction',
                onClick: () => {
                  confirmDeleteId = entry.id;
                  renderGroups();
                  const rowEl = findRowElement(listMount, entry.id);
                  const cancelBtn = rowEl?.querySelector('button[data-history-action="cancel"]');
                  (cancelBtn ?? rowEl?.querySelector('button[data-history-action="confirm-delete"]'))?.focus();
                },
              },
              createIcon('trash', 15)
            )
          );
        } else {
          actionsEl.appendChild(
            el(
              'span',
              {
                className: 'lock-tag',
                title: permissions.lockReason || 'Linked repayments exist',
                'aria-label': permissions.lockReason || 'Delete locked',
              },
              createIcon('lock', 14)
            )
          );
        }
      }
    } else {
      actionsEl.appendChild(
        el(
          'span',
          {
            className: 'lock-tag',
            title: permissions.lockReason || 'Locked',
            'aria-label': permissions.lockReason || 'Locked',
          },
          createIcon('lock', 14)
        )
      );
    }

    const subParts = [];
    if (showInlineDate) {
      subParts.push(formatCivilDateHuman(entry.effectiveDate));
    }
    subParts.push(info.typeLabel, info.walletLabel);
    const candidateMetaParts = Array.isArray(metaParts)
      ? metaParts
      : (metaLabel ? [metaLabel] : []);
    for (const part of candidateMetaParts) {
      const displayPart = resolveDisplayMetaPart(part, entry.note);
      if (!displayPart) continue;
      if (subParts.some((existing) => existing.toLowerCase() === displayPart.toLowerCase())) continue;
      subParts.push(displayPart);
    }
    if (entry.note) {
      subParts.push(entry.note);
    }

    return el(
      'div',
      {
        className: `tx-row tx-row--history${isConfirming && permissions.deletable ? ' tx-row--confirming' : ''}${isNew ? ' tx-row--entering' : ''}`,
        'data-entry-id': entry.id,
      },
      el('span', { className: `tx-icon tx-icon--${info.tone}` }, createIcon(info.icon, 16)),
      el(
        'div',
        { className: 'tx-row__main' },
        el('div', { className: 'tx-row__title' }, info.title),
        el('div', { className: 'tx-row__sub' }, subParts.filter(Boolean).join(' · '))
      ),
      el(
        'div',
        { className: 'tx-row__right' },
        el('div', { className: `tx-row__amt tabular tx-amt--${info.tone}` }, info.signedAmount),
        actionsEl
      )
    );
  }

  function renderGroups({ refreshState = false } = {}) {
    if (refreshState) {
      state = store.getState();
      historyContext = prepareHistorySearchContext(state);
    }
    listMount.textContent = '';
    const result = selectHistoryResults(state, filters, historyContext);
    const active = hasActiveHistoryFilters(filters);

    const validationMessages =
      Array.isArray(result.validationMessages) && result.validationMessages.length > 0
        ? result.validationMessages
        : result.validationMessage
          ? [result.validationMessage]
          : [];
    validationNoteEl.textContent = '';
    if (validationMessages.length === 1) {
      validationNoteEl.textContent = validationMessages[0];
      validationNoteEl.hidden = false;
    } else if (validationMessages.length > 1) {
      for (const msg of validationMessages) {
        validationNoteEl.appendChild(el('div', { className: 'history-filter-note__item' }, msg));
      }
      validationNoteEl.hidden = false;
    } else {
      validationNoteEl.hidden = true;
    }
    syncValidationAria(result);

    if (result.totalLedgerCount === 0) {
      resultsCountEl.textContent = '0 transactions';
    } else if (active) {
      const noun = result.totalMatchingCount === 1 ? 'transaction' : 'transactions';
      resultsCountEl.textContent =
        result.hasMore
          ? `Showing ${result.visibleCount} of ${result.totalMatchingCount} matching ${noun}`
          : `${result.totalMatchingCount} matching ${noun} (${result.totalLedgerCount} total)`;
    } else {
      const noun = result.totalMatchingCount === 1 ? 'transaction' : 'transactions';
      resultsCountEl.textContent = result.hasMore
        ? `Showing ${result.visibleCount} of ${result.totalMatchingCount} ${noun}`
        : `${result.totalMatchingCount} ${noun}`;
    }

    syncToolbarIndicators();

    if (result.groups.length === 0) {
      const hasAny = result.totalLedgerCount > 0;
      listMount.appendChild(
        el(
          'div',
          { className: 'glass-card empty-state' },
          el('div', { className: 'empty-state__icon' }, createIcon(hasAny ? 'search' : 'history', 20)),
          el('h3', {}, hasAny ? 'No matching transactions' : 'No transactions yet'),
          el(
            'p',
            {},
            hasAny
              ? 'Try adjusting your search keywords, date range, or amount filters.'
              : 'Record your first income, expense, or transfer from the Dashboard.'
          ),
          hasAny
            ? el(
                'button',
                {
                  type: 'button',
                  className: 'btn btn--secondary btn--sm',
                  onClick: () => clearAllFilters(),
                },
                'Clear All Filters'
              )
            : el(
                'button',
                {
                  type: 'button',
                  className: 'btn btn--primary',
                  onClick: () => onOpenEntryModal({ mode: 'expense' }),
                },
                'Add First Expense'
              )
        )
      );
      return;
    }

    const showInlineDate = result.layout === 'flat';
    const sortTitle =
      filters.sortBy === 'highest_amount'
        ? 'Sorted by Highest Amount'
        : 'Sorted by Lowest Amount';

    for (const group of result.groups) {
      const card = el('div', { className: 'glass-card history-group' });
      card.appendChild(
        el(
          'div',
          { className: 'history-group__head' },
          el(
            'div',
            { className: 'history-group__date' },
            group.date ? formatDateGroupLabel(group.date, today) : sortTitle
          ),
          el(
            'span',
            { className: 'history-group__count tabular' },
            `${group.items.length} ${group.items.length === 1 ? 'entry' : 'entries'}`
          )
        )
      );

      for (const item of group.items) {
        card.appendChild(renderTransactionRow(item, showInlineDate));
      }

      listMount.appendChild(card);
    }

    if (result.hasMore) {
      const nextBatch = Math.min(HISTORY_PAGE_SIZE, result.remainingCount);
      listMount.appendChild(
        el(
          'div',
          { className: 'history-pagination' },
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn--secondary btn--sm history-show-more-btn',
              onClick: () => {
                const prevRowCount = listMount.querySelectorAll('.tx-row--history').length;
                filters.visibleLimit += HISTORY_PAGE_SIZE;
                onFilterChange?.({ ...filters });
                renderGroups();
                const nextRows = Array.from(listMount.querySelectorAll('.tx-row--history'));
                let focused = false;
                for (let i = prevRowCount; i < nextRows.length; i += 1) {
                  const actionBtn = nextRows[i].querySelector('.tx-actions button');
                  if (actionBtn) {
                    actionBtn.focus();
                    focused = true;
                    break;
                  }
                }
                if (!focused) {
                  const nextShowMore = listMount.querySelector('.history-show-more-btn');
                  if (nextShowMore) {
                    nextShowMore.focus();
                  } else {
                    for (let i = Math.min(prevRowCount - 1, nextRows.length - 1); i >= 0; i -= 1) {
                      const actionBtn = nextRows[i].querySelector('.tx-actions button');
                      if (actionBtn) {
                        actionBtn.focus();
                        focused = true;
                        break;
                      }
                    }
                    if (!focused) {
                      searchInput.focus();
                    }
                  }
                }
              },
            },
            `Show More (+${nextBatch}, ${result.remainingCount} remaining)`
          )
        )
      );
    }
  }

  const typeTabs = [
    ['all', 'All'],
    ['income', 'Income'],
    ['expense', 'Expenses'],
    ['transfer', 'Transfers'],
    ['refund', 'Repayments'],
  ];

  const pillsRow = el('div', {
    className: 'filter-pills',
    role: 'group',
    'aria-label': 'Filter by transaction type',
  });
  const pillButtons = [];

  for (const [val, label] of typeTabs) {
    const isInitialSelected = filters.typeFilter === val;
    const btn = el(
      'button',
      {
        type: 'button',
        className: `filter-pill ${isInitialSelected ? 'filter-pill--active' : ''}`,
        'aria-pressed': isInitialSelected ? 'true' : 'false',
        onClick: () => {
          filters.typeFilter = val;
          resetPaginationAndConfirm();
          for (const b of pillButtons) {
            const isSelected = b.dataset.val === val;
            b.classList.toggle('filter-pill--active', isSelected);
            b.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
          }
          onFilterChange?.({ ...filters });
          renderGroups();
        },
      },
      label
    );
    btn.dataset.val = val;
    btn.dataset.typeFilter = val;
    pillButtons.push(btn);
    pillsRow.appendChild(btn);
  }

  const searchInput = el('input', {
    type: 'search',
    placeholder: 'Search notes, category, bill, or friend...',
    'aria-label': 'Search transactions',
    value: filters.query,
    onInput: () => {
      filters.query = searchInput.value;
      resetPaginationAndConfirm();
      onFilterChange?.({ ...filters });
      renderGroups();
    },
  });

  const sortSelect = el(
    'select',
    {
      className: 'history-sort-select',
      'aria-label': 'Sort transactions',
      onChange: () => {
        filters.sortBy = sortSelect.value;
        resetPaginationAndConfirm();
        onFilterChange?.({ ...filters });
        renderGroups();
      },
    },
    el('option', { value: 'newest', selected: filters.sortBy === 'newest' }, 'Newest first'),
    el('option', { value: 'oldest', selected: filters.sortBy === 'oldest' }, 'Oldest first'),
    el('option', { value: 'highest_amount', selected: filters.sortBy === 'highest_amount' }, 'Highest amount'),
    el('option', { value: 'lowest_amount', selected: filters.sortBy === 'lowest_amount' }, 'Lowest amount')
  );

  const toggleAdvBtn = el(
    'button',
    {
      type: 'button',
      className: 'btn btn--secondary btn--sm history-toggle-btn',
      'aria-expanded': filters.advancedOpen ? 'true' : 'false',
      onClick: () => {
        filters.advancedOpen = !filters.advancedOpen;
        syncToolbarIndicators();
        onFilterChange?.({ ...filters });
      },
    },
    'Filters'
  );

  const bucketSelect = el(
    'select',
    {
      id: 'history-filter-bucket',
      'aria-label': 'Filter by wallet',
      onChange: () => {
        filters.bucketFilter = bucketSelect.value;
        resetPaginationAndConfirm();
        onFilterChange?.({ ...filters });
        renderGroups();
      },
    },
    el('option', { value: 'all', selected: filters.bucketFilter === 'all' }, 'All Wallets'),
    el('option', { value: 'cash', selected: filters.bucketFilter === 'cash' }, 'Cash'),
    el('option', { value: 'upi', selected: filters.bucketFilter === 'upi' }, 'UPI'),
    el('option', { value: 'savings', selected: filters.bucketFilter === 'savings' }, 'Savings')
  );

  const categorySelect = el(
    'select',
    {
      id: 'history-filter-category',
      'aria-label': 'Filter by category',
      onChange: () => {
        filters.categoryFilter = categorySelect.value;
        resetPaginationAndConfirm();
        onFilterChange?.({ ...filters });
        renderGroups();
      },
    },
    el('option', { value: 'all', selected: filters.categoryFilter === 'all' }, 'All Categories'),
    ...EXPENSE_CATEGORIES.map((cat) =>
      el(
        'option',
        { value: cat, selected: filters.categoryFilter === cat },
        CATEGORY_LABELS[cat] || cat
      )
    )
  );

  const matchingPeriodKey = findMatchingPeriodKey(filters.fromDate, filters.toDate);
  const periodPresetSelect = el(
    'select',
    {
      id: 'history-filter-period',
      'aria-label': 'Filter by budget period',
      onChange: () => {
        const pickedKey = periodPresetSelect.value;
        if (!pickedKey) {
          filters.fromDate = '';
          filters.toDate = '';
        } else {
          const period = sortedPeriods.find((p) => p.periodKey === pickedKey);
          if (period) {
            filters.fromDate = period.startDate;
            filters.toDate = period.endDate;
          }
        }
        fromDateInput.value = filters.fromDate;
        toDateInput.value = filters.toDate;
        resetPaginationAndConfirm();
        onFilterChange?.({ ...filters });
        renderGroups();
      },
    },
    el('option', { value: '', selected: matchingPeriodKey === '' }, 'All Dates / Custom'),
    ...sortedPeriods.map((p) =>
      el(
        'option',
        { value: p.periodKey, selected: matchingPeriodKey === p.periodKey },
        `${formatCivilDateHuman(p.startDate)} – ${formatCivilDateHuman(p.endDate)}${p.status === 'active' ? ' (Active)' : ''}`
      )
    )
  );

  const fromDateInput = el('input', {
    id: 'history-filter-from',
    type: 'date',
    'aria-label': 'From date',
    value: filters.fromDate,
    onInput: () => {
      filters.fromDate = fromDateInput.value;
      periodPresetSelect.value = findMatchingPeriodKey(filters.fromDate, filters.toDate);
      resetPaginationAndConfirm();
      onFilterChange?.({ ...filters });
      renderGroups();
    },
  });

  const toDateInput = el('input', {
    id: 'history-filter-to',
    type: 'date',
    'aria-label': 'To date',
    value: filters.toDate,
    onInput: () => {
      filters.toDate = toDateInput.value;
      periodPresetSelect.value = findMatchingPeriodKey(filters.fromDate, filters.toDate);
      resetPaginationAndConfirm();
      onFilterChange?.({ ...filters });
      renderGroups();
    },
  });

  const minAmountInput = el('input', {
    id: 'history-filter-min-amount',
    type: 'text',
    inputMode: 'decimal',
    placeholder: 'Min ₹ (e.g. 50)',
    'aria-label': 'Minimum amount in rupees',
    value: filters.minAmountText,
    onInput: () => {
      filters.minAmountText = minAmountInput.value;
      resetPaginationAndConfirm();
      onFilterChange?.({ ...filters });
      renderGroups();
    },
  });

  const maxAmountInput = el('input', {
    id: 'history-filter-max-amount',
    type: 'text',
    inputMode: 'decimal',
    placeholder: 'Max ₹ (e.g. 500)',
    'aria-label': 'Maximum amount in rupees',
    value: filters.maxAmountText,
    onInput: () => {
      filters.maxAmountText = maxAmountInput.value;
      resetPaginationAndConfirm();
      onFilterChange?.({ ...filters });
      renderGroups();
    },
  });

  const advancedPanel = el(
    'div',
    { className: 'history-advanced-filters', hidden: !filters.advancedOpen },
    el(
      'div',
      { className: 'form-grid' },
      el('div', { className: 'field' }, el('label', { for: 'history-filter-bucket' }, 'Payment Method'), bucketSelect),
      el('div', { className: 'field' }, el('label', { for: 'history-filter-category' }, 'Category'), categorySelect),
      el('div', { className: 'field history-field-span' }, el('label', { for: 'history-filter-period' }, 'Budget Period Preset'), periodPresetSelect),
      el('div', { className: 'field' }, el('label', { for: 'history-filter-from' }, 'From Date'), fromDateInput),
      el('div', { className: 'field' }, el('label', { for: 'history-filter-to' }, 'To Date'), toDateInput),
      el('div', { className: 'field' }, el('label', { for: 'history-filter-min-amount' }, 'Min Amount (₹)'), minAmountInput),
      el('div', { className: 'field' }, el('label', { for: 'history-filter-max-amount' }, 'Max Amount (₹)'), maxAmountInput)
    )
  );

  const filterCard = el(
    'div',
    { className: 'glass-card history-filters card-accent--blue' },
    el(
      'div',
      { className: 'card-head' },
      el(
        'div',
        { className: 'card-title-wrap' },
        el('span', { className: 'card-badge card-badge--blue' }, createIcon('history', 16)),
        el('h1', { className: 'page-title' }, 'Transaction History')
      ),
      el(
        'button',
        {
          type: 'button',
          className: 'btn btn--sm btn--primary',
          onClick: () => onOpenEntryModal({ mode: 'expense' }),
        },
        '+ Add'
      )
    ),
    pillsRow,
    el(
      'div',
      { className: 'history-search-row' },
      el(
        'div',
        { className: 'history-search-wrap' },
        el('span', { className: 'history-search-wrap__icon' }, createIcon('search', 16)),
        searchInput
      ),
      el('div', { className: 'history-search-controls' }, sortSelect, toggleAdvBtn)
    ),
    advancedPanel,
    validationNoteEl,
    el('div', { className: 'history-results-bar' }, resultsCountEl, clearAllBtn)
  );

  root.append(filterCard, listMount);
  renderGroups();
  applyRouteEntrance(root, { animateEntrance });
  return root;
}
