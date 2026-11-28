import { selectHistoryGroups } from '../../state/selectors.js';
import { el, showToast } from '../dom.js';
import { describeLedgerEntry, formatDateGroupLabel } from '../formatters.js';
import { createIcon } from '../icons.js';

/**
 * Renders the Transaction History view with filtering, date grouping, edit, and delete.
 * @param {object} store
 * @param {{
 *   onOpenEntryModal: (opts: object) => void,
 *   filterState?: { typeFilter: string, bucketFilter: string, query: string },
 *   onFilterChange?: (next: object) => void
 * }} opts
 */
export function renderHistoryView(store, { onOpenEntryModal, filterState, onFilterChange }) {
  const today = store.getToday();
  const filters = filterState ?? { typeFilter: 'all', bucketFilter: 'all', query: '' };
  let confirmDeleteId = null;

  const root = el('section', { className: 'history-layout' });
  const listMount = el('div', { className: 'history-groups' });

  function renderGroups() {
    listMount.textContent = '';
    const groups = selectHistoryGroups(store.getState(), filters);

    if (groups.length === 0) {
      const hasAny = store.getState().ledger.length > 0;
      listMount.appendChild(
        el(
          'div',
          { className: 'glass-card empty-state' },
          el('h3', {}, hasAny ? 'No matching transactions' : 'No transactions yet'),
          el(
            'p',
            {},
            hasAny
              ? 'Try clearing your filter or search query.'
              : 'Record your first income, expense, or transfer from the Dashboard.'
          ),
          !hasAny
            ? el(
                'button',
                {
                  type: 'button',
                  className: 'btn btn--primary',
                  onClick: () => onOpenEntryModal({ mode: 'expense' }),
                },
                'Add First Expense'
              )
            : null
        )
      );
      return;
    }

    for (const group of groups) {
      const card = el('div', { className: 'glass-card history-group' });
      card.appendChild(
        el('div', { className: 'history-group__date' }, formatDateGroupLabel(group.date, today))
      );

      for (const { entry, permissions } of group.items) {
        const info = describeLedgerEntry(entry, { showPaise: true });
        const isConfirming = confirmDeleteId === entry.id;

        const actionsEl = el('div', { className: 'tx-actions' });
        if (permissions.editable || permissions.deletable) {
          if (isConfirming && permissions.deletable) {
            actionsEl.append(
              el(
                'button',
                {
                  type: 'button',
                  className: 'btn btn--xs btn--danger',
                  onClick: () => {
                    try {
                      store.deleteEntry(entry.id);
                      confirmDeleteId = null;
                      showToast('Transaction deleted.', 'info');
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
                  onClick: () => {
                    confirmDeleteId = null;
                    renderGroups();
                  },
                },
                'Cancel'
              )
            );
          } else {
            if (permissions.editable) {
              actionsEl.appendChild(
                el(
                  'button',
                  {
                    type: 'button',
                    className: 'icon-btn',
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
                    'aria-label': `Delete ${info.title}`,
                    title: 'Delete transaction',
                    onClick: () => {
                      confirmDeleteId = entry.id;
                      renderGroups();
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

        const row = el(
          'div',
          { className: 'tx-row tx-row--history' },
          el('span', { className: `tx-icon tx-icon--${info.tone}` }, createIcon(info.icon, 16)),
          el(
            'div',
            { className: 'tx-row__main' },
            el('div', { className: 'tx-row__title' }, info.title),
            el(
              'div',
              { className: 'tx-row__sub' },
              `${info.typeLabel} · ${info.walletLabel}${entry.note ? ` · ${entry.note}` : ''}`
            )
          ),
          el(
            'div',
            { className: 'tx-row__right' },
            el('div', { className: `tx-row__amt tabular tx-amt--${info.tone}` }, info.signedAmount),
            actionsEl
          )
        );
        card.appendChild(row);
      }

      listMount.appendChild(card);
    }
  }

  const typeTabs = [
    ['all', 'All'],
    ['income', 'Income'],
    ['expense', 'Expenses'],
    ['transfer', 'Transfers'],
    ['refund', 'Repayments'],
  ];

  const pillsRow = el('div', { className: 'filter-pills', role: 'group', 'aria-label': 'Filter by transaction type' });
  const pillButtons = [];

  for (const [val, label] of typeTabs) {
    const btn = el(
      'button',
      {
        type: 'button',
        className: `filter-pill ${filters.typeFilter === val ? 'filter-pill--active' : ''}`,
        onClick: () => {
          filters.typeFilter = val;
          for (const b of pillButtons) {
            b.classList.toggle('filter-pill--active', b.dataset.val === val);
          }
          onFilterChange?.({ ...filters });
          renderGroups();
        },
      },
      label
    );
    btn.dataset.val = val;
    pillButtons.push(btn);
    pillsRow.appendChild(btn);
  }

  const bucketSelect = el(
    'select',
    {
      'aria-label': 'Filter by wallet',
      onChange: () => {
        filters.bucketFilter = bucketSelect.value;
        onFilterChange?.({ ...filters });
        renderGroups();
      },
    },
    el('option', { value: 'all', selected: filters.bucketFilter === 'all' }, 'All Wallets'),
    el('option', { value: 'cash', selected: filters.bucketFilter === 'cash' }, 'Cash'),
    el('option', { value: 'upi', selected: filters.bucketFilter === 'upi' }, 'UPI'),
    el('option', { value: 'savings', selected: filters.bucketFilter === 'savings' }, 'Savings')
  );

  const searchInput = el('input', {
    type: 'search',
    placeholder: 'Search note or category...',
    'aria-label': 'Search transactions',
    value: filters.query,
    onInput: () => {
      filters.query = searchInput.value;
      onFilterChange?.({ ...filters });
      renderGroups();
    },
  });

  const filterCard = el(
    'div',
    { className: 'glass-card history-filters' },
    el(
      'div',
      { className: 'card-head' },
      el('h1', { className: 'page-title' }, 'Transaction History'),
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
    el('div', { className: 'history-search-row' }, searchInput, bucketSelect)
  );

  root.append(filterCard, listMount);
  renderGroups();
  return root;
}
