# BTL Label Autopilot

Make a sale, and the shipping label prints by itself, with what to pack written on it in big letters.

Works with Etsy, eBay, Shopify, WooCommerce, Amazon and the other stores [Shippo](https://goshippo.com) connects to, plus your own Stripe checkout. The only thing you buy is an ESP32-S3 board, a common microcontroller (about $6 to $10, once). The rest is free: it runs on a free Cloudflare account, and Shippo's free plan includes 30 labels a month (then 7¢ a label, plus postage, as of November 2026).

You need:

- an **ESP32-S3 board** (a common ~$6 to $10 microcontroller) plugged into your USB label printer, running the free **[BTL Print Bridge](https://github.com/BTLtech1/esp32-label-printer-bridge)** firmware, version **1.9.2 or newer**
- a **Shippo** account with your stores connected
- a free **Cloudflare** account and a free **GitHub** account

Video walkthrough: coming soon on [BTL's YouTube](https://www.youtube.com/@BTLPhotoTech). Step-by-step guide with pictures: coming soon on [btlstore.com](https://btlstore.com/guides/).

## How it works: a mailbox on the internet

```mermaid
flowchart LR
  S["Sale on Etsy, eBay, Shopify..."] --> SH["Shippo<br/>imports the order"]
  SH --> A["Label Autopilot<br/>(your free Cloudflare Worker)<br/>buys the label, drops it in the mailbox"]
  W["Your own site<br/>(Stripe, optional)"] --> A
  A -- "the bridge checks every few seconds<br/>over your Wi-Fi" --> B["BTL Print Bridge"] --> P["Label printer"]
```

1. **You make a sale.** Shippo imports the order from your store.
2. **Every 5 minutes, Label Autopilot asks Shippo for new paid orders.** For each one it buys the cheapest label under your price limit and drops it in its mailbox (a print queue).
3. **Your bridge checks the mailbox every few seconds** over your Wi-Fi, like a phone opening a website. If there's a label, it prints it and says "got it".

Your computer can be off. Nothing reaches into your home network, so there's no router setup. If the printer is unplugged or out of power, labels wait in the mailbox (up to 14 days) and print when it's back.

## Ship by hand

Got an order by message, text or in person? On the settings page, **Ship by hand**: paste the address the way
the buyer sent it, type what's in the box (like `2x Gen 3`), and press **Check the price**. The next page shows
the cheapest label and the address it read, so you can fix anything. Nothing is bought until you press **Buy**,
and it never spends more than the price it showed you or your limit. The label prints like any other order,
with your item codes and `HD` (by hand). US addresses only; buy international ones in Shippo.

## Set it up (about 10 minutes)

### 1. Shippo

1. Sign up at [Shippo](https://try.shippo.com/pgl8mymf82zu) and add a payment method (labels are charged to it). That's my referral link: you get $50 in label credit after your first $50 of labels, and I get a small reward.
2. Connect your stores: **Settings → Stores** (Etsy, eBay, Shopify...).
3. Make a **Live** API token on Shippo's API page. It starts with `shippo_live_`. Keep the tab open.
4. Optional, for free test labels: also copy the **Test** token (`shippo_test_`).
5. Set labels to print right on a label printer: **Settings → Shipping labels**, label size **4×6**, format **PDF**. Labels the autopilot buys are always 4×6; this fixes the ones you buy by hand, which otherwise land in the corner of a letter page.

### 2. GitHub

Make a free account at [github.com](https://github.com/signup) if you don't have one. Cloudflare keeps your copy of the code there and uses it for one-click updates. You won't need to touch any code.

### 3. Cloudflare

Click the button. Cloudflare asks you to sign in (or make a free account) and to connect your GitHub account.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/BTLtech1/btl-label-autopilot)

Tick **Create private Git repository**. Then it asks for two things:

- **SHIPPO_API_KEY**: paste your Live Shippo token.
- **ADMIN_PASSWORD**: make up a password for your settings page.

Click **Deploy**. When it's done, open your new Worker's address (it ends in `.workers.dev`) and add `/admin` to the end. Sign in with your password (any username).

### 4. Settings page

Fill in:

- **Return address**, including email and phone (Shippo requires them).
- **Packages**: the sizes you ship in (a 6x9 mailer, a small box...). Item codes can pick which one an item needs.
- **Never spend more than**: orders whose cheapest label costs more wait for you in Shippo instead.
- **Item codes**: if an item's title contains these words, its code prints big on the label (`gen 3` → `G3`). Add the packed weight too if you know it.
- **Shippo test key** (optional), for free test labels.

Tick **Buy and print labels by themselves** and **Save**. Only orders placed after this moment are touched, so old open orders never get surprise labels.

### 5. Bridge

The settings page shows a **Queue URL** and **Queue token** with Copy buttons. On your bridge's page, open **Settings** and paste them into **Queue URL** and **Queue token**, then save.

Click **Print a free test label** on the settings page. It should print within a few seconds, with `TEST` in the corner.

## What the label says

`2x G3, SD / ET` means: two G3s and one SD, from Etsy. Store tags (ET, EB, SH, AZ, WC, ST) can be changed or switched off on the settings page.

## When labels are bought

On the settings page, choose **Right away**, **After a wait** (so buyers can cancel first) or **In batches at set times** (like 07:00 and 13:00). Website orders that get refunded while waiting are skipped. Etsy, eBay and other stores also depend on how often Shippo imports their orders (real time or up to an hour).

If a label isn't bought (over your limit, international, address problem), a big **NEEDS YOU** slip prints instead, so the order isn't forgotten. It also fixes one common buyer typo by itself: the house number alone on the first street line and the street name on the second (from typing "2019, E Silver St"), which Shippo can't verify. The slip says why in a few words (for example "Address problem", "No rates offered" or "Payment failed"); the full reason is under **Recent labels** on the settings page.

Optional: on a Saturday, the day's first label can be followed by a **NO MAIL SUNDAY** slip, as a reminder that the post office is closed the next day. It's off until you tick it on the settings page, and then it only prints on Saturdays when a label was bought.

## More than one printer

Pack different products in different spots? Add up to 4 printers on the settings page (each needs its own bridge), then pick a printer for each item code. Each printer gets its own Queue token. Orders with items for different printers go to the printer you choose.

## Your own website (Stripe, optional)

If you sell through your own Stripe Checkout:

1. In Stripe, make a **restricted key** with only **Checkout Sessions: Read**.
2. Add a webhook at **Developers → Webhooks**: endpoint `https://<your worker>.workers.dev/stripe`, event `checkout.session.completed`. Copy its signing secret (`whsec_...`).
3. In Cloudflare, open your Worker → **Settings → Variables and Secrets**, and add two **Secrets**: `STRIPE_API_KEY` (the restricted key) and `STRIPE_WEBHOOK_SECRET` (the `whsec_` secret).

Website orders print within seconds, tagged `ST`. If a label can't be bought (over your limit, bad address), the order is put in Shippo for you to handle.

## Updating

Your settings page says when a new version is out. To update:

1. Open your own copy on GitHub (Cloudflare made it when you clicked Deploy) and click the **Actions** tab.
2. Click **Update Label Autopilot** on the left, then **Run workflow** → **Run workflow**.

About a minute later Cloudflare redeploys it by itself. Your settings, address and print queue are kept.

No **Update Label Autopilot** in the list (copies made before 1.4.1)? Update by hand once, and you'll have
it from then on: open [src/index.js](src/index.js) here and click **Copy raw file** (the two-squares button
above the code); in your copy open `src/index.js`, click the pencil icon, select everything (Ctrl+A), paste and
**Commit changes**. Do the same for `version.json`, then add the file
[.github/workflows/update.yml](.github/workflows/update.yml) the same way (**Add file** → **Create new file**,
name it `.github/workflows/update.yml`).

## Problems

| What you see | Fix |
| --- | --- |
| "address_from.email/phone must not be empty" | Fill in email and phone in your return address. |
| Bridge log says `Queue: HTTP 401` | The token on the bridge doesn't match. Copy it again from the settings page. |
| Bridge log says `Queue: HTTP 426` | Update the bridge firmware (its page → Firmware → Update now). |
| Label prints as gibberish or not at all | On the bridge's settings, set **Printer language** to match your printer (ZPL or TSPL). |
| An order didn't print | Check **Recent labels** on the settings page. "Not bought" says why. You can always buy it in Shippo by hand. |
| Label printed but blank | Out of labels, or the printer was asleep. Reprint from that order in Shippo (no extra charge). |

## Using an AI assistant?

Point it at [AGENTS.md](AGENTS.md). It explains how this works, what's safe to change and how to test without buying real labels.

## Privacy and safety

- Your keys are stored as Cloudflare secrets. The settings page is behind your password.
- Customer addresses go only between Shippo and your printer. Nothing is sent anywhere else.
- Old print jobs delete themselves after 14 days.

## Credits

Made by [BTL](https://btlstore.com). I designed and tested this; the code was written with help from AI (Claude). MIT license.
