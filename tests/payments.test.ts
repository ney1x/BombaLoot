import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkoutCart,
  getOrderByAccessToken,
  resetIdempotencyCache,
  sweepExpiredPendingOrders,
  type CheckoutOwner,
} from "@/server/services/checkout-service";
import { resetRateLimits } from "@/server/services/rate-limit";
import {
  TEST_PRODUCT_ID,
  countByStatus,
  createTestDatabase,
  resetData,
  seedLoyaltyTiers,
  seedProduct,
} from "./helpers/database";
import {
  capturePaypalPayment,
  initPaypalPayment,
  initWompiNequiPayment,
  initWompiPayment,
} from "@/server/services/payment/payment-intent-service";
import { wompiNequiInitSchema } from "@/server/services/payment/payment-schemas";
import {
  applyApprovedPayment,
  processPaypalWebhook,
  processWompiWebhook,
  syncPaymentIntentWithProvider,
} from "@/server/services/payment/webhook-service";
import {
  claimNextRefundRequest,
  createRefundRequest,
  processClaimedRefund,
} from "@/server/services/payment/refund-service";
import { WebhookAmountMismatchError } from "@/server/services/payment/errors";
import { resetPaypalTokenCache } from "@/server/services/payment/paypal-client";
import { claimNextStaleIntent, runReconciliationBatch } from "@/server/services/payment/reconciliation-service";
import { verifyWompiWebhookSignature } from "@/server/services/payment/wompi-client";
import * as mailer from "@/server/services/mailer";

/**
 * Claves de prueba, deterministas y sin valor real — mismo criterio que
 * `CODE_ENCRYPTION_KEY` en `helpers/database.ts`.
 */
process.env.WOMPI_PUBLIC_KEY ??= "pub_test_123";
process.env.WOMPI_PRIVATE_KEY ??= "priv_test_123";
process.env.WOMPI_INTEGRITY_SECRET ??= "integrity_test_secret";
process.env.WOMPI_EVENTS_SECRET ??= "events_test_secret";
process.env.PAYPAL_CLIENT_ID ??= "paypal_client_test";
process.env.PAYPAL_CLIENT_SECRET ??= "paypal_secret_test";
process.env.PAYPAL_WEBHOOK_ID ??= "webhook_id_test";
process.env.APP_URL ??= "http://localhost:3000";
process.env.USD_COP_EXCHANGE_RATE ??= "4000";

let pool: Pool;

beforeAll(async () => {
  pool = await createTestDatabase();
}, 120_000);

afterAll(async () => {
  await pool?.end();
});

/* ────────────────────────── fetch mock (checkout/webhook de Wompi no lo necesitan; Caso C y PayPal sí) ────────────────────────── */

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

async function defaultFetchImpl(url: string): Promise<Response> {
  if (url.includes("/v1/oauth2/token")) {
    return jsonResponse({ access_token: "test-access-token", expires_in: 32_400 });
  }
  if (url.includes("/v1/notifications/verify-webhook-signature")) {
    return jsonResponse({ verification_status: "SUCCESS" });
  }
  return jsonResponse({ error: "unhandled in test", url }, 500);
}

let fetchImpl: (url: string, init?: RequestInit) => Promise<Response> = defaultFetchImpl;

