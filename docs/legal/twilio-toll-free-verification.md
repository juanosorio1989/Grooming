# Twilio toll-free verification: form answers

Answers to paste into Twilio Console → Messaging → Regulatory Compliance → Toll-Free Verification
(prepared 2026-12-05). The owner submits the form and buys the number; agents never do. Not published.

## Before submitting

1. `https://wagcast.com/privacy`, `/terms` and `/sms` are live (deploy `site/`, see `site/README.md`).
2. A toll-free number is bought in the Twilio account (about $2/month).
3. On the Messaging Service of that number, turn on **Advanced Opt-Out** with branded replies, and add
   the Spanish keywords ALTO, PARAR, CANCELAR (opt-out) and AYUDA (help):
   - HELP: `Wagcast: appointment updates from your grooming shop. Help: support@wagcast.com. Msg frequency varies. Msg&data rates may apply. Reply STOP to opt out.`
   - STOP: `Wagcast: you will no longer receive messages. Reply START to resubscribe.`
   - START: `Wagcast: messages are back on. Reply STOP to opt out, HELP for help.`
4. Have at hand: legal name, home or business address, phone and email of the contact person. Without
   an EIN, the business type is **Sole Proprietor**; Twilio may ask for a manual check (ID and selfie).

## Business

| Field | Answer |
|---|---|
| Business name | the owner's legal name; "doing business as Wagcast" in Additional information (or "Wagcast" once a DBA is filed, see below) |
| Business type / entity | Sole Proprietor (no EIN) |
| Business registration number | none (sole proprietor) |
| Website | https://wagcast.com |
| Address, contact | the owner's own details |
| Privacy Policy URL | https://wagcast.com/privacy |
| Terms and Conditions URL | https://wagcast.com/terms |

## Use case

| Field | Answer |
|---|---|
| Use case category | Appointments (add Booking Confirmations if several can be chosen; confirm the names in the console) |
| Estimated monthly volume | 1,000 |
| Opt-in type | Web Form (add Verbal if several can be chosen: reception) |
| Opt-in proof URL | https://wagcast.com/sms |

**Use case description:**

> Wagcast is booking software for pet grooming shops in New York. We send transactional text
> messages to pet owners who booked an appointment and opted in: booking confirmations, reminders
> 24 h and 2 h before, changes and cancellations, a check-in message with a private link to follow
> their pet's visit, "running late" updates, a "ready for pickup" message with the visit's report
> card, and account security notices (a Google account linked to their profile). Messages are in English or Spanish. No marketing or promotional messages.

**Opt-in workflow description:**

> Pet owners opt in on the booking form at wagcast.com: the first time they book, the last step shows an unticked checkbox
> "Text me about my bookings and my pet's visits ... Message frequency varies. Message and data rates
> may apply. Reply STOP to opt out, HELP for help. Consent is not a condition of booking." with links
> to our Terms and Privacy Policy. Booking works without ticking it. Owners can change it later in
> their profile; when a shop's reception books by phone or in person, staff read a short script (on
> the page below) and record the answer. Each consent change is stored with its time and source.
> Mock-up of the consent box, its full text and the reception script: https://wagcast.com/sms

**Sample messages** (one per field):

1. `Wagcast: Max is booked at Happy Paws Grooming, Sat Dec 12, 10:00 AM. Manage your booking: https://wagcast.com/t/AbC123 Reply STOP to opt out.`
2. `Wagcast: Max is checked in at Happy Paws Grooming. Follow the visit: https://wagcast.com/t/AbC123`
3. `Wagcast: Max está listo para recoger en Happy Paws Grooming. Mira el reporte: https://wagcast.com/t/AbC123 Responde STOP para cancelar.`

**Additional information:**

> Messages are sent on behalf of the grooming shop where the owner booked; the shop name is in every
> message, and the brand "Wagcast" starts every message. Links use our own domain (no URL
> shorteners). STOP, START and HELP (and Spanish ALTO, PARAR, CANCELAR, AYUDA) are handled by
> Twilio Advanced Opt-Out with branded replies. Sole proprietor doing business as Wagcast.

## Owner questions

- **DBA:** a sole proprietor using the name "Wagcast" in New York usually needs an assumed-name
  certificate. Without one, submit under the legal name with "doing business as Wagcast".
  Decided 2026-12-06: submit without it now; file it before the first shop signs (see `docs/handoff.md`).
- When the real booking form exists (Plan 07), add a real screenshot to `/sms`.

## Risk to know

Carriers treat a toll-free number as belonging to one business. Wagcast is the business that
collects consent and sends the messages, so one number is fine for the pilot. If the reviewer
objects that several shops share it, the fallback is one verified number per shop (the roadmap's
"one sender per shop"). Rejection reasons and resubmissions: record them here.

## Rules for the code (Plan 06)

- Every message starts with `Wagcast:` and names the shop (the Google link notice too).
- The first message of an ES conversation (confirmation) ends with `Responde STOP para cancelar`;
  EN with `Reply STOP to opt out`.
- Links on `wagcast.com` only; no shorteners.
- Only to customers with SMS consent on.
- The number is shared by every shop, and Twilio blocks a number that replied STOP for all of them.
  So an inbound STOP (or ALTO, PARAR, CANCELAR) turns SMS consent off for **every** `customer` row with
  that phone, in every organization (source `INBOUND_STOP`); an inbound START/UNSTOP turns it back on
  for every row that STOP turned off (new source `INBOUND_START`: a migration, so an Opus task).
  HELP changes nothing.
- Reminders and "running late" follow the frequency stated on `/sms`.
