# Interactive quote system

A customer opens a private quote link, switches extras on and off, and accepts. The owner's phone buzzes when they open it, come back, change it, or accept it.

## Try it on your computer

1. Install Node.js 22.13 or newer.
2. Copy `.env.example` to `.env`. Set `OWNER_KEY` to a long password.
3. Install the **ntfy** app on the owner's phone. Make up a long random topic name, subscribe to it in the app, and put the same name in `NTFY_TOPIC`.
4. In this folder, run `npm start`.
5. Open `http://localhost:3000/owner`, make a quote, and open its link in a private window. The phone should buzz after about two seconds.

## Put it online

Use a host that runs Node and gives you a **permanent disk**. Without one, the database is wiped each time the app restarts. Serve it over https. Then set:

- the values from `.env`, in the host's settings page rather than in a file
- `BASE_URL` to the real https address
- `DB_FILE` to a path on the permanent disk, such as `/data/quotes.db`

Run one copy of the app only. The short "wait until they stop switching" timer lives in memory, so a restart in that moment drops that one alert. The customer's choices are still saved.

## Add WhatsApp or texts with n8n

Create a workflow that starts with a Webhook node (POST) and put its production address in `N8N_WEBHOOK_URL`. Each alert arrives as:

```json
{ "event": "opened", "title": "Quote opened", "message": "Hannah is viewing Kitchen extension",
  "quoteId": "...", "customer": "Hannah Reid", "phone": "07700 900123",
  "job": "Kitchen extension", "total": 42000, "link": "https://your-site/owner#..." }
```

`event` is `opened`, `returned`, `changed` or `accepted`. Add a Twilio or Superchat node after it. WhatsApp alerts that you start need an approved message template.

## Before a real customer uses it

- Check the quote wording, VAT, deposit and cancellation terms with the business. This page records a "yes"; it is not a signed contract or legal advice.
- Mention quote-view alerts in the business's privacy notice.
- The owner should check quotes from the owner page. Opening the customer link counts as an open.
- Anyone who knows the ntfy topic can read its alerts. They hold a first name, job and price only.
- Back up the database file.

Fonts: Host Grotesk and Geist Mono, both under the SIL Open Font License.