beforeEach(async () => {
  await resetData(pool);
  await seedLoyaltyTiers(pool);
  await resetRateLimits(pool);
  resetIdempotencyCache();
  resetPaypalTokenCache();
  fetchImpl = defaultFetchImpl;
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => fetchImpl(url, init));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/* ────────────────────────── helpers ────────────────────────── */

function guestOwner(email = "buyer@test.local"): CheckoutOwner {
  return { type: "guest", guestKey: `guest-${Math.random().toString(36).slice(2)}`, email, name: null };
}

async function createPendingOrder(codeCount: number, quantity = 1) {
  await seedProduct(pool, { codeCount });
  return checkoutCart(pool, {
    lines: [{ productId: TEST_PRODUCT_ID, quantity }],
    idempotencyKey: randomUUID(),
    owner: guestOwner(),
  });
}

function resolveWompiPath(obj: Record<string, unknown>, path: string): unknown {
  return path.split(".").reduce<unknown>((acc, key) => {
    if (acc && typeof acc === "object") return (acc as Record<string, unknown>)[key];
    return undefined;
  }, obj);
}

/**
 * Además de armar el payload firmado, deja preparado el mock de `fetch`
 * para el GET a `/transactions/:id` que `processWompiWebhook` hace ahora
 * contra la API real de Wompi (hallazgo de la auditoría: la firma no cubre
 * `reference`, así que el handler ya no confía en el body del webhook —
 * vuelve a pedir la transacción por su id, que sí está firmado, y usa esa
 * respuesta). Sin este mock, cualquier test que llame a
 * `processWompiWebhook` fallaría acá, no por la firma. Devuelve también
 * `transaction` por si un test necesita simular que la API responde algo
 * DISTINTO al body del webhook (para probar justo el hallazgo cerrado).
 */
function wompiEvent(params: { reference: string; transactionId: string; status: string; amountInCents: number }): {
  payload: string;
  transaction: Record<string, unknown>;
} {
  const timestamp = Math.floor(Date.now() / 1000);
  const transaction = {
    id: params.transactionId,
    reference: params.reference,
    status: params.status,
    amount_in_cents: params.amountInCents,
    currency: "COP",
    customer_email: "buyer@test.local",
    payment_method_type: "NEQUI",
    created_at: new Date().toISOString(),
  };
  const data = { transaction };
  const properties = ["transaction.id", "transaction.status", "transaction.amount_in_cents"];
  const concatenated =
    properties.map((p) => String(resolveWompiPath(data, p) ?? "")).join("") +
    String(timestamp) +
    process.env.WOMPI_EVENTS_SECRET;
  const checksum = createHash("sha256").update(concatenated).digest("hex");

  fetchImpl = async (url) => {
    if (url.includes(`/transactions/${params.transactionId}`)) {
      return jsonResponse({ data: transaction });
    }
    return jsonResponse({ error: "unexpected", url }, 404);
  };

  return {
    payload: JSON.stringify({ event: "transaction.updated", data, signature: { checksum, properties }, timestamp }),
    transaction,
  };
}

/** Atajo para el caso común: la mayoría de los tests solo necesitan el payload. */
function wompiPayload(params: { reference: string; transactionId: string; status: string; amountInCents: number }): string {
  return wompiEvent(params).payload;
}

async function initPaypal(order: { orderId: string; accessToken: string | null }) {
  fetchImpl = async (url) => {
    if (url.includes("/v1/oauth2/token")) return jsonResponse({ access_token: "tok", expires_in: 32_400 });
    if (url.includes("/v2/checkout/orders") && !url.includes("capture")) {
      return jsonResponse({ id: "PAYPAL-ORD-1", status: "CREATED", links: [{ rel: "approve", href: "https://paypal.test/approve" }] });
    }
    return jsonResponse({ error: "unexpected" }, 404);
  };
  return initPaypalPayment(pool, {
    orderId: order.orderId,
    accessToken: order.accessToken!,
    returnBaseUrl: "http://localhost:3000",
  });
}

/* ────────────────────────── eventos de PayPal ──────────────────────────
 * Formas de la API v2 (developer.paypal.com, Payments v2 y Orders v2). El
 * `resource` cambia según el evento: PAYMENT.CAPTURE.COMPLETED/DENIED traen
 * una captura, PAYMENT.CAPTURE.REFUNDED un reembolso y CHECKOUT.ORDER.* una
 * orden. Solo la orden tiene `purchase_units`.
 */

const PAYPAL_HEADERS = {
  transmissionId: "t-1",
  transmissionTime: "2026-01-01T00:00:00Z",
  transmissionSig: "sig",
  certUrl: "https://api.paypal.com/cert",
  authAlgo: "SHA256withRSA",
};

const PAYPAL_API = "https://api-m.paypal.com/v2";

function paypalCapture(params: { id: string; orderId?: string; status?: string; value?: string }) {
  const { id, orderId = "PAYPAL-ORD-1", status = "COMPLETED", value = "7.10" } = params;
  const usd = (amount: string) => ({ currency_code: "USD", value: amount });
  return {
    id,
    status,
    amount: usd(value),
    final_capture: true,
    seller_protection: { status: "ELIGIBLE", dispute_categories: ["ITEM_NOT_RECEIVED"] },
    ...(status === "COMPLETED" && {
      seller_receivable_breakdown: { gross_amount: usd(value), paypal_fee: usd("0.55"), net_amount: usd("6.55") },
    }),
    supplementary_data: { related_ids: { order_id: orderId } },
    create_time: "2026-01-01T00:00:00Z",
    update_time: "2026-01-01T00:00:00Z",
    links: [
      { rel: "self", method: "GET", href: `${PAYPAL_API}/payments/captures/${id}` },
      { rel: "refund", method: "POST", href: `${PAYPAL_API}/payments/captures/${id}/refund` },
      { rel: "up", method: "GET", href: `${PAYPAL_API}/checkout/orders/${orderId}` },
    ],
  };
}

function paypalRefund(params: { id: string; captureId: string }) {
  const usd = (amount: string) => ({ currency_code: "USD", value: amount });
  return {
    id: params.id,
    status: "COMPLETED",
    amount: usd("7.10"),
    seller_payable_breakdown: {
      gross_amount: usd("7.10"),
      paypal_fee: usd("0.00"),
      net_amount: usd("7.10"),
      total_refunded_amount: usd("7.10"),
    },
    create_time: "2026-01-01T00:00:00Z",
    update_time: "2026-01-01T00:00:00Z",
    links: [
      { rel: "self", method: "GET", href: `${PAYPAL_API}/payments/refunds/${params.id}` },
      { rel: "up", method: "GET", href: `${PAYPAL_API}/payments/captures/${params.captureId}` },
    ],
  };
}

function paypalOrder(params: { reference: string; status: string; captures?: ReturnType<typeof paypalCapture>[] }) {
  return {
    id: "PAYPAL-ORD-1",
    intent: "CAPTURE",
    status: params.status,
    purchase_units: [
      {
        reference_id: params.reference,
        amount: { currency_code: "USD", value: "7.10" },
        ...(params.captures && { payments: { captures: params.captures } }),
      },
    ],
    links: [{ rel: "self", method: "GET", href: `${PAYPAL_API}/checkout/orders/PAYPAL-ORD-1` }],
  };
}

function paypalEvent(id: string, eventType: string, resource: unknown): string {
  return JSON.stringify({ id, event_version: "1.0", resource_version: "2.0", event_type: eventType, resource });
}

/** Pedido con su orden de PayPal ya creada (`provider_ref` = "PAYPAL-ORD-1") y la verificación de firma en verde. */
async function paypalPendingOrder() {
  const order = await createPendingOrder(2, 1);
  const init = await initPaypal(order);
  fetchImpl = defaultFetchImpl;
  return { order, paymentIntentId: init.paymentIntentId };
}

async function storedIntent(paymentIntentId: string) {
  const { rows } = await pool.query<{ status: string; provider_ref: string | null; fee_usd: string | null }>(
    "SELECT status, provider_ref, fee_usd FROM payment_intents WHERE id = $1",
    [paymentIntentId],
  );
  return rows[0];
}

/* ════════════════════════════ firma de Wompi (pura, sin DB) ════════════════════════════ */

describe("firma de webhook de Wompi", () => {
  it("verifica correctamente un evento bien firmado", () => {
    const timestamp = Math.floor(Date.now() / 1000);
    const data = { transaction: { id: "tx-1", status: "APPROVED", amount_in_cents: 5000 } };
    const properties = ["transaction.id", "transaction.status", "transaction.amount_in_cents"];
    const concatenated =
      properties.map((p) => String(resolveWompiPath(data, p))).join("") + String(timestamp) + process.env.WOMPI_EVENTS_SECRET;
    const checksum = createHash("sha256").update(concatenated).digest("hex");

    expect(verifyWompiWebhookSignature({ event: "x", data, signature: { checksum, properties }, timestamp })).toBe(true);
  });

  it("rechaza un checksum manipulado", () => {
    const timestamp = Math.floor(Date.now() / 1000);
    const data = { transaction: { id: "tx-1", status: "APPROVED", amount_in_cents: 5000 } };
    expect(
      verifyWompiWebhookSignature({
        event: "x",
        data,
        signature: { checksum: "0".repeat(64), properties: ["transaction.id"] },
        timestamp,
      }),
    ).toBe(false);
  });
});

/* ════════════════════════════ concurrencia: doble clic en "pagar" ════════════════════════════ */

describe("payment_intents_active_per_order_idx — candado de concurrencia", () => {
  it("dos clics simultáneos en pagar no crean dos intentos activos", async () => {
    const order = await createPendingOrder(3);

    const [a, b] = await Promise.all([
      initWompiPayment(pool, { orderId: order.orderId, accessToken: order.accessToken!, redirectBaseUrl: "http://localhost:3000" }),
      initWompiPayment(pool, { orderId: order.orderId, accessToken: order.accessToken!, redirectBaseUrl: "http://localhost:3000" }),
    ]);

    expect(a.paymentIntentId).toBe(b.paymentIntentId);
    expect([a.reused, b.reused].filter(Boolean)).toHaveLength(1);

    const { rows } = await pool.query<{ n: string }>(
      "SELECT count(*)::int AS n FROM payment_intents WHERE order_id = $1",
      [order.orderId],
    );
    expect(Number(rows[0].n)).toBe(1);
  });
});

/* ════════════════════════════ Caso A — pago normal ════════════════════════════ */

describe("Caso A — webhook Wompi aprueba un pago con código disponible", () => {
  it("marca PAID + PENDING_DELIVERY y entrega los códigos", async () => {
    const order = await createPendingOrder(2, 1);
    const init = await initWompiPayment(pool, {
      orderId: order.orderId,
      accessToken: order.accessToken!,
      redirectBaseUrl: "http://localhost:3000",
    });
    expect(init.checkoutUrl).toContain("checkout.wompi.co");

    const payload = wompiPayload({
      reference: init.paymentIntentId,
      transactionId: "wompi-tx-caso-a",
      status: "APPROVED",
      amountInCents: order.totalCop * 100,
    });

    const result = await processWompiWebhook(pool, payload);
    expect(result.status).toBe(200);

    const fresh = await getOrderByAccessToken(pool, order.accessToken!);
    expect(fresh!.paymentStatus).toBe("PAID");
    expect(fresh!.deliveryStatus).toBe("PENDING");
    expect(fresh!.orderStatus).toBe("PAID_PENDING_DELIVERY");
    expect(await countByStatus(pool, TEST_PRODUCT_ID)).toMatchObject({ PAID: 1, AVAILABLE: 1 });
  });
});

/* ════════════════════════════ Caso D — webhook duplicado ════════════════════════════ */

describe("Caso D — webhook duplicado", () => {
  it("procesa el mismo evento una sola vez", async () => {
    const order = await createPendingOrder(2, 1);
    const init = await initWompiPayment(pool, {
      orderId: order.orderId,
      accessToken: order.accessToken!,
      redirectBaseUrl: "http://localhost:3000",
    });
    const payload = wompiPayload({
      reference: init.paymentIntentId,
      transactionId: "wompi-tx-dup",
      status: "APPROVED",
      amountInCents: order.totalCop * 100,
    });

    const first = await processWompiWebhook(pool, payload);
    const second = await processWompiWebhook(pool, payload);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect((second.body as { duplicate?: boolean }).duplicate).toBe(true);

    const { rows } = await pool.query<{ n: string }>(
      "SELECT count(*)::int AS n FROM payment_events WHERE event_id = 'wompi-tx-dup'",
    );
    expect(Number(rows[0].n)).toBe(1);
  });
});

/* ════════════════════════════ idempotencia: solo un evento PROCESSED es duplicado ════════════════════════════ */

async function wompiOrder() {
  const order = await createPendingOrder(2, 1);
  const init = await initWompiPayment(pool, {
    orderId: order.orderId,
    accessToken: order.accessToken!,
    redirectBaseUrl: "http://localhost:3000",
  });
  return { order, reference: init.paymentIntentId, amountInCents: order.totalCop * 100 };
}

async function paymentStatusOf(order: { accessToken: string | null }) {
  return (await getOrderByAccessToken(pool, order.accessToken!))!.paymentStatus;
}

async function storedEvents(provider: "WOMPI" | "PAYPAL") {
  const { rows } = await pool.query<{
    event_id: string;
    status: string;
    signature_valid: boolean;
    error_message: string | null;
  }>(
    "SELECT event_id, status, signature_valid, error_message FROM payment_events WHERE provider = $1 ORDER BY id",
    [provider],
  );
  return rows;
}

function forgeWompiSignature(payload: string): string {
  const event = JSON.parse(payload);
  event.signature.checksum = "0".repeat(64);
  return JSON.stringify(event);
}

describe("Wompi — un evento que no terminó de procesarse no bloquea al siguiente", () => {
  it("si la reconsulta a Wompi falla, el reintento aplica el pago y solo después cuenta como duplicado", async () => {
    const { order, reference, amountInCents } = await wompiOrder();
    const payload = wompiPayload({ reference, transactionId: "wompi-tx-retry", status: "APPROVED", amountInCents });
    const wompiUp = fetchImpl;

    fetchImpl = async () => jsonResponse({ error: "wompi caído" }, 500);
    expect((await processWompiWebhook(pool, payload)).status).toBe(502);
    expect(await storedEvents("WOMPI")).toMatchObject([{ event_id: "wompi-tx-retry", status: "ERROR" }]);

    fetchImpl = wompiUp;
    expect(await processWompiWebhook(pool, payload)).toEqual({ status: 200, body: { ok: true } });
    expect(await paymentStatusOf(order)).toBe("PAID");
    expect(await countByStatus(pool, TEST_PRODUCT_ID)).toMatchObject({ PAID: 1, AVAILABLE: 1 });
    expect(await storedEvents("WOMPI")).toEqual([
      { event_id: "wompi-tx-retry", status: "PROCESSED", signature_valid: true, error_message: null },
    ]);

    expect(await processWompiWebhook(pool, payload)).toEqual({ status: 200, body: { duplicate: true } });
  });

  it("si el procesamiento lanza después de registrar el evento, el reintento aplica el pago", async () => {
    const { order, reference, amountInCents } = await wompiOrder();
    const { payload, transaction } = wompiEvent({
      reference,
      transactionId: "wompi-tx-throws",
      status: "APPROVED",
      amountInCents,
    });
    const wompiOk = fetchImpl;

    // El monto distinto hace lanzar a `applyApprovedPayment`.
    fetchImpl = async () => jsonResponse({ data: { ...transaction, amount_in_cents: 100 } });
    await expect(processWompiWebhook(pool, payload)).rejects.toThrow();
    expect(await paymentStatusOf(order)).toBe("PENDING");

    fetchImpl = wompiOk;
    expect(await processWompiWebhook(pool, payload)).toEqual({ status: 200, body: { ok: true } });
    expect(await paymentStatusOf(order)).toBe("PAID");
  });

  it("un evento con firma inválida no ocupa el id de la transacción legítima", async () => {
    const { order, reference, amountInCents } = await wompiOrder();
    const payload = wompiPayload({ reference, transactionId: "wompi-tx-forged", status: "APPROVED", amountInCents });
    const forged = forgeWompiSignature(payload);

    expect((await processWompiWebhook(pool, forged)).status).toBe(401);
    expect((await processWompiWebhook(pool, forged)).status).toBe(401);

    // Queda auditado una sola vez, bajo una clave propia.
    const audited = await storedEvents("WOMPI");
    expect(audited).toHaveLength(1);
    expect(audited[0].signature_valid).toBe(false);
    expect(audited[0].event_id).not.toBe("wompi-tx-forged");

    expect(await processWompiWebhook(pool, payload)).toEqual({ status: 200, body: { ok: true } });
    expect(await paymentStatusOf(order)).toBe("PAID");

    // Tampoco puede alterar después el evento ya procesado.
    expect((await processWompiWebhook(pool, forged)).status).toBe(401);
    expect(await storedEvents("WOMPI")).toContainEqual({
      event_id: "wompi-tx-forged",
      status: "PROCESSED",
      signature_valid: true,
      error_message: null,
    });
  });

  it("recupera un id que ya había quedado ocupado por un evento sin firma válida", async () => {
    const { order, reference, amountInCents } = await wompiOrder();
    const payload = wompiPayload({ reference, transactionId: "wompi-tx-legacy", status: "APPROVED", amountInCents });
    await pool.query(
      `INSERT INTO payment_events (provider, event_id, event_type, status, signature_valid, payload)
       VALUES ('WOMPI', 'wompi-tx-legacy', 'transaction.updated', 'RECEIVED', false, '{}'::jsonb)`,
    );

    expect(await processWompiWebhook(pool, payload)).toEqual({ status: 200, body: { ok: true } });
    expect(await paymentStatusOf(order)).toBe("PAID");
    expect(await storedEvents("WOMPI")).toEqual([
      { event_id: "wompi-tx-legacy", status: "PROCESSED", signature_valid: true, error_message: null },
    ]);
  });

  it("un primer evento no final (PENDING) no bloquea el APPROVED de la misma transacción", async () => {
    const { order, reference, amountInCents } = await wompiOrder();
    const base = { reference, transactionId: "wompi-tx-pending", amountInCents };

    expect((await processWompiWebhook(pool, wompiPayload({ ...base, status: "PENDING" }))).status).toBe(200);
    expect(await paymentStatusOf(order)).toBe("PENDING");
    expect(await storedEvents("WOMPI")).toMatchObject([{ status: "VERIFIED" }]);

    expect(await processWompiWebhook(pool, wompiPayload({ ...base, status: "APPROVED" }))).toEqual({
      status: 200,
      body: { ok: true },
    });
    expect(await paymentStatusOf(order)).toBe("PAID");
    expect(await storedEvents("WOMPI")).toMatchObject([{ status: "PROCESSED" }]);
  });

  it("un PENDING que termina tarde no reabre un evento ya PROCESSED", async () => {
    const { order, reference, amountInCents } = await wompiOrder();
    const base = { reference, transactionId: "wompi-tx-late-pending", amountInCents };
    const pendingPayload = wompiPayload({ ...base, status: "PENDING" });
    const pendingFetch = fetchImpl;
    const approvedPayload = wompiPayload({ ...base, status: "APPROVED" });
    const approvedFetch = fetchImpl;

    // El APPROVED se procesa entero mientras el PENDING espera a Wompi.
    fetchImpl = async (url) => {
      fetchImpl = approvedFetch;
      await processWompiWebhook(pool, approvedPayload);
      return pendingFetch(url);
    };
    expect((await processWompiWebhook(pool, pendingPayload)).status).toBe(200);

    expect(await paymentStatusOf(order)).toBe("PAID");
    expect(await storedEvents("WOMPI")).toMatchObject([{ status: "PROCESSED" }]);
  });

  it("un reference que no es uuid responde 404 y queda REJECTED, no lanza", async () => {
    const payload = wompiPayload({
      reference: "pedido-externo-42",
      transactionId: "wompi-tx-alien",
      status: "APPROVED",
      amountInCents: 100,
    });

    expect((await processWompiWebhook(pool, payload)).status).toBe(404);
    expect(await storedEvents("WOMPI")).toMatchObject([
      { event_id: "wompi-tx-alien", status: "REJECTED", error_message: expect.stringContaining("pedido-externo-42") },
    ]);
  });

  it("dos entregas simultáneas del mismo evento acreditan el pago una sola vez", async () => {
    const { order, reference, amountInCents } = await wompiOrder();
    const payload = wompiPayload({ reference, transactionId: "wompi-tx-race", status: "APPROVED", amountInCents });

    const results = await Promise.all([processWompiWebhook(pool, payload), processWompiWebhook(pool, payload)]);

    expect(results.map((r) => r.status)).toEqual([200, 200]);
    expect(await countByStatus(pool, TEST_PRODUCT_ID)).toMatchObject({ PAID: 1, AVAILABLE: 1 });
    const { rows } = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM audit_logs WHERE action = 'order.paid' AND entity_id = $1",
      [order.orderId],
    );
    expect(rows[0].n).toBe(1);
    expect(await storedEvents("WOMPI")).toMatchObject([{ status: "PROCESSED" }]);
  });
});

