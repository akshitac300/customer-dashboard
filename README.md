# Shopify Customer Purchase & Loyalty Milestone Dashboard 💎

A full-stack, local-first customer purchase tracking dashboard with **3, 6, 9 purchase milestone benefits** and **automatic 9-order cycle resets**. Backed by a local **SQLite database** directly viewable and queryable in **DB Browser for SQLite**, with hybrid data integration for **Excel (.xlsx)**, **CSV**, **Google Sheets**, and the **Shopify Admin API**.

---

## 🌟 Key Features

1. **3 / 6 / 9 Milestone Reward System**:
   - **Order 3**: Free Gentle Amino Powerwash.
   - **Order 6**: Free Travel Minis Kit.
   - **Order 9 (Max)**: $100 Discount, then the cycle resets.
2. **Automatic 9-Order Cycle Reset**:
   - When a customer completes their 9th order, they reach cycle completion.
   - On the 10th order (or next cycle), their active cycle purchase counter resets back to 0 (starting Cycle #2, #3, etc.).
   - Lifetime purchases, total spend, and historical reward redemption logs are **permanently preserved**.
3. **Local SQLite Database (`customer_loyalty.db`)**:
   - Ready to open immediately in **DB Browser for SQLite** on Windows.
   - Standard tables: `customers`, `orders`, `reward_redemptions`, `settings`.
4. **Hybrid Ingestion & Export**:
   - **Excel & CSV Import**: Drag-and-drop Shopify customer or order exports.
   - **Google Sheets Sync**: Synchronize directly from a published Google Sheet CSV link.
   - **Direct Shopify Admin API**: Connect your Shopify store domain and Admin API Access Token to sync live.
   - **One-Click Export**: Download formatted Excel (`.xlsx`) workbooks with multiple sheets (Customers, Orders, Redemptions) or Google Sheets-ready CSV.
5. **Modern, High-Aesthetic UI**:
   - Sleek dark theme with glowing bronze, silver, gold, and emerald accents.
   - Visual 0–9 milestone steppers on table rows and customer cards.
   - Full reward redemption management (mark as Claimed / Pending with fulfillment notes).
   - Purchase simulator (`+1 Order`) to test transitions and cycle resets live.

---

## 🚀 Quick Start

### 1. Install Dependencies
```bash
npm install
```

### 2. Run the Dashboard
```bash
npm start
```
The dashboard will be available at:
👉 **http://localhost:3000**

### 3. Run Automated Tests
```bash
npm test
```

### 4. Run Scale & Stress Testing (1,000+ Customers)
```bash
node scale_test.js
```

---

## 🕒 Automated Daily Shopify Sync

The backend includes a background scheduler (`node-cron`) that automatically synchronizes your Shopify store once a day:
- **Default Schedule**: Daily at Midnight (`0 0 * * *`).
- **Configuration**: Open the **Settings Modal** (gear icon) to toggle auto-sync on/off, customize the sync time, or click **⚡ Run Daily Sync Now** to trigger an immediate sync test.
- **Header Status**: Displays live sync status (`Auto-Sync: Daily Active`).
- **Audit Logs**: All sync executions and results are permanently logged in the SQLite `settings` table.

---

## 🗄️ Using DB Browser for SQLite

The database file `customer_loyalty.db` is located directly in the project root:
```
customer-dashboard/
  ├── customer_loyalty.db    <-- Open this in DB Browser for SQLite
  ├── database.js
  ├── server.js
  ├── public/
  └── ...
```

1. Open **DB Browser for SQLite** on your computer.
2. Click **Open Database** (Ctrl+O) and select `customer_loyalty.db`.
3. Browse tables:
   - `customers`: View lifetime orders, `current_cycle_orders` (0–9), `current_cycle_number`, and Order 3/6/9 reward claim flags.
   - `orders`: View individual orders linked by foreign key `customer_id`.
   - `reward_redemptions`: Audit trail of all redeemed perks with timestamps and admin notes.
   - `settings`: Configurable reward names and API keys.

---

## 📊 How the 9-Order Cycle Reset Works

| Purchase # | Cycle # | Purchases in Cycle | Milestone Status |
|:---:|:---:|:---:|:---|
| 1 - 2 | Cycle 1 | 1 - 2 | In progress towards Order 3 |
| **3** | Cycle 1 | **3** | **Order 3 reward unlocked** (Free Gentle Amino Powerwash) |
| 4 - 5 | Cycle 1 | 4 - 5 | In progress towards Order 6 |
| **6** | Cycle 1 | **6** | **Order 6 reward unlocked** (Free Travel Minis Kit) |
| 7 - 8 | Cycle 1 | 7 - 8 | In progress towards Order 9 |
| **9** | Cycle 1 | **9** | **Order 9 reward unlocked** ($100 Discount, cycle max) |
| **10** | **Cycle 2** | **1** | 🔁 **Cycle 1 Completed. Resets to 1/9 in Cycle #2** |
| **12** | Cycle 2 | 3 | **Order 3 reward unlocked for Cycle #2** |

---

## 🔐 Role-Based Access Control (RBAC) & Internal Staff Security

The dashboard is designed exclusively for **internal staff**, featuring granular role-based permissions and optional perimeter password protection:

### Default Staff Accounts

| Role | Username | Password | Permissions |
|:---|:---:|:---:|:---|
| 👑 **Store Administrator** (`admin`) | `admin` | `admin123` | **Full Access**: Customer lookup, claim/unclaim perks, modify sync schedule/settings, trigger Shopify sync, run scale tests, and manage staff users. |
| 🛡️ **Fulfillment Team** (`staff`) | `staff` | `staff123` | **Operational Access**: Look up customers, record new orders (`+1 Order`), and fulfill/claim rewards. Settings and API configurations are locked. |
| 👁️ **Support Specialist** (`viewer`) | `support` | `view123` | **Read-Only Access**: Search customers, inspect 3/6/9 milestone progress, and view past redemption audit logs. Cannot claim perks or alter data. |

Staff users can switch profiles or sign in via the role badge in the upper right corner of the header.

### Perimeter Staff Password (Optional Ingress Gate)
To place the entire site behind a private access barrier on the public internet, configure the `STAFF_PASSWORD` environment variable in your cloud host (Render, Fly.io, or Vercel). The server will enforce HTTP Basic Authentication before serving any page or API route.

---

## ☁️ Deployment Guide

For complete deployment instructions for **Render**, **Fly.io**, and **Vercel**, refer to [DEPLOYMENT.md](DEPLOYMENT.md).

