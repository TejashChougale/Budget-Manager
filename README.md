# Budget Manager 💰

**Personal Finance & Expense Tracking Website**

Budget Manager is a personal finance website designed to make everyday money management easier. Track expenses, manage budgets, monitor savings, and understand your spending habits through one simple interface.

[🌐 Visit Budget Manager](https://tejashchougale.github.io/Budget-Manager/)

---

## ✨ Key Features

- **Expense Tracking:** Record and categorize daily expenses.
- **Cash & UPI Wallets:** Track spending across payment methods.
- **Quick Spend:** Add frequent expenses with one tap.
- **Budget Management:** Manage allowances, fixed bills, and rollover.
- **Friend Splits:** Track shared expenses and pending settlements.
- **Savings Goals:** Set targets and monitor progress.
- **Spending Streaks:** Track No-Spend Days and within-budget streaks.
- **Monthly Insights:** Analyze spending categories, payment methods, and spending patterns.
- **Data Backup:** Export and restore records using JSON and CSV.

---

## 🔍 Advanced Transaction Search & Filters

Find and review records quickly in the **History** tab without affecting wallet balances or budget calculations:

- **Instant Search:** Filter transactions case-insensitively across notes, raw and display categories, transaction titles, fixed bill names, income sources, and split friend names.
- **Type & Wallet Filters:** Narrow results by transaction type (`All`, `Income`, `Expenses`, `Transfers`, `Repayments`) and payment method (`All Wallets`, `Cash`, `UPI`, `Savings`).
- **Category & Date Filtering:** Filter by expense category, select a budget cycle date preset, or pick custom **From** and **To** dates.
- **Amount Range Bounds:** Set optional minimum and maximum transaction amounts (`₹`) inside the expandable filter drawer.
- **Combined Filtering:** Combine search terms with any active filters using `AND` logic.
- **Flexible Sorting:** Order results by **Newest first**, **Oldest first**, **Highest amount**, or **Lowest amount**.
- **Paginated Results:** Load an initial batch of **50 transactions** with **Show More** for larger histories.
- **Clear Filter Controls:** Track matching transaction totals and the active-filter badge count (`Filters (N)`), and reset all criteria at once with **Clear All Filters**.

---

## ⚙️ Technology Stack

| Technology | Purpose |
| --- | --- |
| HTML5 | Website structure |
| CSS3 | Styling and responsive design |
| Vanilla JavaScript | Application functionality |
| ES Modules | Code organization |
| LocalStorage | Browser-based data storage |
| Service Workers | Website resource caching |

No frontend frameworks or build tools required.

---

## 🔒 Privacy & Data Storage

- No account or login required.
- Financial records are stored in the browser's local storage.
- No cloud synchronization is configured.
- JSON backup and restore are available.

> **Note:** Clearing browser data can remove stored financial records. Keep regular backups.

---

## 🚀 Run Locally

```bash
git clone https://github.com/TejashChougale/Budget-Manager.git
cd Budget-Manager
python -m http.server 8000
```

Visit `http://localhost:8000` in your browser.

---

## 📁 Project Structure

```text
Budget-Manager/
├── css/
├── js/
│   ├── domain/
│   ├── state/
│   ├── storage/
│   └── ui/
├── tests/
├── index.html
├── sw.js
└── README.md
```

---

## 👨‍💻 Developer

**Tejash Chougale**  
[GitHub Profile](https://github.com/TejashChougale)

<p align="center">
  <strong>Budget Manager</strong><br>
  <sub>Spend wisely. Save consistently.</sub>
</p>