describe("PayPal — un evento que no terminó de procesarse no bloquea su reintento", () => {
  const headers = PAYPAL_HEADERS;

  function captureCompleted(id: string, value: string): string {
    return paypalEvent(id, "PAYMENT.CAPTURE.COMPLETED", paypalCapture({ id: `CAPTURE-${id}`, value }));
  }

  it("si la verificación de firma falla una vez, el reintento con el mismo id aplica el pago", async () => {
    const order = await createPendingOrder(2, 1);
    await initPaypal(order);
    const payload = captureCompleted("WH-RETRY-SIG", "7.10");

    fetchImpl = async (url) =>
      url.includes("verify-webhook-signature") ? jsonResponse({ error: "paypal caído" }, 503) : defaultFetchImpl(url);
    expect((await processPaypalWebhook(pool, payload, headers)).status).toBe(401);
    const audited = await storedEvents("PAYPAL");
    expect(audited).toHaveLength(1);
    expect(audited[0].event_id).not.toBe("WH-RETRY-SIG");

    fetchImpl = defaultFetchImpl;
    expect(await processPaypalWebhook(pool, payload, headers)).toEqual({ status: 200, body: { ok: true } });
    expect(await paymentStatusOf(order)).toBe("PAID");

    expect(await processPaypalWebhook(pool, payload, headers)).toEqual({ status: 200, body: { duplicate: true } });
  });

  it("si el procesamiento lanza después de registrar el evento, el reintento aplica el pago", async () => {
    const order = await createPendingOrder(2, 1);
    await initPaypal(order);
    fetchImpl = defaultFetchImpl;

    // Mismo id de evento: la primera entrega lanza por monto, la segunda no.
    await expect(
      processPaypalWebhook(pool, captureCompleted("WH-RETRY-THROW", "0.01"), headers),
    ).rejects.toThrow();
    expect(await paymentStatusOf(order)).toBe("PENDING");

    expect(
      await processPaypalWebhook(pool, captureCompleted("WH-RETRY-THROW", "7.10"), headers),
    ).toEqual({ status: 200, body: { ok: true } });
    expect(await paymentStatusOf(order)).toBe("PAID");
    expect(await storedEvents("PAYPAL")).toEqual([
      { event_id: "WH-RETRY-THROW", status: "PROCESSED", signature_valid: true, error_message: null },
    ]);
  });
});

/* ════════════════════════════ webhook: firma inválida ════════════════════════════ */

describe("webhook con firma inválida", () => {
  it("se rechaza sin tocar el pedido", async () => {
    const order = await createPendingOrder(2, 1);
    const init = await initWompiPayment(pool, {
      orderId: order.orderId,
      accessToken: order.accessToken!,
      redirectBaseUrl: "http://localhost:3000",
    });
    const payload = JSON.parse(
      wompiPayload({
        reference: init.paymentIntentId,
        transactionId: "wompi-tx-bad-sig",
        status: "APPROVED",
        amountInCents: order.totalCop * 100,
      }),
    );
    payload.signature.checksum = "0".repeat(64);

    const result = await processWompiWebhook(pool, JSON.stringify(payload));
    expect(result.status).toBe(401);

    const fresh = await getOrderByAccessToken(pool, order.accessToken!);
    expect(fresh!.paymentStatus).toBe("PENDING");
  });
});

/* ════════════════════════════ webhook: monto manipulado ════════════════════════════ */

describe("webhook con monto manipulado", () => {
  it("rechaza cuando el monto no coincide con el payment_intent", async () => {
    const order = await createPendingOrder(2, 1);
    const init = await initWompiPayment(pool, {
      orderId: order.orderId,
      accessToken: order.accessToken!,
      redirectBaseUrl: "http://localhost:3000",
    });
    const payload = wompiPayload({
      reference: init.paymentIntentId,
      transactionId: "wompi-tx-amt",
      status: "APPROVED",
      amountInCents: 100, // muy distinto del total real del pedido
    });

    await expect(processWompiWebhook(pool, payload)).rejects.toThrow();

    const fresh = await getOrderByAccessToken(pool, order.accessToken!);
    expect(fresh!.paymentStatus).toBe("PENDING");
  });
});

/* ════════════════════════════ webhook: reference manipulado (auditoría de seguridad) ════════════════════════════ */

describe("webhook con reference manipulado — la firma de Wompi no cubre 'reference'", () => {
  it("acredita el pedido que Wompi confirma por API, nunca el que dice el body del webhook", async () => {
    const victim = await createPendingOrder(2, 1); // el pedido que en verdad se pagó
    const decoy = await createPendingOrder(2, 1); // un pedido ajeno cualquiera

    const victimInit = await initWompiPayment(pool, {
      orderId: victim.orderId,
      accessToken: victim.accessToken!,
      redirectBaseUrl: "http://localhost:3000",
    });
    const decoyInit = await initWompiPayment(pool, {
      orderId: decoy.orderId,
      accessToken: decoy.accessToken!,
      redirectBaseUrl: "http://localhost:3000",
    });

    // El body del webhook AFIRMA que el reference es el del pedido señuelo.
    // Ese campo no está firmado (solo id/status/amount_in_cents lo están),
    // así que la firma sigue siendo válida aunque esto sea mentira — es
    // justo el hallazgo que este test cierra.
    const { payload } = wompiEvent({
      reference: decoyInit.paymentIntentId,
      transactionId: "wompi-tx-ref-attack",
      status: "APPROVED",
      amountInCents: victim.totalCop * 100,
    });

    // Lo que la API de Wompi tiene guardado DE VERDAD para esa transacción
    // (buscada por su id, que sí está firmado) es el reference real: el
    // pedido que efectivamente se pagó.
    fetchImpl = async (url) => {
      if (url.includes("/transactions/wompi-tx-ref-attack")) {
        return jsonResponse({
          data: {
            id: "wompi-tx-ref-attack",
            reference: victimInit.paymentIntentId,
            status: "APPROVED",
            amount_in_cents: victim.totalCop * 100,
            currency: "COP",
            customer_email: "buyer@test.local",
            payment_method_type: "NEQUI",
            created_at: new Date().toISOString(),
          },
        });
      }
      return jsonResponse({ error: "unexpected", url }, 404);
    };

    const result = await processWompiWebhook(pool, payload);
    expect(result.status).toBe(200);

    const freshVictim = await getOrderByAccessToken(pool, victim.accessToken!);
    const freshDecoy = await getOrderByAccessToken(pool, decoy.accessToken!);
    expect(freshVictim!.paymentStatus).toBe("PAID"); // el real, según Wompi
    expect(freshDecoy!.paymentStatus).toBe("PENDING"); // el que decía el body, intacto
  });
});

/* ════════════════════════════ webhook: Wompi no responde al reconsultar ════════════════════════════ */

describe("webhook: Wompi no responde al reconsultar la transacción", () => {
  it("falla seguro — no aplica ningún pago si no se puede confirmar contra la API", async () => {
    const order = await createPendingOrder(2, 1);
    const init = await initWompiPayment(pool, {
      orderId: order.orderId,
      accessToken: order.accessToken!,
      redirectBaseUrl: "http://localhost:3000",
    });
    const { payload } = wompiEvent({
      reference: init.paymentIntentId,
      transactionId: "wompi-tx-api-down",
      status: "APPROVED",
      amountInCents: order.totalCop * 100,
    });
    fetchImpl = async () => jsonResponse({ error: "wompi caído" }, 500);

    const result = await processWompiWebhook(pool, payload);
    expect(result.status).toBe(502);

    const fresh = await getOrderByAccessToken(pool, order.accessToken!);
    expect(fresh!.paymentStatus).toBe("PENDING");
  });
});

