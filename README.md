# Yard Ledger — Batch & Costing Tracker

A password-protected stock and profit ledger for a construction materials store.
Every delivery is a **batch** with its own cost. Sales draw from the oldest batch
first (FIFO), so you always know the real cost of what you sold and the profit on
each batch once it is sold out.

## What's inside

| Tab | What it does |
|---|---|
| **Stock Yard** | Log a delivery (product, total cost, quantity, date). See active and sold-out batches with avg cost per unit, units remaining, and a month filter. Sell from one specific batch with **Log a sale**. A batch can be deleted only until something is sold from it. |
| **Record Sale** | Record several products in one go. Each row shows which batches it will draw from before you save, and blocks you if there isn't enough stock. |
| **Sales Log** | Every sale, filterable by date, product and batch, 15 per page, with totals and CSV export. **Undo** removes a sale and returns its units to the batches they came from. |
| **Monthly** | Pick a month (or press Prev / Next). Every date is listed with that day's sales, stock bought, other expenses and the difference. At the end: **total sales − total spending = amount** for the month, and spending by type (stock, rent, wages…). CSV export. |
| **Expenses** | Create expense names once (Rent, Wages, Transport…), then record amounts against them with a date and an optional note. Stock deliveries are counted as spending automatically, so only add other spending here. |
| **Stock Check** | Monthly physical count. Pick an "as of" date: each product shows what the app says was in stock at the end of that day. Type what you counted; the difference shows red (short) or green (extra). Print a count sheet, export CSV, and **Save this check** to keep a history (a record only — it never changes stock). Admin and salesman can count; only admin sees Rs. values and can delete a saved check within the edit time. |
| **Margins** | Each sold-out batch: absolute cost, total revenue, net profit and margin %, plus overall totals and CSV export. |
| **Khaata** | Running purchase/sale ledger for one product: qty in shop and value held in stock at cost. |
| **Products** | Add and rename products. A product can be deleted only if it was never stocked. |

Works on phones (tables turn into cards) and follows the device's dark mode.

## Admin and salesman

The sign-in screen has one password box; the password decides who you are.

| | Admin (`ADMIN_PASSWORD`) | Salesman (`SALESMAN_PASSWORD`) |
|---|---|---|
| Record sales, log a sale from a batch | ✓ | ✓ |
| Log stock deliveries | ✓ | ✓ |
| See Stock Yard, Record Sale, Sales Log | ✓ | ✓ |
| See Monthly, Expenses, Margins, Khaata, Products | ✓ | — |
| Delete a sale, or all sales of one day (within the edit time) | ✓ | — |
| Settings: passwords, edit time, sign out everyone | ✓ (password asked again) | — |
| Edit a sale's amount or date (within the edit time) | ✓ | — |
| Delete a delivery (within the edit time, before anything is sold from it) | ✓ | — |
| Add / rename products, add expenses | ✓ | — |

**Edit time (lock):** sales, deliveries and expenses can be edited or deleted only
until their edit time ends (24 hours after recording unless changed in Settings).
After that they are locked for everyone, admin included. Product and expense
names can still be renamed.

**Settings tab (admin only):** asks for the admin password again and stays open
10 minutes. From there the admin can change the admin password, change or turn
off the salesman password, change the edit time (1–168 hours; applies to new
entries only), sign out all devices, and see the settings history. Passwords set
in the app are stored hashed in the database. **Forgot the admin password?**
Change `ADMIN_PASSWORD` in Vercel and redeploy: the Vercel value always wins
after it is changed.

**Authenticator app (optional, recommended):** in Settings → Authenticator app,
scan the QR code with Google or Microsoft Authenticator. After that, opening
Settings needs the admin password **and** the 6-digit code from the phone
(each code works once). **Lost the phone?** Changing `ADMIN_PASSWORD` in Vercel
also switches the authenticator off.

