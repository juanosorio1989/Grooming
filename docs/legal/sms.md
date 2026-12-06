# SMS messages

> **Draft.** Public page for the Twilio toll-free verification: it shows how pet owners opt in to
> SMS. The consent box below must match what Plan 07 (booking step 3, Profile) and Plan 08
> (reception) build, word for word. This note is not published (`site/build.py` drops the leading quote).

Wagcast sends text messages to pet owners who book with a grooming shop that uses Wagcast, about
their own appointments and their pet's visit. We never send marketing messages.

## How you opt in

The first time you book online, the last step ("Sign in and confirm") shows this box. It is **not ticked** by
default, and you can book without ticking it.

<div class="consent">
<label><input type="checkbox" disabled> <span>Text me about my bookings and my pet's visits
(confirmations, reminders, changes, check-in, "ready for pickup") from Wagcast on behalf of my
grooming shop. Message frequency varies. Message and data rates may apply. Reply STOP to opt out,
HELP for help. Consent is not a condition of booking. <a href="/terms">Terms</a> ·
<a href="/privacy">Privacy</a></span></label>
</div>

You can also turn messages on or off later in your profile (Profile → Messages). If you book by
phone or at the counter, the shop's reception asks you first and records your answer:

> "Can we text you from Wagcast, on behalf of our shop, about this booking and your pet's visit?
> Message frequency varies, message and data rates may apply, and you can reply STOP to opt out."

Sign-in codes are sent only when you ask for one on the sign-in screen.

## What we send

- Booking confirmation, with a link to manage the booking.
- Reminders 24 hours and 2 hours before the appointment.
- Changes and cancellations.
- At check-in, a private link to follow the visit live.
- "Running late" when the estimated pickup time moves by 30 minutes or more (at most once an hour).
- "Ready for pickup", with the photo report card.
- Security notices about your account (for example, when a Google account is linked to your profile).

Messages are in English or Spanish, as you choose. Frequency varies with your appointments, usually
2 to 6 messages per visit.

## Examples

- "Wagcast: Max is booked at Happy Paws Grooming, Sat Dec 12, 10:00 AM. Manage your booking:
  https://wagcast.com/m/… Reply STOP to opt out."
- "Wagcast: Max is checked in at Happy Paws Grooming. Follow the visit: https://wagcast.com/t/…"
- "Wagcast: Max está listo para recoger en Happy Paws Grooming. Mira el reporte:
  https://wagcast.com/t/… Responde STOP para cancelar."


## Stop and help

- Reply **STOP** (or ALTO, PARAR, CANCELAR) to stop all messages. We send one confirmation and nothing after that.
- Reply **START** to turn messages back on.
- Reply **HELP** (or AYUDA), or write to [support@wagcast.com](mailto:support@wagcast.com).

Message and data rates may apply. Carriers are not liable for delayed or undelivered messages.
Your mobile information and SMS consent are never shared with third parties or affiliates for
marketing or promotional purposes. See our [Terms](/terms) and [Privacy Policy](/privacy).