/* ════════════════════════════ Caso E — webhook fuera de orden ════════════════════════════ */

describe("Caso E — webhook fuera de orden", () => {
  it("un evento contradictorio después de uno ya procesado no retrocede el estado", async () => {
    const order = await createPendingOrder(2, 1);
    const init = await initWompiPayment(pool, {
      orderId: order.orderId,
      accessToken: order.accessToken!,
      redirectBaseUrl: "http://localhost:3000",
    });

    await processWompiWebhook(
      pool,
      wompiPayload({
        reference: init.paymentIntentId,
        transactionId: "wompi-tx-e1",
        status: "APPROVED",
        amountInCents: order.totalCop * 100,
      }),
    );

    const second = await processWompiWebhook(
      pool,
      wompiPayload({
        reference: init.paymentIntentId,
        transactionId: "wompi-tx-e2",
        status: "DECLINED",
        amountInCents: order.totalCop * 100,
      }),
    );

    expect(second.status).toBe(200);
    const fresh = await getOrderByAccessToken(pool, order.accessToken!);
    expect(fresh!.paymentStatus).toBe("PAID"); // no retrocedió a FAILED
  });
});

/* ════════════════════════════ Caso C — webhook perdido, sincronización manual ════════════════════════════ */

describe("Caso C — Wompi: sincronización manual cuando el webhook nunca llegó", () => {
  it("consulta por reference y aplica el pago si el proveedor dice aprobado", async () => {
    const order = await createPendingOrder(2, 1);
    const init = await initWompiPayment(pool, {
      orderId: order.orderId,
      accessToken: order.accessToken!,
      redirectBaseUrl: "http://localhost:3000",
    });

    fetchImpl = async (url) => {
      if (url.includes(`/transactions?reference=${init.paymentIntentId}`)) {
        return jsonResponse({
          data: [
            {
              id: "WOMPI-TX-SYNC-APPROVED",
              reference: init.paymentIntentId,
              status: "APPROVED",
              amount_in_cents: order.totalCop * 100,
              currency: "COP",
              customer_email: "buyer@test.local",
              payment_method_type: "NEQUI",
              created_at: new Date().toISOString(),
            },
          ],
        });
      }
      return jsonResponse({ error: "unexpected", url }, 404);
    };

    const result = await syncPaymentIntentWithProvider(pool, init.paymentIntentId);
    expect(result.synced).toBe(true);

    const fresh = await getOrderByAccessToken(pool, order.accessToken!);
    expect(fresh!.paymentStatus).toBe("PAID");
  });

  it("aplica el rechazo y libera los códigos si el proveedor dice declinado", async () => {
    const order = await createPendingOrder(2, 1);
    const init = await initWompiPayment(pool, {
      orderId: order.orderId,
      accessToken: order.accessToken!,
      redirectBaseUrl: "http://localhost:3000",
    });

    fetchImpl = async (url) => {
      if (url.includes(`/transactions?reference=${init.paymentIntentId}`)) {
        return jsonResponse({
          data: [
            {
              id: "WOMPI-TX-SYNC-DECLINED",
              reference: init.paymentIntentId,
              status: "DECLINED",
              amount_in_cents: order.totalCop * 100,
              currency: "COP",
              created_at: new Date().toISOString(),
            },
          ],
        });
      }
      return jsonResponse({ error: "unexpected", url }, 404);
    };

    const result = await syncPaymentIntentWithProvider(pool, init.paymentIntentId);
    expect(result.synced).toBe(true);

    const fresh = await getOrderByAccessToken(pool, order.accessToken!);
    expect(fresh!.paymentStatus).toBe("FAILED");
  });

  it("no sincroniza (ni llama al proveedor) si el intent ya no está INITIATED", async () => {
    const order = await createPendingOrder(2, 1);
    const init = await initWompiPayment(pool, {
      orderId: order.orderId,
      accessToken: order.accessToken!,
      redirectBaseUrl: "http://localhost:3000",
    });

    await processWompiWebhook(
      pool,
      wompiPayload({
        reference: init.paymentIntentId,
        transactionId: "wompi-tx-already-approved",
        status: "APPROVED",
        amountInCents: order.totalCop * 100,
      }),
    );

    fetchImpl = async (url) => jsonResponse({ error: "no debería llamarse", url }, 500);

    const result = await syncPaymentIntentWithProvider(pool, init.paymentIntentId);
    expect(result.synced).toBe(false); // ya estaba en estado terminal, no-op
  });
});

/* ════════════════════════════ Caso B / G — pago sin código disponible ════════════════════════════ */

describe("Caso B/G — pago confirmado sin código disponible", () => {
  it("marca PAID + UNAVAILABLE y crea un refund_request", async () => {
    const order = await createPendingOrder(1, 1);
    const init = await initWompiPayment(pool, {
      orderId: order.orderId,
      accessToken: order.accessToken!,
      redirectBaseUrl: "http://localhost:3000",
    });

    // Simula Caso G: la reserva/pedido vence y el barrido corre ANTES de
    // que el webhook (tardío) llegue.
    await pool.query("UPDATE orders SET payment_expires_at = now() - interval '1 second' WHERE id = $1", [
      order.orderId,
    ]);
    await sweepExpiredPendingOrders(pool);

    const payload = wompiPayload({
      reference: init.paymentIntentId,
      transactionId: "wompi-tx-late",
      status: "APPROVED",
      amountInCents: order.totalCop * 100,
    });
    await processWompiWebhook(pool, payload);

    const { rows: orderRows } = await pool.query<{ payment_status: string; delivery_status: string }>(
      "SELECT payment_status, delivery_status FROM orders WHERE id = $1",
      [order.orderId],
    );
    expect(orderRows[0].payment_status).toBe("PAID");
    expect(orderRows[0].delivery_status).toBe("UNAVAILABLE");

    const { rows: refundRows } = await pool.query<{ status: string; provider_request_id: string }>(
      "SELECT status, provider_request_id FROM refund_requests WHERE order_id = $1",
      [order.orderId],
    );
    expect(refundRows).toHaveLength(1);
    expect(refundRows[0].status).toBe("PENDING_REFUND");
    expect(refundRows[0].provider_request_id).toBeTruthy();
  });

  /** El pedido vence y el barrido libera sus códigos antes de que llegue el pago. */
  async function releaseCodes(orderId: string) {
    await pool.query("UPDATE orders SET payment_expires_at = now() - interval '1 second' WHERE id = $1", [orderId]);
    await sweepExpiredPendingOrders(pool);
  }

  async function refundsOf(orderId: string) {
    const { rows } = await pool.query<Record<string, unknown>>(
      `SELECT payment_intent_id, provider, status, amount_cop::int AS amount_cop, amount_usd, currency
         FROM refund_requests WHERE order_id = $1`,
      [orderId],
    );
    return rows;
  }

  async function statusesOf(orderId: string) {
    const { rows } = await pool.query<{ order_status: string; delivery_status: string; intent_status: string }>(
      `SELECT o.payment_status AS order_status, o.delivery_status, pi.status AS intent_status
         FROM orders o JOIN payment_intents pi ON pi.order_id = o.id WHERE o.id = $1`,
      [orderId],
    );
    return rows[0];
  }

  /** Mientras corre `fn`, todo INSERT en refund_requests falla. */
  async function withFailingRefundInsert(fn: () => Promise<void>) {
    await pool.query(`
      CREATE FUNCTION test_fail_refund_insert() RETURNS trigger LANGUAGE plpgsql
        AS $$ BEGIN RAISE EXCEPTION 'refund insert caído'; END $$;
      CREATE TRIGGER test_fail_refund_insert BEFORE INSERT ON refund_requests
        FOR EACH ROW EXECUTE FUNCTION test_fail_refund_insert();
    `);
    try {
      await fn();
    } finally {
      await pool.query("DROP FUNCTION test_fail_refund_insert() CASCADE");
    }
  }

  it("si falla la creación del refund_request, el pago no queda aprobado a medias y el reintento crea el reembolso", async () => {
    const { order, reference, amountInCents } = await wompiOrder();
    await releaseCodes(order.orderId);
    const before = await statusesOf(order.orderId);
    const payload = wompiPayload({ reference, transactionId: "wompi-tx-refund-lost", status: "APPROVED", amountInCents });

    await withFailingRefundInsert(async () => {
      await expect(processWompiWebhook(pool, payload)).rejects.toThrow();
    });
    expect(await statusesOf(order.orderId)).toEqual(before);
    expect(await refundsOf(order.orderId)).toEqual([]);

    expect(await processWompiWebhook(pool, payload)).toEqual({ status: 200, body: { ok: true } });
    expect(await statusesOf(order.orderId)).toEqual({
      order_status: "PAID",
      delivery_status: "UNAVAILABLE",
      intent_status: "APPROVED",
    });
    expect(await refundsOf(order.orderId)).toEqual([
      {
        payment_intent_id: reference,
        provider: "WOMPI",
        status: "PENDING_REFUND",
        amount_cop: order.totalCop,
        amount_usd: null,
        currency: "COP",
      },
    ]);
  });

  it("si falla el correo, el pago y su reembolso quedan registrados y el webhook responde 200", async () => {
    const { order, reference, amountInCents } = await wompiOrder();
    await releaseCodes(order.orderId);
    const sendMail = vi.spyOn(mailer, "sendMail").mockRejectedValue(new Error("correo caído"));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const payload = wompiPayload({ reference, transactionId: "wompi-tx-mail-down", status: "APPROVED", amountInCents });
      expect(await processWompiWebhook(pool, payload)).toEqual({ status: 200, body: { ok: true } });

      expect(sendMail).toHaveBeenCalledTimes(1);
      expect(sendMail.mock.calls[0][0].to).toBe("buyer@test.local");
      expect(logged).toHaveBeenCalled();
    } finally {
      sendMail.mockRestore();
      logged.mockRestore();
    }
    expect((await statusesOf(order.orderId)).delivery_status).toBe("UNAVAILABLE");
    expect(await refundsOf(order.orderId)).toHaveLength(1);
  });

  it("aprobaciones simultáneas de un pago de PayPal crean un solo refund_request, en USD, y un solo correo", async () => {
    const order = await createPendingOrder(2, 1);
    const init = await initPaypal(order);
    await releaseCodes(order.orderId);
    const sendMail = vi.spyOn(mailer, "sendMail").mockResolvedValue();

    try {
      const results = await Promise.all(
        Array.from({ length: 5 }, () =>
          applyApprovedPayment(pool, {
            paymentIntentId: init.paymentIntentId,
            providerRef: "CAPTURE-RACE",
            amountReceived: 7.1,
            currency: "USD",
            rawPayload: {},
          }),
        ),
      );
      expect(results.filter((r) => r.applied)).toEqual([{ applied: true, delivered: false }]);
      expect(sendMail).toHaveBeenCalledTimes(1);
    } finally {
      sendMail.mockRestore();
    }

    expect(await refundsOf(order.orderId)).toEqual([
      {
        payment_intent_id: init.paymentIntentId,
        provider: "PAYPAL",
        status: "PENDING_REFUND",
        amount_cop: order.totalCop,
        amount_usd: "7.10",
        currency: "USD",
      },
    ]);
    const { rows } = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM audit_logs WHERE action = 'refund.requested' AND metadata->>'paymentIntentId' = $1",
      [init.paymentIntentId],
    );
    expect(rows[0].n).toBe(1);
  });
});

