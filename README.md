# Budget Manager 💰

A modern, privacy-focused, offline-first personal finance web application for tracking expenses, income, and transfers, monitoring budgets and recurring bills, analyzing spending patterns, planning savings goals, and settling shared costs.

**[🌐 Live Application](https://tejashchougale.github.io/Budget-Manager/)**

---

## ✨ Features

### 🖥️ Dashboard & Interface
- **Redesigned Fintech Dashboard:** Clear financial hierarchy showing daily **Safe-to-Spend**, a daily spending progress ring, Cash/UPI/Savings wallet cards, period cash flow, monthly summaries, savings goals, recurring due items, and recent transactions.
- **Consistent Multi-Route Navigation:** Unified navigation across **Dashboard**, **Analytics**, **Bills & Splits**, **History**, and **Settings**, paired with `+ New Entry` quick-add actions in the header and sidebar and Quick Actions on the dashboard.
- **Responsive Multi-Device Layouts:** Collapsible desktop sidebar, compact tablet icon rail with expandable overlay drawer, and fixed mobile bottom navigation bar.
- **Light, Dark & System Themes:** Pre-paint theme initialization prevents flash of wrong theme, with an instant header toggle and Settings selector persisted independently of financial data.

### 📊 Analytics & Spending Insights
- **Period KPIs & Interactive Switching:** Switch cleanly across active and closed budget cycles to inspect **Total Income**, **Total Expenses**, **Budget Remaining**, and **Savings Balance**.
- **Visual SVG Spending Charts:** Explore **Income, Expenses & Savings** across periods, **Daily Spending Trend** with daily limit markers, **Category Distribution** donut breakdowns, Cash vs. UPI split ratios, and **Spending by Day of Week** bars.
- **Spending Streaks & Insights:** Track completed **Within-Budget** and **No-Spend** day streaks alongside automated period insights and monthly PDF summary export.

### 💳 Transactions, Budgets & Recurring Schedules
- **Expense & Income Tracking:** Record expenses, allowances, extra income, and transfers across structured categories in rupee (`₹`) precision, and edit, duplicate, or delete transactions in History.
- **Cash & UPI Wallets:** Monitor spendable **Cash** and **UPI** balances separately alongside your **Savings** wallet and **Protected Reserve**.
- **Quick Spend & Quick-Add:** Log frequent expenses rapidly using One-Tap Spend chips, category shortcuts, Quick Actions, or the header and sidebar `+ New Entry` controls.
- **Budgets & Fixed Monthly Bills:** Configure cycle start days, expected monthly allowances, rollover modes, and fixed monthly bills with live budget utilization and reserve shortfall tracking in **Bills & Splits**.
- **Recurring Transaction Schedules:** Create and manage recurring expense, income, and allowance schedules, confirming or skipping due occurrences while keeping rule history intact.
- **Shared Expenses & Settlements:** Split expenses with friends and track partial or full repayments and pending balances.
- **Savings Goals:** Create target goals, allocate savings funds, and monitor progress bars.

### 🔎 Transaction Search, Filtering & Sorting
- **Search Transaction Details:** Search case-insensitively across notes, categories, wallet labels, titles, split friend names, and `Recurring` / `Split` indicators without cross-field false positives.
- **Multi-Criteria Filters:** Filter by transaction type, wallet, category, and budget cycle preset or custom date range.
- **Amount Bounds & Validation:** Filter by minimum and maximum amounts (`₹`) with simultaneous inline validation messages for invalid dates, amounts, or inverted ranges.
- **Sorting, Pagination & Totals:** Sort by newest, oldest, highest amount, or lowest amount, view matching counts, load entries incrementally, and clear all active filters in one click.

### ✨ Animations & Accessibility
- **Subtle Motion & Transitions:** Subtle route-entry stagger transitions, chart bar animations, toast exit transitions, and non-blocking modal closing transitions.
- **`prefers-reduced-motion` Support:** Both CSS media rules and JavaScript animation helpers respect `prefers-reduced-motion: reduce`.
- **Keyboard & Screen-Reader Accessibility:** Visible `:focus-visible` outlines, modal focus trapping with `Escape`/backdrop focus restoration, and accurate ARIA states (`aria-pressed`, `aria-expanded`, `aria-current`, `aria-invalid`, `role="progressbar"`, and live status feedback).

### 📦 Data Management & Backups
- **JSON Export & Restore:** Export complete application snapshots as JSON and restore them with schema migration and validation checks.
- **CSV Export & Import:** Export transaction logs and import validated CSV records into an active state.
- **Monthly PDF Reports:** Generate offline monthly summary PDF reports directly in the browser.

---

## ⚙️ Technology Stack

| Technology | Purpose |
|---|---|
| HTML5 | Application shell and semantic views |
| CSS3 | Responsive layouts, Light/Dark theme tokens, and motion |
| Vanilla JavaScript | Financial domain rules, state store, SVG charts, and views |
| JavaScript ES Modules | Zero-bundler modular code organization |
| LocalStorage | Client-side financial data and UI preference persistence |
| Service Workers | Application shell asset caching for offline availability |
| Web App Manifest | Installable PWA metadata and theme colors |

The application runs with zero external frameworks, fonts, or build tools. The Service Worker (`sw.js`) precaches the application shell assets (`APP_SHELL_ASSETS`) and serves matching cached resources when available; uncached requests or browser actions requiring connectivity remain dependent on network availability.

---

## 🔐 Privacy & Offline Storage

Budget Manager keeps your financial data on your own device:

- **No Account or Login Required:** Start using the application immediately with zero authentication setup.
- **Browser LocalStorage:** Financial records, periods, budgets, and preferences are stored locally in browser `LocalStorage`.
- **No Configured Cloud Sync:** There is no remote database or automatic cloud synchronization configured.
- **Service Worker Caching:** Cached application shell resources support reloading previously visited assets offline; full offline availability still depends on prior asset caching and browser support.
- **Backup & Restore Controls:** Export and restore full JSON backups whenever moving browsers or clearing storage.

> **Important:** Anyone with access to your browser profile can access locally stored records, and clearing site data can permanently remove them. Export regular JSON backups.

---

## 🚀 Run Locally

```bash
git clone https://github.com/TejashChougale/Budget-Manager.git
cd Budget-Manager
python -m http.server 8000
```

Then open in your browser:

```text
http://localhost:8000
```

Budget Manager uses JavaScript ES Modules and must be served over HTTP rather than opened directly via `file://`.

---

## 🧪 Testing

The repository includes a browser-based test runner at:

`http://localhost:8000/tests/test-runner.html`

To run the automated test suite locally:

1. Start a local HTTP server (`python -m http.server 8000`).
2. Open `http://localhost:8000/tests/test-runner.html` in your browser.

**Latest reported automated test suite result:** **100/100 tests passed, 0 failures.** *(Latest reported result from `tests/domain.test.js` via `tests/test-runner.html` covering automated domain calculations, storage/recovery checks, UI component tests, accessibility assertions, and Quick-Add modal checks; not rerun during this documentation-only update.)*

Separate browser end-to-end workflow and visual layout checks were also performed across application routes, Light/Dark/System themes, responsive viewports, and Service Worker offline reloading outside the 100-test suite runner.

---

## 📁 Project Structure

```text
Budget-Manager/
├── assets/
│   └── icons/
│       └── icon.svg
├── css/
│   ├── tokens.css
│   ├── base.css
│   ├── layout.css
│   └── components.css
├── docs/
│   └── service-worker-update-lifecycle.md
├── js/
│   ├── domain/
│   │   ├── analytics.js
│   │   ├── balances.js
│   │   ├── constants.js
│   │   ├── dates.js
│   │   ├── fixedExpenses.js
│   │   ├── goals.js
│   │   ├── money.js
│   │   ├── periods.js
│   │   ├── recurring.js
│   │   ├── safeToSpend.js
│   │   ├── splits.js
│   │   └── validation.js
│   ├── state/
│   │   ├── selectors.js
│   │   └── store.js
│   ├── storage/
│   │   ├── backup.js
│   │   ├── migrations.js
│   │   ├── pdfReport.js
│   │   └── storageAdapter.js
│   ├── ui/
│   │   ├── modals/
│   │   │   └── entryModal.js
│   │   ├── views/
│   │   │   ├── analyticsView.js
│   │   │   ├── billsView.js
│   │   │   ├── dashboardView.js
│   │   │   ├── historyView.js
│   │   │   ├── onboardingView.js
│   │   │   └── settingsView.js
│   │   ├── animate.js
│   │   ├── charts.js
│   │   ├── dom.js
│   │   ├── formatters.js
│   │   ├── icons.js
│   │   └── theme.js
│   └── app.js
├── tests/
│   ├── domain.test.js
│   └── test-runner.html
├── index.html
├── manifest.webmanifest
├── sw.js
└── README.md
```

---

## 👨‍💻 Developer

**Tejash Chougale**

- GitHub Profile: https://github.com/TejashChougale
- Repository: https://github.com/TejashChougale/Budget-Manager
- Live Application: https://tejashchougale.github.io/Budget-Manager/

---

<p align="center">
  <sub>Spend wisely. Save consistently.</sub>
</p>
