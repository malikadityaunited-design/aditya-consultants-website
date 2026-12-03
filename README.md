# ADITYA CONSULTANTS booking website

Static website plus Vercel Functions for weekday consultation booking. India consultations cost INR 3,000 and UK consultations cost GBP 50. New bookings for both markets use Cashfree Hosted Checkout.

## Booking behavior

- Monday to Friday, 09:00–21:00 India Standard Time; 45-minute consultations with 15-minute gaps.
- UK customers see appointment times in Europe/London local time (GMT/BST); appointments remain stored in IST.
- The server fixes the price, reserves each slot in Upstash Redis for up to 30 minutes, and creates a Cashfree order in INR or GBP. The browser opens Cashfree Hosted Checkout using the returned payment session ID. Provider credentials never enter browser code or the Git repository.
- The booking result endpoint checks the Cashfree order and its payments server-side. The signed Cashfree webhook can also confirm payment when a customer does not return to the site.
- Razorpay checkout is no longer used to create new bookings. Legacy Razorpay status and webhook handling remain only to reconcile bookings created before the switch; remove its Vercel credentials after all earlier pending payments have been resolved.
- A phone number is required because Cashfree requires it when creating an order.
- Pending booking records expire after up to seven days; confirmed records are retained until 90 days after the appointment.
- Card details are entered on Cashfree’s hosted payment page and are not collected or stored by this site.
- Booking records can be reviewed at `/admin.html`; there is no automatic email notification to the business.

## Cashfree configuration

Add these Vercel Production environment variables, then redeploy:

- `CASHFREE_ENVIRONMENT=production`
- `CASHFREE_CLIENT_ID` — Cashfree Production App ID
- `CASHFREE_CLIENT_SECRET` — Cashfree Production Secret Key
- `UPSTASH_REDIS_REST_URL`
- `UPSTASH_REDIS_REST_TOKEN`
- `SITE_URL` — `https://adityaconsultants.vercel.app`

Configure Cashfree to send payment webhooks to `https://adityaconsultants.vercel.app/api/cashfree-webhook` and enable the relevant successful payment event(s) in the Cashfree dashboard. The order also supplies this notification URL at creation. INR payments require domestic payments enabled; GBP payments require international payments and GBP to be enabled for the merchant account. Cashfree notes that non-INR orders depend on its supported currency list and minimum amount rules. Confirm GBP activation in the merchant dashboard before accepting live UK bookings.

Keep the legacy Razorpay credentials only while older Razorpay bookings may still need status reconciliation. They are not used by the new checkout. Do not commit credentials to this repository.

## Other Vercel variables

- `BOOKING_ADMIN_TOKEN` — a long random secret for `/admin.html`
- `RESEND_API_KEY` — Resend API key with permission to send booking emails
- `BOOKING_EMAIL_FROM` — verified Resend sender, for example `ADITYA CONSULTANTS <bookings@your-verified-domain>`

Booking emails are sent through Resend only after payment has been verified, or after an administrator successfully reschedules or cancels an appointment. The branded templates match the website’s charcoal, ivory, and gold palette and include the circular ADITYA mark. UK appointments show both UK local time and the IST equivalent. Configure a verified sending domain in Resend, then add the two email variables to Vercel Production. Email delivery is idempotent so retried payment notifications do not create duplicate messages. The admin portal reports when an update email is not configured or could not be sent.

## Vercel

Import the repository with the Other framework preset, an empty build command, and the project root as the output directory. Vercel detects functions in `api/` and serves static pages from the repository root.

## Booking calendar and admin changes

- The booking page shows a month calendar beside the available start times for the selected date. Weekends and dates outside the booking window are disabled. UK customers see times in their Europe/London timezone; appointments are stored as IST start times.
- The private admin page supports Upcoming, Pending payment, Past, Cancelled, and All filters plus search. Only confirmed future appointments can be changed.
- Rescheduling moves the paid appointment to a currently open weekday/time and keeps its existing payment. Cancellation frees the slot and marks the booking cancelled; it does not issue a refund, consistent with the published refund policy.
- Administrative changes use the `BOOKING_ADMIN_TOKEN` and update Upstash atomically with the slot reservation, so a reschedule cannot take a time that another client has already reserved.