/* ════════════════════════════ Nequi directo (sin checkout alojado) ════════════════════════════ */

function mockWompiMerchantAndTransactions(params: {
  transactionId: string;
  status?: string;
  onCreate?: () => void;
}): void {
  fetchImpl = async (url, init) => {
    if (url.includes("/merchants/")) {
      return jsonResponse({
        data: {
          presigned_acceptance: { acceptance_token: "accept-tok", permalink: "https://wompi.co/x", type: "END_USER_POLICY" },
          presigned_personal_data_auth: { acceptance_token: "personal-tok", permalink: "https://wompi.co/y" },
        },
      });
    }
    if (url.endsWith("/transactions") && init?.method === "POST") {
      params.onCreate?.();
      const body = JSON.parse(String(init.body)) as { amount_in_cents: number; currency: string; reference: string };
      return jsonResponse(
        {
          data: {
            id: params.transactionId,
            reference: body.reference,
            status: params.status ?? "PENDING",
            amount_in_cents: body.amount_in_cents,
            currency: body.currency,
            payment_method_type: "NEQUI",
            created_at: new Date().toISOString(),
          },
        },
        201,
      );
    }
    return jsonResponse({ error: "unexpected", url }, 404);
  };
}

describe("Nequi directo — crea la transacción acá mismo, sin redirect", () => {
  it("valida el celular en el borde antes de tocar la API de Wompi", () => {
    expect(wompiNequiInitSchema.safeParse({ orderId: crypto.randomUUID(), phoneNumber: "3001234567" }).success).toBe(
      true,
    );
    expect(wompiNequiInitSchema.safeParse({ orderId: crypto.randomUUID(), phoneNumber: "300 123 4567" }).success).toBe(
      true,
    ); // espacios se limpian
    expect(wompiNequiInitSchema.safeParse({ orderId: crypto.randomUUID(), phoneNumber: "123456" }).success).toBe(
      false,
    );
    expect(wompiNequiInitSchema.safeParse({ orderId: crypto.randomUUID(), phoneNumber: "4001234567" }).success).toBe(
      false,
    ); // no empieza en 3
  });

  it("crea la transacción con reference = payment_intent.id, y el intent queda INITIATED con provider_ref", async () => {
    const order = await createPendingOrder(2, 1);
    mockWompiMerchantAndTransactions({ transactionId: "WOMPI-NEQUI-TX-1" });

    const result = await initWompiNequiPayment(pool, {
      orderId: order.orderId,
      accessToken: order.accessToken!,
      phoneNumber: "3001234567",
    });

    expect(result.status).toBe("PENDING");

    const { rows } = await pool.query<{ status: string; provider_ref: string }>(
      "SELECT status, provider_ref FROM payment_intents WHERE id = $1",
      [result.paymentIntentId],
    );
    expect(rows[0].status).toBe("INITIATED");
    expect(rows[0].provider_ref).toBe("WOMPI-NEQUI-TX-1");

    // Antes solo vivía enterrado en payment_intents.raw_payload — ahora es
    // columna propia de orders, consultable desde el admin.
    const { rows: orderRows } = await pool.query<{ buyer_phone: string | null }>(
      "SELECT buyer_phone FROM orders WHERE id = $1",
      [order.orderId],
    );
    expect(orderRows[0].buyer_phone).toBe("3001234567");
  });

  it("un reintento (doble clic) contra el mismo pedido no le manda un segundo push al cliente", async () => {
    const order = await createPendingOrder(2, 1);
    let createCalls = 0;
    mockWompiMerchantAndTransactions({ transactionId: "WOMPI-NEQUI-TX-2", onCreate: () => createCalls++ });

    const first = await initWompiNequiPayment(pool, {
      orderId: order.orderId,
      accessToken: order.accessToken!,
      phoneNumber: "3001234567",
    });
    const second = await initWompiNequiPayment(pool, {
      orderId: order.orderId,
      accessToken: order.accessToken!,
      phoneNumber: "3001234567",
    });

    expect(second.paymentIntentId).toBe(first.paymentIntentId);
    expect(createCalls).toBe(1); // nunca dos transacciones para el mismo intent activo
  });

  it("el webhook de Wompi aprueba un pago Nequi igual que cualquier otro — mismo reference, mismo camino", async () => {
    const order = await createPendingOrder(2, 1);
    mockWompiMerchantAndTransactions({ transactionId: "WOMPI-NEQUI-TX-3" });

    const init = await initWompiNequiPayment(pool, {
      orderId: order.orderId,
      accessToken: order.accessToken!,
      phoneNumber: "3001234567",
    });

    await processWompiWebhook(
      pool,
      wompiPayload({
        reference: init.paymentIntentId,
        transactionId: "WOMPI-NEQUI-TX-3",
        status: "APPROVED",
        amountInCents: order.totalCop * 100,
      }),
    );

    const fresh = await getOrderByAccessToken(pool, order.accessToken!);
    expect(fresh!.paymentStatus).toBe("PAID");
  });

  it("si Wompi rechaza la creación (422), el intent queda FAILED y el error se propaga", async () => {
    const order = await createPendingOrder(2, 1);
    fetchImpl = async (url) => {
      if (url.includes("/merchants/")) {
        return jsonResponse({ data: { presigned_acceptance: { acceptance_token: "accept-tok" } } });
      }
      return jsonResponse({ error: { messages: { phone_number: "is invalid" } } }, 422);
    };

    await expect(
      initWompiNequiPayment(pool, { orderId: order.orderId, accessToken: order.accessToken!, phoneNumber: "3001234567" }),
    ).rejects.toThrow();

    const { rows } = await pool.query<{ status: string }>(
      "SELECT status FROM payment_intents WHERE order_id = $1",
      [order.orderId],
    );
    expect(rows[0].status).toBe("FAILED");
  });
});

/* ════════════════════════════ Refund — concurrencia del worker ════════════════════════════ */

describe("Refund — concurrencia del worker (FOR UPDATE SKIP LOCKED)", () => {
  it("dos workers concurrentes nunca toman la misma refund_request", async () => {
    const orderA = await createPendingOrder(1, 1);
    const initA = await initWompiPayment(pool, {
      orderId: orderA.orderId,
      accessToken: orderA.accessToken!,
      redirectBaseUrl: "http://localhost:3000",
    });
    const orderB = await createPendingOrder(1, 1);
    const initB = await initWompiPayment(pool, {
      orderId: orderB.orderId,
      accessToken: orderB.accessToken!,
      redirectBaseUrl: "http://localhost:3000",
    });

    await createRefundRequest(pool, {
      orderId: orderA.orderId,
      paymentIntentId: initA.paymentIntentId,
      provider: "WOMPI",
      amountCop: orderA.totalCop,
      amountUsd: null,
      currency: "COP",
    });
    await createRefundRequest(pool, {
      orderId: orderB.orderId,
      paymentIntentId: initB.paymentIntentId,
      provider: "WOMPI",
      amountCop: orderB.totalCop,
      amountUsd: null,
      currency: "COP",
    });

    const [claim1, claim2] = await Promise.all([claimNextRefundRequest(pool), claimNextRefundRequest(pool)]);

    expect(claim1).not.toBeNull();
    expect(claim2).not.toBeNull();
    expect(claim1!.id).not.toBe(claim2!.id);

    const { rows } = await pool.query<{ status: string }>(
      "SELECT status FROM refund_requests WHERE id = ANY($1::uuid[])",
      [[claim1!.id, claim2!.id]],
    );
    expect(rows.every((r) => r.status === "REFUND_INITIATED")).toBe(true);
  });

  it("una tercera llamada sin filas pendientes devuelve null", async () => {
    expect(await claimNextRefundRequest(pool)).toBeNull();
  });
});

/* ════════════════════════════ Refund — Wompi post-captura ════════════════════════════ */

describe("Refund — Wompi fuera de la ventana de void", () => {
  it("cae a MANUAL_REVIEW_REQUIRED sin inventar una API de refund", async () => {
    const order = await createPendingOrder(1, 1);
    const init = await initWompiPayment(pool, {
      orderId: order.orderId,
      accessToken: order.accessToken!,
      redirectBaseUrl: "http://localhost:3000",
    });
    await pool.query(
      "UPDATE payment_intents SET created_at = now() - interval '3 hours', provider_ref = 'wompi-tx-old', status = 'APPROVED' WHERE id = $1",
      [init.paymentIntentId],
    );

    const refundId = await createRefundRequest(pool, {
      orderId: order.orderId,
      paymentIntentId: init.paymentIntentId,
      provider: "WOMPI",
      amountCop: order.totalCop,
      amountUsd: null,
      currency: "COP",
    });

    // `markManualReview` manda un email real (Resend) al caer a revisión manual —
    // eso SÍ pasa por `fetch` (mismo `RESEND_API_KEY` de `.env.local`) y es
    // esperado. `networkCalled` debe reflejar solo si se llamó al proveedor de
    // pago (Wompi), que es lo que este test verifica que nunca pasa.
    let networkCalled = false;
    fetchImpl = async (url) => {
      if (url.includes("api.resend.com")) return jsonResponse({ id: "email-test" }, 200);
      networkCalled = true;
      return jsonResponse({}, 500);
    };

    const claimed = await claimNextRefundRequest(pool);
    await processClaimedRefund(pool, claimed!);

    expect(networkCalled).toBe(false); // no se intenta void fuera de la ventana

    const { rows } = await pool.query<{ status: string; error_message: string }>(
      "SELECT status, error_message FROM refund_requests WHERE id = $1",
      [refundId],
    );
    expect(rows[0].status).toBe("MANUAL_REVIEW_REQUIRED");
    expect(rows[0].error_message).toMatch(/ventana de void/i);
  });
});

