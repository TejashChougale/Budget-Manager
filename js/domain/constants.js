export const SCHEMA_VERSION = 5;
export const APP_VERSION = '0.2.0';

export const STORAGE_KEYS = Object.freeze({
  PRIMARY: 'budget_manager_state_v1',
  RECOVERY: 'budget_manager_recovery_v1',
  QUARANTINE: 'budget_manager_corrupt_quarantine',
  MIGRATION_BACKUP_PREFIX: 'budget_manager_backup_v',
  THEME: 'budget_manager_theme_v1',
});

export const BUCKETS = Object.freeze(['cash', 'upi', 'savings']);
export const SPEND_BUCKETS = Object.freeze(['cash', 'upi']);

export const LEDGER_ENTRY_TYPES = Object.freeze([
  'allowance',
  'income',
  'expense',
  'fixed_expense',
  'transfer',
  'refund',
  'adjustment',
]);

export const EXPENSE_CATEGORIES = Object.freeze([
  'food_mess',
  'chai_snacks',
  'travel',
  'academics',
  'groceries',
  'utilities_recharge',
  'entertainment',
  'subscriptions',
  'shopping',
  'health',
  'rent_hostel',
  'other',
]);

export const QUICK_EXPENSE_SHORTCUTS = Object.freeze([
  Object.freeze({ category: 'food_mess', label: 'Food' }),
  Object.freeze({ category: 'travel', label: 'Travel' }),
  Object.freeze({ category: 'academics', label: 'Printouts' }),
  Object.freeze({ category: 'entertainment', label: 'Hangouts' }),
  Object.freeze({ category: 'subscriptions', label: 'Subscriptions' }),
  Object.freeze({ category: 'other', label: 'Misc' }),
]);

export const INCOME_SOURCES = Object.freeze([
  'gift',
  'freelance',
  'cashback',
  'other',
]);

export const TRANSFER_KINDS = Object.freeze([
  'internal',
  'save',
  'withdraw_savings',
  'rollover_sweep',
]);

export const TRANSFER_ALLOWLIST = Object.freeze({
  internal: Object.freeze(['upi->cash', 'cash->upi']),
  save: Object.freeze(['upi->savings', 'cash->savings']),
  withdraw_savings: Object.freeze(['savings->upi', 'savings->cash']),
  rollover_sweep: Object.freeze(['upi->savings', 'cash->savings']),
});

export const ADJUSTMENT_REASONS = Object.freeze([
  'opening_balance',
  'reconciliation',
  'correction',
]);

export const ADJUSTMENT_DIRECTIONS = Object.freeze(['credit', 'debit']);

export const ROLLOVER_MODES = Object.freeze([
  'carry_forward',
  'sweep_to_savings',
  'cap_carryover',
]);

export const PERIOD_STATUSES = Object.freeze(['active', 'closed']);

export const RECURRING_KINDS = Object.freeze(['income', 'allowance', 'expense']);
export const RECURRING_FREQUENCIES = Object.freeze(['weekly', 'monthly', 'yearly']);
export const RECURRING_STATUSES = Object.freeze(['active', 'paused']);
export const RECURRING_OCCURRENCE_STATUSES = Object.freeze(['posted', 'skipped', 'deleted']);
export const RECURRING_STATE_LOCK_NAME = 'budget_manager_state_v1_recurring_lock';

export const MIN_CYCLE_START_DAY = 1;
export const MAX_CYCLE_START_DAY = 28;
export const TRANSITION_MIN_DAYS = 15;
export const MAX_NOTE_LENGTH = 140;
export const MAX_TITLE_LENGTH = 60;
export const MAX_SHORTCUT_NAME_LENGTH = 30;
export const MAX_GOAL_NAME_LENGTH = 50;
export const MAX_FRIEND_NAME_LENGTH = 40;
export const MAX_ISO_DATE_LENGTH = 64;
export const MAX_QUICK_SPEND_SHORTCUTS = 8;

export const DEFAULT_QUICK_SPEND_SHORTCUTS = Object.freeze([
  Object.freeze({ id: 'qs_chai', name: 'Chai', amountPaise: 2000, category: 'chai_snacks' }),
  Object.freeze({ id: 'qs_travel', name: 'Auto/Bus', amountPaise: 4000, category: 'travel' }),
  Object.freeze({ id: 'qs_lunch', name: 'Lunch', amountPaise: 8000, category: 'food_mess' }),
  Object.freeze({ id: 'qs_snacks', name: 'Snacks', amountPaise: 3000, category: 'chai_snacks' }),
]);
