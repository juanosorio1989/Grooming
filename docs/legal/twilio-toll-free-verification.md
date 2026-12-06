# Twilio toll-free verification: form answers

Answers to paste into Twilio Console → Messaging → Regulatory Compliance → Toll-Free Verification
(prepared 2026-12-05). The owner submits the form and buys the number; agents never do. Not published.

## Before submitting

1. `https://wagcast.com/privacy`, `/terms` and `/sms` are live (deploy `site/`, see `site/README.md`).
2. A toll-free number is bought in the Twilio account (about $2/month).
3. Have at hand: legal name, home or business address, phone and email of the contact person. Without
   an EIN, the business type is **Sole Proprietor**; Twilio may ask for a manual check (ID and selfie).

## Business

| Field | Answer |
|---|---|
| Business name | Wagcast (legal name of the sole proprietor if Twilio asks for it) |
| Business type / entity | Sole Proprietor (no EIN) |
| Business registration number | none (sole proprietor) |
| Website | https://wagcast.com |
| Address, contact | the owner's own details |
| Privacy Policy URL | https://wagcast.com/privacy |
| Terms and Conditions URL | https://wagcast.com/terms |

## Use case

| Field | Answer |
|---|---|
| Use case category | Customer Care (or "Account Notifications" if offered) |
| Estimated monthly volume | 1,000 |
| Opt-in type | Web Form |
| Opt-in proof URL | https://wagcast.com/sms |

**Use case description:**

> Wagcast is booking software for pet grooming shops in New York. We send transactional text
> messages to pet owners who booked an appointment and opted in: booking confirmations, reminders
> 24 h and 2 h before, changes and cancellations, a check-in message with a private link to follow
> their pet's visit, "running late" updates, and a "ready for pickup" message with the visit's report
> card. Messages are in English or Spanish. No marketing or promotional messages.

**Opt-in workflow description:**

> Pet owners opt in on the booking form at wagcast.com: the last step shows an unticked checkbox
> "Text me about my bookings and my pet's visits ... Message frequency varies. Message and data rates
> may apply. Reply STOP to opt out, HELP for help. Consent is not a condition of booking." with links
> to our Terms and Privacy Policy. Booking works without ticking it. Owners can change it later in
> their profile; when a shop's reception books by phone or in person, staff ask the owner and record
> the answer. Each consent change is stored with its time and source. Screenshot and full text:
> https://wagcast.com/sms

**Sample messages** (one per field):

1. `Wagcast: Max is booked at Happy Paws Grooming, Sat Dec 12, 10:00 AM. Manage your booking: https://wagcast.com/m/AbC123 Reply STOP to opt out.`
2. `Wagcast: Max is checked in at Happy Paws Grooming. Follow the visit: https://wagcast.com/t/AbC123`
3. `Wagcast: Max está listo para recoger en Happy Paws Grooming. Mira el reporte: https://wagcast.com/t/AbC123`

**Additional information:**

> Messages are sent on behalf of the grooming shop where the owner booked; the shop name is in every
> message, and the brand "Wagcast" starts every message. Links use our own domain (no URL
> shorteners). STOP, START and HELP are handled by Twilio's opt-out management.

## Risk to know

Carriers treat a toll-free number as belonging to one business. Wagcast is the business that
collects consent and sends the messages, so one number is fine for the pilot. If the reviewer
objects that several shops share it, the fallback is one verified number per shop (the roadmap's
"one sender per shop"). Rejection reasons and resubmissions: record them here.

## Rules for the code (Plan 06)

- Every message starts with `Wagcast:` and names the shop.
- Links on `wagcast.com` only; no shorteners.
- Only to customers with SMS consent on; a STOP webhook turns consent off (source `INBOUND_STOP`).
- Reminders and "running late" follow the frequency stated on `/sms`.