/* ════════════════════════════ Refund — PayPal automático ════════════════════════════ */

describe("Refund — PayPal completa automáticamente", () => {
  it("marca REFUND_COMPLETED y el pedido como REFUNDED", async () => {
    const order = await createPendingOrder(1, 1);
    const init = await initPaypal(order);
    await pool.query("UPDATE payment_intents SET status = 'APPROVED', provider_ref = 'CAPTURE-XYZ' WHERE id = $1", [
      init.paymentIntentId,
    ]);

    const refundId = await createRefundRequest(pool, {
      orderId: order.orderId,
      paymentIntentId: init.paymentIntentId,
      provider: "PAYPAL",
      amountCop: order.totalCop,
      amountUsd: 7.1,
      currency: "USD",
    });

    const claimed = await claimNextRefundRequest(pool);

    fetchImpl = async (url) => {
      if (url.includes("/v1/oauth2/token")) return jsonResponse({ access_token: "tok", expires_in: 32_400 });
      if (url.includes("/refund")) {
        return jsonResponse({ id: "REFUND-1", status: "COMPLETED", amount: { currency_code: "USD", value: "7.10" } }, 201);
      }
      return jsonResponse({ error: "unexpected" }, 404);
    };

    await processClaimedRefund(pool, claimed!);

    const { rows } = await pool.query<{ status: string }>("SELECT status FROM refund_requests WHERE id = $1", [
      refundId,
    ]);
    expect(rows[0].status).toBe("REFUND_COMPLETED");

    const { rows: orderRows } = await pool.query<{ payment_status: string }>(
      "SELECT payment_status FROM orders WHERE id = $1",
      [order.orderId],
    );
    expect(orderRows[0].payment_status).toBe("REFUNDED");
  });
});

/* ════════════════════════════ Refund — tope de reintentos ════════════════════════════ */

describe("Refund — tope de reintentos automáticos", () => {
  it("después de 10 intentos cae a revisión manual sin llamar al proveedor", async () => {
    const order = await createPendingOrder(1, 1);
    const init = await initPaypal(order);
    await pool.query("UPDATE payment_intents SET status = 'APPROVED', provider_ref = 'CAPTURE-MAX' WHERE id = $1", [
      init.paymentIntentId,
    ]);
    const refundId = await createRefundRequest(pool, {
      orderId: order.orderId,
      paymentIntentId: init.paymentIntentId,
      provider: "PAYPAL",
      amountCop: order.totalCop,
      amountUsd: 7.1,
      currency: "USD",
    });

    await pool.query("UPDATE refund_requests SET attempt_count = 11 WHERE id = $1", [refundId]);
    const claimed = await claimNextRefundRequest(pool);
    expect(claimed!.attemptCount).toBeGreaterThan(10);

    // Mismo motivo que en el test de la ventana de void de Wompi: el email de
    // revisión manual sí pasa por `fetch` (Resend) y no debe contar como
    // "llamó al proveedor de pago".
    let networkCalled = false;
    fetchImpl = async (url) => {
      if (url.includes("api.resend.com")) return jsonResponse({ id: "email-test" }, 200);
      networkCalled = true;
      return jsonResponse({}, 500);
    };

    await processClaimedRefund(pool, claimed!);
    expect(networkCalled).toBe(false);

    const { rows } = await pool.query<{ status: string }>("SELECT status FROM refund_requests WHERE id = $1", [
      refundId,
    ]);
    expect(rows[0].status).toBe("MANUAL_REVIEW_REQUIRED");
  });
});

/* ════════════════════════════ PayPal — captura síncrona ════════════════════════════ */

describe("PayPal — captura síncrona", () => {
  it("aprueba el pago en la captura sin esperar el webhook", async () => {
    const order = await createPendingOrder(2, 1);
    const init = await initPaypal(order);

    fetchImpl = async (url) => {
      if (url.includes("/v1/oauth2/token")) return jsonResponse({ access_token: "tok", expires_in: 32_400 });
      if (url.includes("/capture")) {
        return jsonResponse({
          id: "PAYPAL-ORD-1",
          status: "COMPLETED",
          purchase_units: [
            {
              reference_id: init.paymentIntentId,
              payments: {
                captures: [{ id: "CAPTURE-1", status: "COMPLETED", amount: { currency_code: "USD", value: "7.10" } }],
              },
            },
          ],
        });
      }
      return jsonResponse({ error: "unexpected" }, 404);
    };

    const result = await capturePaypalPayment(pool, {
      paymentIntentId: init.paymentIntentId,
      accessToken: order.accessToken!,
    });
    expect(result.status).toBe("APPROVED");

    const fresh = await getOrderByAccessToken(pool, order.accessToken!);
    expect(fresh!.paymentStatus).toBe("PAID");
  });

  it("regresión — deja payment_method = 'PAYPAL', no NULL (antes ningún call site se lo pasaba a applyApprovedPayment, así que un pedido pagado con PayPal era indistinguible de uno sin método registrado)", async () => {
    const order = await createPendingOrder(2, 1);
    const init = await initPaypal(order);

    fetchImpl = async (url) => {
      if (url.includes("/v1/oauth2/token")) return jsonResponse({ access_token: "tok", expires_in: 32_400 });
      if (url.includes("/capture")) {
        return jsonResponse({
          id: "PAYPAL-ORD-2",
          status: "COMPLETED",
          purchase_units: [
            {
              reference_id: init.paymentIntentId,
              payments: {
                captures: [{ id: "CAPTURE-2", status: "COMPLETED", amount: { currency_code: "USD", value: "7.10" } }],
              },
            },
          ],
        });
      }
      return jsonResponse({ error: "unexpected" }, 404);
    };

    await capturePaypalPayment(pool, { paymentIntentId: init.paymentIntentId, accessToken: order.accessToken! });

    const { rows } = await pool.query<{ payment_method: string | null }>(
      "SELECT payment_method FROM orders WHERE id = $1",
      [order.orderId],
    );
    expect(rows[0].payment_method).toBe("PAYPAL");
  });
});

/* ════════════════════════════ PayPal — webhook ════════════════════════════ */

