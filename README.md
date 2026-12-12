# Parcel Tracker

A Google Apps Script that watches your Gmail for shipping notifications, pulls out the tracking numbers, and posts them to a [Home Assistant](https://www.home-assistant.io/) webhook. On the Home Assistant side you can then add each parcel to [17TRACK](https://www.17track.net/) (or do anything else you like with it).

## What it does

Every 15 minutes the script:

1. Searches Gmail for recent shipping emails: subjects like "shipped", "dispatched", "out for delivery" or "ready to collect", plus mail from common couriers (Australia Post, StarTrack, Aramex, CouriersPlease, Sendle, UPS, DHL, TNT, FedEx, AliExpress and Amazon). Receipts, invoices, order confirmations, surveys, refunds and replies/forwards are skipped.
2. Pulls tracking numbers out of each email. It checks the tracking links in the HTML body first, then falls back to text patterns ("Tracking number: …", "Consignment no. …", UPS `1Z…` numbers). Order numbers are filtered out.
3. Builds a readable name for the parcel, such as `Blue widget +2 (Some Shop)`, from the items listed in the email, falling back to the shop name and subject.
4. Looks for a delivery estimate ("Estimated delivery: 16 Dec", "arriving between Mon 15th and Wed 17th", …) and includes it as a date range.
5. POSTs each new tracking number to your Home Assistant webhook. A number it has already sent is only sent again if the email brings a new delivery estimate.
6. If an automated shipping email has **no** tracking number, sends a `no_number` notice instead, so you can chase it up. Senders listed in `NO_ALERT_SENDERS` are exempt.
7. Labels each processed thread (`Parcel Tracker/Done` by default) so it isn't processed again.

### Webhook payloads

Your Home Assistant automation receives JSON in one of these two shapes:

```json
{ "type": "add", "tracking_number": "AB123456789AU", "name": "Blue widget (Some Shop)",
  "subject": "Your order has shipped", "eta_from": "2026-01-16", "eta_to": "2026-01-18" }
```

```json
{ "type": "no_number", "name": "Some Shop: Your order is on its way", "subject": "Your order is on its way" }
```

`eta_from` and `eta_to` are `YYYY-MM-DD`, or empty strings when the email gives no estimate.

The Home Assistant side is in [`home-assistant/`](home-assistant/): a ready-made package with the webhook automation, 17TRACK delivery alerts, a parcel list with delivery estimates, and optional dashboard pinning.

## Setup

1. **Create the project.** Go to [script.google.com](https://script.google.com) → **New project**, and give it a name.
2. **Add the code.** Replace the contents of `Code.gs` with this repo's `Code.gs`.
3. **Add the manifest.** Open **Project Settings** (⚙️), tick **Show "appsscript.json" manifest file in editor**, then replace `appsscript.json` with this repo's version. Change `timeZone` to your own [time zone](https://en.wikipedia.org/wiki/List_of_tz_database_time_zones). It's used when reading dates like "tomorrow" in delivery estimates.
4. **Fill in your settings.** At the top of `Code.gs`, edit the "Your settings" part of `CONFIG` (see [Configuration](#configuration)).
5. **Set up the Home Assistant side** by following [`home-assistant/README.md`](home-assistant/README.md).
6. **Add the webhook URL.** In **Project Settings → Script Properties**, add a property named `HA_WEBHOOK_URL` whose value is your Home Assistant webhook URL. Keep it out of the code: anyone with the URL can post to your webhook.
7. **Authorise and dry-run.** Select `testExtract` in the function dropdown and click **Run**. Google will ask you to authorise the script. Because it's your own unverified script, you'll see a "Google hasn't verified this app" screen: click **Advanced → Go to (project name)** and allow it. `testExtract` then logs what it *would* send for your recent shipping emails, without sending anything.
8. **Test the webhook (optional).** Run `testWebhook`. It posts `TEST_TRACKING_NUMBER` to Home Assistant. Use a number that's already in 17TRACK so nothing new is added.
9. **Install the trigger.** Run `installTrigger` once. It creates a time-driven trigger that runs `run()` every 15 minutes, and removes any older `run` trigger first, so re-running it is safe. You can see it under **Triggers** (⏰).

### Permissions it asks for

- **Gmail**: to search your mail, read shipping emails, and create and apply the processed label.
- **External requests**: to POST to your Home Assistant webhook.
- **Triggers**: to schedule itself every 15 minutes.

## Configuration

Settings live in the `CONFIG` object at the top of `Code.gs`. The example values shipped in this repo are fake.

| Setting | Example | What it's for |
|---|---|---|
| `MY_ADDRESSES` | `['you@example.com']` | Your own address(es). Mail from these is ignored, so your own emails and forwards are never treated as shipping notices. |
| `TEST_TRACKING_NUMBER` | `'AB123456789AU'` | A number already in your 17TRACK list. Only used by `testWebhook()`. |
| `SEARCH_WINDOW` | `'newer_than:2d'` | How far back each run searches. Processed threads are labelled, so overlap is harmless. |
| `PROCESSED_LABEL` | `'Parcel Tracker/Done'` | Gmail label added to processed threads. Created automatically. |
| `NO_ALERT_SENDERS` | `[/@ebay\./i, /amazon\.com/i]` | Senders whose "shipped" emails never contain a tracking number, so no `no_number` notice is sent for them. |
| `MAX_REMEMBERED` | `300` | How many sent numbers and notices to remember for de-duplication. |

Script Properties:

| Property | Set by | What it's for |
|---|---|---|
| `HA_WEBHOOK_URL` | You | Your Home Assistant webhook URL. Treat it like a password. |
| `SENT` | The script | Its own memory of what it has already sent. Leave it alone. Delete it to start fresh. |

To support another courier, add a regex to `URL_PATTERNS` (for tracking links) or `TEXT_PATTERNS` (for numbers in the email text), and its sender domain to `QUERY_TERMS`.

## Functions you can run from the editor

| Function | What it does |
|---|---|
| `run()` | The real job. The trigger calls this. |
| `testExtract()` | Dry run over shipping emails from the last 4 years. Logs `WOULD ADD` / `NO NUMBER` lines and sends nothing. |
| `testWebhook()` | Posts `TEST_TRACKING_NUMBER` to Home Assistant once. |
| `installTrigger()` | (Re)installs the 15-minute trigger. |

## About this project

Built with AI assistance from [Claude](https://claude.ai) (Anthropic). Review the code before you run it against your own mailbox.

## License

[MIT](LICENSE) © Tammo32
