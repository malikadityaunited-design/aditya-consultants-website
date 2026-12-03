import {
  json, readBooking, paypal, confirmPaidPaypalBooking, releaseHold,
  writeBooking, SLOT_HOLD_SECONDS, PENDING_RECORD_SECONDS
} from "../lib/booking.js";

export async function POST(request) {
  let body;
  try { body = await request.json(); } catch { return json({ error: "Invalid request." }, 400); }
  const id = String(body.booking_id || "");
  const orderId = String(body.order_id || "");
  if (!/^[0-9a-f-]{36}$/i.test(id) || !/^[A-Z0-9-]{8,64}$/i.test(orderId)) {
    return json({ error: "Booking or PayPal order reference is invalid." }, 400);
  }
  try {
    const booking = await readBooking(id);
    if (!booking || booking.paypal_order_id !== orderId || booking.market !== "United Kingdom") {
      return json({ error: "PayPal order did not match this booking." }, 409);
    }
    if (booking.status !== "pending_payment") {
      return json({ status: booking.status === "confirmed" ? "confirmed" : booking.status }, booking.status === "confirmed" ? 200 : 409);
    }
    if (Date.now() > Date.parse(booking.created_at) + SLOT_HOLD_SECONDS * 1000) {
      await releaseHold(booking.date, booking.time, id);
      await writeBooking(id, { ...booking, status: "payment_expired" }, PENDING_RECORD_SECONDS);
      return json({ error: "The 30-minute booking hold expired. Please choose a new appointment time before paying." }, 410);
    }

    let order = await paypal("/v2/checkout/orders/" + encodeURIComponent(orderId));
    const unit = order.purchase_units?.[0];
    if (order.id !== orderId || unit?.reference_id !== id || unit?.custom_id !== id
      || unit?.amount?.currency_code !== "GBP" || unit?.amount?.value !== "50.00"
      || unit?.payee?.email_address?.toLowerCase() !== "adityamalik@atomicmail.io") {
      return json({ error: "PayPal order details did not match this booking." }, 409);
    }
    if (order.status === "APPROVED") {
      order = await paypal("/v2/checkout/orders/" + encodeURIComponent(orderId) + "/capture", {
        method: "POST",
        headers: { "PayPal-Request-Id": "ac-" + id },
        body: "{}"
      });
    }
    const paymentUnit = order.purchase_units?.[0];
    const capture = paymentUnit?.payments?.captures?.find((item) => item.status === "COMPLETED");
    if (order.status !== "COMPLETED" || paymentUnit?.reference_id !== id || paymentUnit?.custom_id !== id
      || !capture || capture.amount?.currency_code !== "GBP"
      || Math.round(Number(capture.amount?.value) * 100) !== booking.amount
      || paymentUnit?.payee?.email_address?.toLowerCase() !== "adityamalik@atomicmail.io") {
      return json({ error: "PayPal has not confirmed the expected payment. Please do not pay again; contact us if money was taken." }, 409);
    }
    const result = await confirmPaidPaypalBooking(booking, {
      status: capture.status,
      id: capture.id,
      currency: capture.amount.currency_code,
      amount: Math.round(Number(capture.amount.value) * 100),
      payee: paymentUnit.payee.email_address
    });
    if (result.confirmed) return json({ status: "confirmed" });
    if (result.needsAttention) return json({ status: "payment_received_needs_attention" });
    return json({ error: result.reason || "Payment could not be matched to this booking." }, 409);
  } catch (error) {
    console.error("PayPal booking capture failed", {
      provider_status: Number.isInteger(error?.status) ? error.status : null,
      provider_code: /^[A-Za-z0-9_.-]{1,80}$/.test(error?.code || "") ? error.code : null
    });
    return json({ error: "PayPal could not complete or confirm this payment. Please do not pay again; contact us if money was taken." }, 502);
  }
}