describe("PayPal — webhook", () => {
  it("PAYMENT.CAPTURE.COMPLETED: aprueba el pago con la captura que trae el evento", async () => {
    const { order, paymentIntentId } = await paypalPendingOrder();
    const payload = paypalEvent("WH-EVENT-1", "PAYMENT.CAPTURE.COMPLETED", paypalCapture({ id: "CAPTURE-WH-1" }));

    expect(await processPaypalWebhook(pool, payload, PAYPAL_HEADERS)).toEqual({ status: 200, body: { ok: true } });

    expect(await paymentStatusOf(order)).toBe("PAID");
    expect(await countByStatus(pool, TEST_PRODUCT_ID)).toMatchObject({ PAID: 1, AVAILABLE: 1 });
    // El id de la captura es el que después necesita el reembolso.
    expect(await storedIntent(paymentIntentId)).toEqual({
      status: "APPROVED",
      provider_ref: "CAPTURE-WH-1",
      fee_usd: "0.55",
    });
    const { rows } = await pool.query<{ payment_method: string | null }>(
      "SELECT payment_method FROM orders WHERE id = $1",
      [order.orderId],
    );
    expect(rows[0].payment_method).toBe("PAYPAL");
    expect(await storedEvents("PAYPAL")).toMatchObject([{ event_id: "WH-EVENT-1", status: "PROCESSED" }]);
  });

  it("PAYMENT.CAPTURE.COMPLETED después de la captura síncrona: reconoce el pago y no lo acredita dos veces", async () => {
    const { order, paymentIntentId } = await paypalPendingOrder();
    const capture = paypalCapture({ id: "CAPTURE-SYNC" });
    fetchImpl = async (url) =>
      url.includes("/capture")
        ? jsonResponse(paypalOrder({ reference: paymentIntentId, status: "COMPLETED", captures: [capture] }))
        : defaultFetchImpl(url);
    await capturePaypalPayment(pool, { paymentIntentId, accessToken: order.accessToken! });

    const payload = paypalEvent("WH-AFTER-SYNC", "PAYMENT.CAPTURE.COMPLETED", capture);
    expect(await processPaypalWebhook(pool, payload, PAYPAL_HEADERS)).toEqual({ status: 200, body: { ok: true } });

    expect(await storedEvents("PAYPAL")).toMatchObject([{ event_id: "WH-AFTER-SYNC", status: "PROCESSED" }]);
    expect(await countByStatus(pool, TEST_PRODUCT_ID)).toMatchObject({ PAID: 1, AVAILABLE: 1 });
    const { rows } = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM audit_logs WHERE action = 'order.paid' AND entity_id = $1",
      [order.orderId],
    );
    expect(rows[0].n).toBe(1);
  });

  it("PAYMENT.CAPTURE.COMPLETED con otro monto: no aprueba y deja el motivo en el evento", async () => {
    const { order } = await paypalPendingOrder();
    const capture = paypalCapture({ id: "CAPTURE-LOW", value: "0.01" });

    await expect(
      processPaypalWebhook(pool, paypalEvent("WH-LOW", "PAYMENT.CAPTURE.COMPLETED", capture), PAYPAL_HEADERS),
    ).rejects.toThrow(WebhookAmountMismatchError);

    expect(await paymentStatusOf(order)).toBe("PENDING");
    expect(await storedEvents("PAYPAL")).toEqual([
      { event_id: "WH-LOW", status: "ERROR", signature_valid: true, error_message: expect.stringContaining("0.01") },
    ]);
  });

  // DECLINED es el nombre del evento en Payments v2; DENIED, el de v1.
  it.each(["PAYMENT.CAPTURE.DENIED", "PAYMENT.CAPTURE.DECLINED"])(
    "%s: marca el pago como fallido y libera el código",
    async (eventType) => {
      const { order, paymentIntentId } = await paypalPendingOrder();
      const capture = paypalCapture({ id: "CAPTURE-NO", status: "DECLINED" });

      expect((await processPaypalWebhook(pool, paypalEvent("WH-NO", eventType, capture), PAYPAL_HEADERS)).status).toBe(200);

      expect(await paymentStatusOf(order)).toBe("FAILED");
      expect((await storedIntent(paymentIntentId)).status).toBe("FAILED");
      expect(await countByStatus(pool, TEST_PRODUCT_ID)).toMatchObject({ AVAILABLE: 2 });
      expect(await storedEvents("PAYPAL")).toMatchObject([{ event_id: "WH-NO", status: "PROCESSED" }]);
    },
  );

  it("PAYMENT.CAPTURE.REFUNDED: el reembolso se asocia al pago por el link a su captura", async () => {
    const { order, paymentIntentId } = await paypalPendingOrder();
    await pool.query("UPDATE payment_intents SET status = 'APPROVED', provider_ref = 'CAPTURE-R' WHERE id = $1", [
      paymentIntentId,
    ]);
    const refundRequestId = await createRefundRequest(pool, {
      orderId: order.orderId,
      paymentIntentId,
      provider: "PAYPAL",
      amountCop: order.totalCop,
      amountUsd: 7.1,
      currency: "USD",
    });

    const payload = paypalEvent(
      "WH-REFUND",
      "PAYMENT.CAPTURE.REFUNDED",
      paypalRefund({ id: "REFUND-1", captureId: "CAPTURE-R" }),
    );
    expect(await processPaypalWebhook(pool, payload, PAYPAL_HEADERS)).toEqual({ status: 200, body: { ok: true } });

    const { rows } = await pool.query<{ webhook_received_at: Date | null }>(
      "SELECT webhook_received_at FROM refund_requests WHERE id = $1",
      [refundRequestId],
    );
    expect(rows[0].webhook_received_at).not.toBeNull();
    expect((await storedIntent(paymentIntentId)).status).toBe("APPROVED");
    expect(await storedEvents("PAYPAL")).toMatchObject([{ event_id: "WH-REFUND", status: "PROCESSED" }]);
  });

  it("CHECKOUT.ORDER.COMPLETED con la captura completada: aprueba el pago", async () => {
    const { order, paymentIntentId } = await paypalPendingOrder();
    const resource = paypalOrder({
      reference: paymentIntentId,
      status: "COMPLETED",
      captures: [paypalCapture({ id: "CAPTURE-ORD" })],
    });

    const payload = paypalEvent("WH-ORD", "CHECKOUT.ORDER.COMPLETED", resource);
    expect((await processPaypalWebhook(pool, payload, PAYPAL_HEADERS)).status).toBe(200);

    expect(await paymentStatusOf(order)).toBe("PAID");
    expect(await storedIntent(paymentIntentId)).toEqual({
      status: "APPROVED",
      provider_ref: "CAPTURE-ORD",
      fee_usd: "0.55",
    });
  });

  // PayPal: "completed" en la orden no significa cobrada, hay que mirar el
  // estado de la captura antes de entregar.
  it.each([
    { capture: "PENDING", payment: "PENDING", event: "VERIFIED" },
    { capture: undefined, payment: "PENDING", event: "VERIFIED" },
    { capture: "DECLINED", payment: "FAILED", event: "PROCESSED" },
  ])("CHECKOUT.ORDER.COMPLETED con captura $capture: no entrega el código", async ({ capture, payment, event }) => {
    const { order, paymentIntentId } = await paypalPendingOrder();
    const resource = paypalOrder({
      reference: paymentIntentId,
      status: "COMPLETED",
      captures: capture ? [paypalCapture({ id: "CAPTURE-ORD", status: capture })] : undefined,
    });

    const payload = paypalEvent("WH-ORD", "CHECKOUT.ORDER.COMPLETED", resource);
    expect((await processPaypalWebhook(pool, payload, PAYPAL_HEADERS)).status).toBe(200);

    expect(await paymentStatusOf(order)).toBe(payment);
    expect(await countByStatus(pool, TEST_PRODUCT_ID)).not.toHaveProperty("PAID");
    expect(await storedEvents("PAYPAL")).toMatchObject([{ event_id: "WH-ORD", status: event }]);
  });

  it.each([
    { eventType: "CHECKOUT.ORDER.APPROVED", orderStatus: "APPROVED", payment: "PENDING" },
    { eventType: "CHECKOUT.ORDER.VOIDED", orderStatus: "VOIDED", payment: "FAILED" },
  ])("$eventType: deja el pago en $payment", async ({ eventType, orderStatus, payment }) => {
    const { order, paymentIntentId } = await paypalPendingOrder();
    const resource = paypalOrder({ reference: paymentIntentId, status: orderStatus });

    expect((await processPaypalWebhook(pool, paypalEvent("WH-O", eventType, resource), PAYPAL_HEADERS)).status).toBe(200);

    expect(await paymentStatusOf(order)).toBe(payment);
    expect(await storedEvents("PAYPAL")).toMatchObject([{ event_id: "WH-O", status: "PROCESSED" }]);
  });

  it("un pago que no es nuestro responde 404 y queda REJECTED, no lanza", async () => {
    const { order } = await paypalPendingOrder();
    const capture = paypalCapture({ id: "CAPTURE-ALIEN", orderId: "ORD-ALIEN" });

    const payload = paypalEvent("WH-ALIEN", "PAYMENT.CAPTURE.COMPLETED", capture);
    expect((await processPaypalWebhook(pool, payload, PAYPAL_HEADERS)).status).toBe(404);

    expect(await paymentStatusOf(order)).toBe("PENDING");
    expect(await storedEvents("PAYPAL")).toEqual([
      {
        event_id: "WH-ALIEN",
        status: "REJECTED",
        signature_valid: true,
        error_message: expect.stringContaining("ORD-ALIEN"),
      },
    ]);
  });

  it("si falla la búsqueda del pago, el evento queda en ERROR con el motivo", async () => {
    await expect(
      processPaypalWebhook(pool, paypalEvent("WH-EMPTY", "PAYMENT.CAPTURE.COMPLETED", undefined), PAYPAL_HEADERS),
    ).rejects.toThrow();
    expect(await storedEvents("PAYPAL")).toEqual([
      { event_id: "WH-EMPTY", status: "ERROR", signature_valid: true, error_message: expect.any(String) },
    ]);
  });

  it("rechaza cuando la verificación de firma falla", async () => {
    const order = await createPendingOrder(2, 1);
    const init = await initPaypal(order);

    fetchImpl = async (url) => {
      if (url.includes("/v1/oauth2/token")) return jsonResponse({ access_token: "tok", expires_in: 32_400 });
      if (url.includes("verify-webhook-signature")) return jsonResponse({ verification_status: "FAILURE" });
      return jsonResponse({ error: "unexpected" }, 404);
    };

    const event = {
      id: "WH-EVENT-BAD",
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      resource: { id: "X", status: "COMPLETED", purchase_units: [{ reference_id: init.paymentIntentId }] },
    };

    const result = await processPaypalWebhook(pool, JSON.stringify(event), {
      transmissionId: "t2",
      transmissionTime: "2026-01-01T00:00:00Z",
      transmissionSig: "bad-sig",
      certUrl: "https://api.paypal.com/cert",
      authAlgo: "SHA256withRSA",
    });

    expect(result.status).toBe(401);
    const fresh = await getOrderByAccessToken(pool, order.accessToken!);
    expect(fresh!.paymentStatus).toBe("PENDING");
  });
});

/* ════════════════════════════ Caso C — PayPal: webhook perdido, sincronización manual ════════════════════════════ */

describe("Caso C — PayPal: sincronización manual cuando el webhook nunca llegó", () => {
  it("consulta la orden por id y aplica el pago si PayPal dice completada", async () => {
    const order = await createPendingOrder(2, 1);
    const init = await initPaypal(order); // provider_ref queda en "PAYPAL-ORD-1"

    fetchImpl = async (url) => {
      if (url.includes("/v1/oauth2/token")) return jsonResponse({ access_token: "tok", expires_in: 32_400 });
      if (url.includes("/v2/checkout/orders/PAYPAL-ORD-1")) {
        return jsonResponse({
          id: "PAYPAL-ORD-1",
          status: "COMPLETED",
          purchase_units: [
            {
              reference_id: init.paymentIntentId,
              payments: {
                captures: [{ id: "CAPTURE-SYNC-1", status: "COMPLETED", amount: { currency_code: "USD", value: "7.10" } }],
              },
            },
          ],
        });
      }
      return jsonResponse({ error: "unexpected", url }, 404);
    };

    const result = await syncPaymentIntentWithProvider(pool, init.paymentIntentId);
    expect(result.synced).toBe(true);

    const fresh = await getOrderByAccessToken(pool, order.accessToken!);
    expect(fresh!.paymentStatus).toBe("PAID");
  });

  // Mismo criterio que el webhook: cobra quien tiene la captura completada,
  // no la orden.
  it.each([
    { capture: "PENDING", payment: "PENDING", synced: false },
    { capture: undefined, payment: "PENDING", synced: false },
    { capture: "DECLINED", payment: "FAILED", synced: true },
    { capture: "FAILED", payment: "FAILED", synced: true },
  ])("orden completada con captura $capture: no entrega el código", async ({ capture, payment, synced }) => {
    const { order, paymentIntentId } = await paypalPendingOrder();
    const remote = paypalOrder({
      reference: paymentIntentId,
      status: "COMPLETED",
      captures: capture ? [paypalCapture({ id: "CAPTURE-SYNC", status: capture })] : undefined,
    });
    fetchImpl = async (url) => (url.includes("/v2/checkout/orders/") ? jsonResponse(remote) : defaultFetchImpl(url));

    expect(await syncPaymentIntentWithProvider(pool, paymentIntentId)).toEqual({ synced });

    expect(await paymentStatusOf(order)).toBe(payment);
    expect(await countByStatus(pool, TEST_PRODUCT_ID)).not.toHaveProperty("PAID");
  });

  it("aplica el rechazo si PayPal dice que la orden quedó anulada", async () => {
    const order = await createPendingOrder(2, 1);
    const init = await initPaypal(order);

    fetchImpl = async (url) => {
      if (url.includes("/v1/oauth2/token")) return jsonResponse({ access_token: "tok", expires_in: 32_400 });
      if (url.includes("/v2/checkout/orders/PAYPAL-ORD-1")) {
        return jsonResponse({ id: "PAYPAL-ORD-1", status: "VOIDED", purchase_units: [{ reference_id: init.paymentIntentId }] });
      }
      return jsonResponse({ error: "unexpected", url }, 404);
    };

    const result = await syncPaymentIntentWithProvider(pool, init.paymentIntentId);
    expect(result.synced).toBe(true);

    const fresh = await getOrderByAccessToken(pool, order.accessToken!);
    expect(fresh!.paymentStatus).toBe("FAILED");
  });

  it("no sincroniza si no existe un payment_intent con ese id", async () => {
    const order = await createPendingOrder(2, 1);
    // initPaypalPayment nunca corrió para este pedido — no hay ninguna fila en
    // payment_intents que coincida. Cubre la guarda `if (!intent || intent.status !== "INITIATED")`.
    const result = await syncPaymentIntentWithProvider(pool, order.orderId);
    expect(result.synced).toBe(false);
  });
});