Deleting a sale returns its units to the batches they came from, so stock,
margins, khaata and monthly totals stay correct. Editing a sale changes only
its amount or date; to change a quantity, delete the sale and record it again.
These rules are checked on the server, not just hidden in the page.
Leave `SALESMAN_PASSWORD` unset if you only want the admin login.

## Project layout

```
public/index.html   the whole front end (no build step)
api/_lib.js         database connection, table setup, sign-in cookie, helpers
api/login.js        POST password → sets a 30-day sign-in cookie
api/logout.js       clears the cookie
api/data.js         GET everything the app shows
api/products.js     add / rename / delete products
api/batches.js      add / delete batches (deliveries)
api/sales.js        record sales (FIFO, in one transaction) / undo a sale
api/expenses.js     add / delete expenses (rent, wages, …)
api/expense-heads.js add / rename / delete expense names
api/stock-checks.js monthly stock counts (save / list / delete)
api/settings.js     admin settings (passwords, edit time, sign out everyone)
dev-server.js       runs the same app on any computer with Node, without Vercel
```

The database tables are created automatically on the first request — there is
no separate setup step.

## Deploy on Vercel (free)

1. **Make a database.** The easiest is [Neon](https://neon.tech) (free tier):
   create a project and copy its connection string
   (`postgres://…?sslmode=require`). Supabase or Vercel's own Postgres
   (Storage → Create Database → Neon) work the same way.
2. **Put the code on GitHub.** Create a new repository and upload this folder
   (everything except `node_modules`).
3. **Import into Vercel.** On vercel.com: *Add New → Project →* pick the repo.
   Framework preset: **Other**. Leave build settings empty.
4. **Add environment variables** (Project → Settings → Environment Variables):
   - `DATABASE_URL` — the connection string from step 1
     (if you created the database from Vercel's Storage tab, `POSTGRES_URL` is
     added for you and also works)
   - `ADMIN_PASSWORD` — the admin password
   - `SALESMAN_PASSWORD` — optional, the salesman's password (must be different)
   - `SESSION_SECRET` — optional, any long random text
5. **Deploy.** Open the URL Vercel gives you, sign in, and start by adding your
   products in the **Products** tab.

After changing an environment variable, redeploy (Deployments → ⋯ → Redeploy).

## Run on your own computer

Needs Node 18+ and a Postgres database (a Neon URL works fine here too).

```bash
npm install
cp .env.example .env      # then edit DATABASE_URL and ADMIN_PASSWORD
npm run dev               # open http://localhost:3000
```

`dev-server.js` can also run the app on any VPS: `PORT=8080 npm start`
(put it behind HTTPS, e.g. with Caddy or Nginx).

## How the numbers work

- **Avg cost / unit** = batch total cost ÷ quantity bought.
- **FIFO**: a sale takes units from the batch delivered earliest; if that batch
  runs out mid-sale, the rest comes from the next one. Batches are locked during
  the save, so two people selling at once can't take the same units.
- **Revenue per batch**: when one sale spans two batches, its amount is split in
  proportion to the units taken from each.
- **Net profit** (Margins) = revenue from a sold-out batch − its total cost.
- **Monthly amount** = all sales received in the month − (stock deliveries paid
  for in the month + other expenses in the month). It is money in vs money out,
  so a month where you stock up heavily can show a minus even if sales were good.
- **Held in stock** (Khaata) is at cost: a delivery adds its total cost; a sale
  subtracts only the cost of the units that left, whatever they sold for.

## Backups

Your data lives in your Postgres database. Neon and Supabase keep automatic
backups; you can also export from the Sales Log and Margins tabs as CSV, or run
`pg_dump "$DATABASE_URL" > backup.sql` from any computer.

## Security notes

- One admin password and one optional salesman password. The sign-in cookie is signed, HttpOnly and lasts
  30 days. Wrong passwords are slowed down to discourage guessing.
- Use a strong password, and only open the site over HTTPS (Vercel does this
  automatically).
