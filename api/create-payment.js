import crypto from "node:crypto";
import {
  json, redis, requireEnv, slotKey, validSlot, bookingKey, writeBooking, releaseHold,
  MARKET_PRICES, SLOT_HOLD_SECONDS, PENDING_RECORD_SECONDS, cashfree, cashfreeMode,
  paypal, paypalMode
} from "../lib/booking.js";

export async function POST(request) {
  let body;
  try { body = await request.json(); } catch { return json({ error: "Invalid request." }, 400); }
  const name = String(body.name || "").trim().slice(0, 100);
  const email = String(body.email || "").trim().slice(0, 200);
  const phone = String(body.phone || "").trim().slice(0, 32);
  const business = String(body.business || "").trim().slice(0, 120);
  const date = body.date;
  const time = body.time;
  const market = body.market;
  if (name.length < 2 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !/^\+?[0-9\s().-]{8,24}$/.test(phone) || phone.replace(/\D/g, "").length < 8) {
    return json({ error: "Enter your name, a valid email address and phone number." }, 400);
  }
  if (!MARKET_PRICES[market] || !validSlot(date, time)) {
    return json({ error: "That weekday or time is no longer bookable. Please choose another slot." }, 400);
  }
  try {
    requireEnv("UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN", "SITE_URL");
    const forwarded = request.headers.get("x-forwarded-for")?.split(",").map((part) => part.trim()) || [];
    const ip = forwarded[forwarded.length - 1] || "unknown";
    const ipHash = crypto.createHash("sha256").update(ip).digest("hex").slice(0, 24);
    const providerKey = market === "United Kingdom" ? "paypal" : "cashfree";
    const rateKey = `ac:rate:${providerKey}:${ipHash}`;
    const hits = await redis("INCR", rateKey);
    if (Number(hits) === 1) await redis("EXPIRE", rateKey, 900);
    if (Number(hits) > 8) return json({ error: "Too many booking attempts. Please try again later." }, 429);

    const id = crypto.randomUUID();
    const reserved = await redis("SET", slotKey(date, time), id, "EX", SLOT_HOLD_SECONDS, "NX");
    if (reserved !== "OK") return json({ error: "That slot was just taken. Please choose another time." }, 409);

    const price = MARKET_PRICES[market];
    const booking = {
      id, name, email, phone, business, market, date, time,
      timezone: "Asia/Kolkata", duration_minutes: 45,
      amount: price.amount, currency: price.currency, price_label: price.label,
      status: "pending_payment", created_at: new Date().toISOString()
    };
    let failureStage = "booking_record";
    try {
      await writeBooking(id, booking, PENDING_RECORD_SECONDS);
      const siteUrl = process.env.SITE_URL.replace(/\/$/, "");
      if (market === "United Kingdom") {
        failureStage = "paypal_configuration";
        const mode = paypalMode();
        requireEnv("PAYPAL_CLIENT_ID", "PAYPAL_CLIENT_SECRET");
        failureStage = "paypal_api";
        const order = await paypal("/v2/checkout/orders", {
          method: "POST",
          headers: { Prefer: "return=representation" },
          body: JSON.stringify({
            intent: "CAPTURE",
            purchase_units: [{
              reference_id: id,
              custom_id: id,
              description: "45-minute consultation (United Kingdom)",
              amount: { currency_code: "GBP", value: "50.00" },
              payee: { email_address: "adityamalik@atomicmail.io" }
            }],
            application_context: {
              brand_name: "ADITYA CONSULTANTS",
              user_action: "PAY_NOW",
              return_url: `${siteUrl}/booking-result.html?booking_id=${encodeURIComponent(id)}`,
              cancel_url: `${siteUrl}/booking.html?market=United%20Kingdom&payment=cancelled`
            }
          })
        });
        const unit = order.purchase_units?.[0];
        const checks = {
          order_id_present: Boolean(order.id),
          reference_match: unit?.reference_id === id,
          custom_id_match: unit?.custom_id === id,
          currency_match: unit?.amount?.currency_code === "GBP",
          amount_match: unit?.amount?.value === "50.00",
          payee_match: unit?.payee?.email_address?.toLowerCase() === "adityamalik@atomicmail.io"
        };
        if (Object.values(checks).some((ok) => !ok)) {
          const error = new Error("PayPal did not return the expected order.");
          error.stage = "order_validation";
          error.checks = checks;
          throw error;
        }
        booking.paypal_order_id = order.id;
        failureStage = "booking_record_update";
        await writeBooking(id, booking, PENDING_RECORD_SECONDS);
        return json({
          booking_id: id,
          checkout: true,
          provider: "paypal",
          paypal_order_id: order.id,
          paypal_client_id: process.env.PAYPAL_CLIENT_ID,
          mode
        }, 201);
      }

      requireEnv("CASHFREE_CLIENT_ID", "CASHFREE_CLIENT_SECRET");
      const cashfreeOrderId = "ac_" + id.replaceAll("-", "");
      const order = await cashfree("/orders", {
        method: "POST",
        body: JSON.stringify({
          order_id: cashfreeOrderId,
          order_amount: Number((price.amount / 100).toFixed(2)),
          order_currency: price.currency,
          customer_details: {
            customer_id: cashfreeOrderId,
            customer_name: name,
            customer_email: email,
            customer_phone: phone.replace(/[^\d+]/g, "")
          },
          order_meta: {
            return_url: `${siteUrl}/booking-result.html?booking_id=${encodeURIComponent(id)}`,
            notify_url: `${siteUrl}/api/cashfree-webhook`
          },
          order_note: `45-minute consultation (${market})`,
          order_expiry_time: new Date(Date.now() + SLOT_HOLD_SECONDS * 1000).toISOString(),
          order_tags: { booking_id: id, date, time_ist: time, market }
        })
      });
      if (order.order_id !== cashfreeOrderId
        || !order.payment_session_id
        || Number(order.order_amount) !== Number((price.amount / 100).toFixed(2))
        || order.order_currency !== price.currency) {
        throw new Error("Cashfree did not return the expected order.");
      }
      booking.cashfree_order_id = order.order_id;
      await writeBooking(id, booking, PENDING_RECORD_SECONDS);
      return json({
        booking_id: id,
        checkout: true,
        payment_session_id: order.payment_session_id,
        mode: cashfreeMode()
      }, 201);
    } catch (error) {
      const providerStatus = Number.isInteger(error?.status) ? error.status : null;
      const providerCode = /^[A-Za-z0-9_.-]{1,80}$/.test(error?.code || "") ? error.code : null;
      const provider = market === "United Kingdom" ? "PayPal" : "Cashfree";
      console.error(`${provider} booking payment setup failed`, {
        provider_status: providerStatus,
        provider_code: providerCode,
        provider_stage: error?.stage || failureStage,
        error_type: /^[A-Za-z0-9_.-]{1,40}$/.test(error?.name || "") ? error.name : "Error",
        network_cause_code: /^[A-Z0-9_]{1,32}$/.test(error?.cause?.code || "") ? error.cause.code : null,
        order_checks: error?.checks || null
      });
      await releaseHold(date, time, id).catch(() => {});
      await redis("DEL", bookingKey(id)).catch(() => {});
      const message = providerStatus === 401 || providerStatus === 403
        ? `${provider} did not authorize the request (HTTP ${providerStatus}). Check that the API credentials match the selected environment.`
        : providerStatus === 400
          ? `${provider} rejected the payment request. Check the Vercel function log for its status and error code. Confirm that the selected payment currency is enabled on the merchant account.`
          : `The payment service could not prepare ${provider} checkout. Please try again.`;
      return json({ error: message }, 502);
    }
  } catch (error) {
    const setupError = error.message?.startsWith("Server setup incomplete");
    return json({ error: setupError ? "Online booking is not configured yet. Please contact us or try again later." : "Booking is temporarily unavailable. Please try again." }, 503);
  }
}