/* ════════════════════════════ Fase 8 — conciliación proactiva (worker) ════════════════════════════ */

/** Empuja `payment_intents.updated_at` al pasado — simula un intent que lleva rato sin resolverse. */
async function ageIntent(paymentIntentId: string, minutesAgo: number): Promise<void> {
  await pool.query(`UPDATE payment_intents SET updated_at = now() - make_interval(mins => $2) WHERE id = $1`, [
    paymentIntentId,
    minutesAgo,
  ]);
}

describe("Conciliación proactiva — claimNextStaleIntent / runReconciliationBatch", () => {
  it("no toma un intent reciente (todavía dentro de la ventana normal)", async () => {
    const order = await createPendingOrder(2, 1);
    await initWompiPayment(pool, {
      orderId: order.orderId,
      accessToken: order.accessToken!,
      redirectBaseUrl: "http://localhost:3000",
    });

    const claimed = await claimNextStaleIntent(pool);
    expect(claimed).toBeNull();
  });

  it("toma un intent Wompi atascado y lo concilia (aprobado)", async () => {
    const order = await createPendingOrder(2, 1);
    const init = await initWompiPayment(pool, {
      orderId: order.orderId,
      accessToken: order.accessToken!,
      redirectBaseUrl: "http://localhost:3000",
    });
    await ageIntent(init.paymentIntentId, 10);

    fetchImpl = async (url) => {
      if (url.includes(`/transactions?reference=${init.paymentIntentId}`)) {
        return jsonResponse({
          data: [
            {
              id: "WOMPI-TX-RECONCILE",
              reference: init.paymentIntentId,
              status: "APPROVED",
              amount_in_cents: order.totalCop * 100,
              currency: "COP",
              customer_email: "buyer@test.local",
              payment_method_type: "NEQUI",
              created_at: new Date().toISOString(),
            },
          ],
        });
      }
      return jsonResponse({ error: "unexpected", url }, 404);
    };

    const result = await runReconciliationBatch(pool, 5);
    expect(result).toEqual({ checked: 1, synced: 1, errors: 0 });

    const fresh = await getOrderByAccessToken(pool, order.accessToken!);
    expect(fresh!.paymentStatus).toBe("PAID");
  });

  it("toma un intent PayPal atascado y lo concilia", async () => {
    const order = await createPendingOrder(2, 1);
    const init = await initPaypal(order);
    await ageIntent(init.paymentIntentId, 10);

    fetchImpl = async (url) => {
      if (url.includes("/v1/oauth2/token")) return jsonResponse({ access_token: "tok", expires_in: 32_400 });
      if (url.includes("/v2/checkout/orders/PAYPAL-ORD-1")) {
        return jsonResponse({
          id: "PAYPAL-ORD-1",
          status: "COMPLETED",
          purchase_units: [
            {
              reference_id: init.paymentIntentId,
              payments: {
                captures: [{ id: "CAPTURE-RECONCILE", status: "COMPLETED", amount: { currency_code: "USD", value: "7.10" } }],
              },
            },
          ],
        });
      }
      return jsonResponse({ error: "unexpected", url }, 404);
    };

    const result = await runReconciliationBatch(pool, 5);
    expect(result).toEqual({ checked: 1, synced: 1, errors: 0 });

    const fresh = await getOrderByAccessToken(pool, order.accessToken!);
    expect(fresh!.paymentStatus).toBe("PAID");
  });

  it("un intent que sigue sin resolver del lado del proveedor no bloquea a los demás del lote", async () => {
    // `syncPaymentIntentWithProvider` ya absorbe los errores de red contra el
    // proveedor (`.catch(() => undefined)`, ver webhook-service.ts) y devuelve
    // `synced:false` en vez de tirar — el `errors` de acá es para lo que se
    // escape de esa capa (p. ej. un error de la propia base). Este test cubre
    // el caso más común: A sigue PENDING del lado de Wompi, B sí se resuelve,
    // y el lote no se corta en A.
    const orderA = await createPendingOrder(2, 1);
    const initA = await initWompiPayment(pool, {
      orderId: orderA.orderId,
      accessToken: orderA.accessToken!,
      redirectBaseUrl: "http://localhost:3000",
    });
    await ageIntent(initA.paymentIntentId, 10);

    const orderB = await createPendingOrder(2, 1);
    const initB = await initWompiPayment(pool, {
      orderId: orderB.orderId,
      accessToken: orderB.accessToken!,
      redirectBaseUrl: "http://localhost:3000",
    });
    await ageIntent(initB.paymentIntentId, 10);

    fetchImpl = async (url) => {
      if (url.includes(`/transactions?reference=${initA.paymentIntentId}`)) {
        return jsonResponse({ data: [] }); // Wompi: sin transacción todavía — sigue pendiente
      }
      if (url.includes(`/transactions?reference=${initB.paymentIntentId}`)) {
        return jsonResponse({
          data: [
            {
              id: "WOMPI-TX-RECONCILE-B",
              reference: initB.paymentIntentId,
              status: "APPROVED",
              amount_in_cents: orderB.totalCop * 100,
              currency: "COP",
              created_at: new Date().toISOString(),
            },
          ],
        });
      }
      return jsonResponse({ error: "unexpected", url }, 404);
    };

    const result = await runReconciliationBatch(pool, 5);
    expect(result.checked).toBe(2);
    expect(result.synced).toBe(1);
    expect(result.errors).toBe(0);

    const freshA = await getOrderByAccessToken(pool, orderA.accessToken!);
    expect(freshA!.paymentStatus).toBe("PENDING"); // A sigue sin resolverse, no se rompió nada
    const freshB = await getOrderByAccessToken(pool, orderB.accessToken!);
    expect(freshB!.paymentStatus).toBe("PAID");
  });

  it("respeta maxItems: con más intents atascados que el límite, corta ahí", async () => {
    for (let i = 0; i < 3; i += 1) {
      const order = await createPendingOrder(2, 1);
      const init = await initWompiPayment(pool, {
        orderId: order.orderId,
        accessToken: order.accessToken!,
        redirectBaseUrl: "http://localhost:3000",
      });
      await ageIntent(init.paymentIntentId, 10);
    }

    // Ningún intent llega a aprobarse en este test — solo importa cuántos se REVISAN.
    fetchImpl = async () => jsonResponse({ data: [] });

    const result = await runReconciliationBatch(pool, 2);
    expect(result.checked).toBe(2); // se frenó en el límite, quedó 1 sin tocar
  });

  it("dos workers concurrentes no toman el mismo intent atascado (FOR UPDATE SKIP LOCKED)", async () => {
    const order = await createPendingOrder(2, 1);
    const init = await initWompiPayment(pool, {
      orderId: order.orderId,
      accessToken: order.accessToken!,
      redirectBaseUrl: "http://localhost:3000",
    });
    await ageIntent(init.paymentIntentId, 10);

    const [a, b] = await Promise.all([claimNextStaleIntent(pool), claimNextStaleIntent(pool)]);
    const claimedCount = [a, b].filter((x) => x !== null).length;
    expect(claimedCount).toBe(1);
  });
});

/* ════════════════════════════ Admin — diferenciar Wompi de PayPal en el listado ════════════════════════════ */

describe("Admin — listOrdersAdmin distingue proveedor (Wompi vs PayPal)", () => {
  it("dos pedidos pagados, uno por Wompi y otro por PayPal, quedan con provider y payment_method distintos y consultables por separado", async () => {
    const { listOrdersAdmin } = await import("@/server/services/admin-orders");
    const { createDb } = await import("@/server/db/client");
    const db = createDb(pool);

    const wompiOrder = await createPendingOrder(2, 1);
    const wompiInit = await initWompiPayment(pool, {
      orderId: wompiOrder.orderId,
      accessToken: wompiOrder.accessToken!,
      redirectBaseUrl: "http://localhost:3000",
    });
    await processWompiWebhook(
      pool,
      wompiPayload({
        reference: wompiInit.paymentIntentId,
        transactionId: "wompi-tx-admin-diff",
        status: "APPROVED",
        amountInCents: wompiOrder.totalCop * 100,
      }),
    );

    const paypalOrder = await createPendingOrder(2, 1);
    const paypalInit = await initPaypal(paypalOrder);
    fetchImpl = async (url) => {
      if (url.includes("/v1/oauth2/token")) return jsonResponse({ access_token: "tok", expires_in: 32_400 });
      if (url.includes("/capture")) {
        return jsonResponse({
          id: "PAYPAL-ORD-ADMIN-DIFF",
          status: "COMPLETED",
          purchase_units: [
            {
              reference_id: paypalInit.paymentIntentId,
              payments: {
                captures: [{ id: "CAPTURE-ADMIN-DIFF", status: "COMPLETED", amount: { currency_code: "USD", value: "7.10" } }],
              },
            },
          ],
        });
      }
      return jsonResponse({ error: "unexpected" }, 404);
    };
    await capturePaypalPayment(pool, { paymentIntentId: paypalInit.paymentIntentId, accessToken: paypalOrder.accessToken! });

    // Sin filtro: ambos aparecen, cada uno con su propio proveedor y método — antes de este fix, el de PayPal
    // tenía payment_method NULL y no había ningún campo que dijera "esto entró por PayPal".
    const all = await listOrdersAdmin(db, { limit: 50 });
    const wompiRow = all.find((o) => o.orderId === wompiOrder.orderId);
    const paypalRow = all.find((o) => o.orderId === paypalOrder.orderId);
    expect(wompiRow?.provider).toBe("WOMPI");
    expect(wompiRow?.paymentMethod).toBe("NEQUI");
    expect(paypalRow?.provider).toBe("PAYPAL");
    expect(paypalRow?.paymentMethod).toBe("PAYPAL");

    // El filtro del panel ("Wompi"/"PayPal") ahora sí filtra por proveedor real.
    const onlyWompi = await listOrdersAdmin(db, { limit: 50, paymentMethod: "wompi" });
    expect(onlyWompi.some((o) => o.orderId === wompiOrder.orderId)).toBe(true);
    expect(onlyWompi.some((o) => o.orderId === paypalOrder.orderId)).toBe(false);

    const onlyPaypal = await listOrdersAdmin(db, { limit: 50, paymentMethod: "paypal" });
    expect(onlyPaypal.some((o) => o.orderId === paypalOrder.orderId)).toBe(true);
    expect(onlyPaypal.some((o) => o.orderId === wompiOrder.orderId)).toBe(false);
  });
});
