# Budget Manager 💰

A simple, privacy-focused personal finance web application for tracking everyday expenses, managing allowances and bills, planning savings, and settling shared costs.

**[🌐 Live Application](https://tejashchougale.github.io/Budget-Manager/)**

---

## ✨ Features

### 💳 Everyday Money Management
- **Expense Tracking & Categorization:** Record daily expenses across structured categories in rupee (`₹`) precision.
- **Cash & UPI Wallets:** Monitor Cash and UPI balances separately alongside your Savings wallet and daily Safe-to-Spend limit.
- **Quick Spend:** Log frequent expenses rapidly using One-Tap Spend chips and quick category shortcuts.
- **Income Tracking:** Record allowances and additional income, and monitor available funds.
- **Budget Management:** Configure period allowances, manage fixed monthly bills, and handle cycle rollover preferences.

### 🔄 Recurring Transactions & Shared Expenses
- **Recurring Transaction Schedules:** Create and manage recurring expense, income, and allowance schedules.
- **Confirm or Skip Due Entries:** Process or skip scheduled entries from the dashboard while keeping rule history intact.
- **Friend Expense Splits:** Record shared expenses and split amounts owed by friends.
- **Repayments & Settlements:** Track partial or full repayments and monitor pending settlements and outstanding balances.

### 🎯 Savings & Insights
- **Savings Goals:** Create target goals, allocate savings funds, and track progress.
- **Spending Streaks:** Track completed **No-Spend Days** and **Within-Budget** streaks.
- **Monthly Spending Insights:** Review top spending categories, highest spending weekday, Cash vs. UPI split ratios, category breakdowns, and monthly PDF summaries.

### 🔎 Transaction Search & Filters
- **Search Transaction Details:** Search case-insensitively across notes, categories, wallet labels, titles, split friend names, and `Recurring` / `Split` indicators.
- **Multi-Criteria Filters:** Filter by transaction type, wallet, category, and budget cycle or custom date range.
- **Amount Bounds & Combined Filtering:** Set minimum and maximum amount filters (`₹`) and combine search with active filters.
- **Sorting & Pagination:** Sort results by newest, oldest, highest amount, or lowest amount, and load additional entries cleanly with pagination.
- **Matching Totals & Reset:** View matching transaction counts and clear all active filters in one action.

### 🎨 Modern Interface
- **Fintech-Inspired Dashboard:** Clean, readable visual hierarchy for balances, period summaries, charts, and recent activity.
- **Light, Dark & System Themes:** Switch themes from the header toggle or Settings and persist your appearance preference separately across visits.
- **Responsive Layouts:** Adapted for mobile, tablet, and desktop screen sizes.
- **Keyboard Accessibility:** Clear focus styling, keyboard-friendly navigation and toggle controls, and ARIA status feedback.

### 📦 Data Management
- **JSON Export & Restore:** Export complete application backups as JSON and restore them with validation checks.
- **CSV Export:** Download transaction history in CSV format.
- **Local Browser Storage:** Store records directly in your browser without creating an account.

---

## ⚙️ Technology Stack

| Technology | Purpose |
|---|---|
| HTML5 | Application structure |
| CSS3 | Responsive design, themes, and styling |
| Vanilla JavaScript | Application logic |
| JavaScript ES Modules | Modular code organization |
| LocalStorage | Local financial data and preferences |
| Service Workers | App shell caching for available offline resources |
| Web App Manifest | Application metadata |

The application runs with zero external frameworks or build tools. The Service Worker caches the application shell and serves cached resources when available; some resources may still require an internet connection.

---

## 🔐 Privacy & Data Storage

Budget Manager keeps your records in your own browser:

- No account or login is required.
- Financial records are stored in browser LocalStorage.
- No cloud synchronization is configured.
- The application does not use a project backend to store financial records.
- JSON backup and restore are available.

> **Important:** Anyone with access to your browser profile may be able to access locally stored records. Clearing browser data or site storage can permanently remove them. Export regular backups.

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

Budget Manager uses JavaScript ES Modules and should be served over HTTP rather than opened directly as a local file.

---

## 🧪 Testing

The repository includes a browser-based test runner at:

`http://localhost:8000/tests/test-runner.html`

To inspect the automated test suite locally:

1. Start the local HTTP server (`python -m http.server 8000`).
2. Open `http://localhost:8000/tests/test-runner.html` in your browser.

**Latest recorded automated test result:** **67/67 tests passed, 0 failures.** *(Recorded baseline result; not re-executed during this documentation update.)*

Modern UI validation was also performed separately across major application routes, Light/Dark/System themes, and responsive viewport sizes.

---

## 📁 Project Structure

```text
Budget-Manager/
├── assets/
│   └── icons/
├── css/
│   ├── tokens.css
│   ├── base.css
│   ├── layout.css
│   └── components.css
├── js/
│   ├── domain/
│   ├── state/
│   ├── storage/
│   ├── ui/
│   └── app.js
├── tests/
│   ├── domain.test.js
│   └── test-runner.html
├── docs/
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
