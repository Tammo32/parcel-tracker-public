# Parcel Tracker: Home Assistant side

The receiving end of the Apps Script. It takes the tracking numbers the script finds in your Gmail, adds them to [17TRACK](https://www.home-assistant.io/integrations/seventeentrack/), keeps a tidy parcel list with delivery estimates, and only notifies you when something needs your attention.

Everything is in one [package](https://www.home-assistant.io/docs/configuration/packages/) file, `parcels_package.yaml`.

## What's in the package

| Piece | What it does |
|---|---|
| **Parcels - Add From Gmail (webhook)** (automation) | Receives the script's POSTs. For `add`: records the email's delivery estimate, skips numbers 17TRACK already has, adds new ones, then checks they actually arrived in 17TRACK. If not, it tells you to add the number by hand. For `no_number`: tells you about the shipping email that had no tracking number. |
| **Parcels - 17TRACK Delivery Alerts** (automation) | Notifies you only when a parcel becomes ready for pickup, is delivered, fails delivery, or raises a carrier alert. In-transit updates stay silent. It only fires when a 17TRACK count goes *up*, so archiving a parcel doesn't trigger anything. |
| `sensor.parcels_active` | Count of undelivered parcels. The `parcels` attribute holds the full list, and `recently_delivered` holds anything delivered in the last 48 hours. Refreshes every 30 minutes and whenever a 17TRACK sensor changes. |
| `sensor.parcel_etas` | Delivery estimates from the shops' emails, keyed by tracking number in the `etas` attribute and pruned after 45 days. 17TRACK doesn't know these. |
| `input_text.parcels_pinned`, `script.parcel_toggle_pin`, `sensor.parcels_pinned_count` | Optional pinning, for showing chosen parcels on a dashboard. The script takes the parcel's position in the list (`slot`), which suits Mushroom cards. Set `source: recently_delivered` to pin or unpin from the delivered list; it defaults to `parcels` (in transit). |
| **Parcels - Auto-Unpin Finished Parcels** (automation) | Removes pins for parcels that have left the list, so delivered parcels drop off on their own. It never prunes against an empty list, so a refresh glitch can't wipe your pins. |

Dashboards aren't included. Build cards from `sensor.parcels_active` and `sensor.parcel_etas` to suit your own setup.

## Setup

1. **Add the 17TRACK integration** (Settings → Devices & services → Add integration → 17TRACK) and sign in with your 17TRACK account.
2. **Find its config entry ID.** Open the integration and choose **⋮ → Download diagnostics** (the `entry_id` is in the file). Or go to Developer tools → Actions, pick `seventeentrack.get_packages`, and choose the entry from the dropdown in UI mode, then switch to YAML mode to see the ID.
3. **Turn on packages** if you haven't already. In `configuration.yaml`:
   ```yaml
   homeassistant:
     packages: !include_dir_named packages
   ```
4. **Copy `parcels_package.yaml`** into your `packages/` folder, then replace:
   - `YOUR_17TRACK_CONFIG_ENTRY_ID` (4 places) with the ID from step 2
   - `notify.mobile_app_your_phone` with your phone's notify service (Developer tools → Actions → search "notify")
5. **Add the webhook ID** to `secrets.yaml`, as in `secrets.example.yaml`. Make it a long random string, because anyone who knows it can post to your webhook.
6. **Restart Home Assistant** (Developer tools → YAML → Check configuration first).
7. **Point the Apps Script at it.** In the Apps Script project's Script Properties, set `HA_WEBHOOK_URL` to `https://<your-home-assistant-address>/api/webhook/<your webhook ID>`. Your Home Assistant must be reachable from the internet (Nabu Casa, a Cloudflare tunnel, a reverse proxy and so on), because Apps Script runs on Google's servers. That's also why the trigger uses `local_only: false`.
8. **Test it.** Run `testWebhook()` in the Apps Script editor, using a number that's already in 17TRACK. It should be skipped quietly, and you'll see a run of the automation under its **Traces**.

## Webhook payloads

```json
{ "type": "add", "tracking_number": "AB123456789AU", "name": "Blue widget (Some Shop)",
  "subject": "Your order has shipped", "eta_from": "2026-01-16", "eta_to": "2026-01-18" }
{ "type": "no_number", "name": "Some Shop: Your order is on its way", "subject": "Your order is on its way" }
```

The automation cleans its inputs: tracking numbers are upper-cased and stripped to A–Z and 0–9 (minimum 8 characters), names are capped at 60 characters, and dates are ignored unless they're `YYYY-MM-DD`.

## Events you can use

| Event | Effect |
|---|---|
| `parcels_refresh` | Re-reads 17TRACK into `sensor.parcels_active` now. |
| `parcels_set_eta` (`tracking_number`, `eta_from`, `eta_to`) | Records or updates a delivery estimate. Send `eta_from` empty to remove it. |
