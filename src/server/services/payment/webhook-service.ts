import "server-only";

import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import type { Pool } from "pg";
import { createDb, withTransaction, type Db, type TxDb } from "../../db/client";
import { writeAudit } from "../audit";
import {
  extractWompiTransaction,
  getWompiTransaction,
  getWompiTransactionByReference,
  verifyWompiWebhookSignature,
  type WompiEventPayload,
  type WompiTransactionData,
} from "./wompi-client";
import {
  getPaypalOrder,
  verifyPaypalWebhookSignature,
  type PaypalCapture,
  type PaypalOrderResponse,
  type PaypalWebhookHeaders,
} from "./paypal-client";
import { WebhookAmountMismatchError, WebhookCurrencyMismatchError } from "./errors";
import { insertRefundRequest } from "./refund-service";
import { paymentUnavailableEmail, sendMail } from "../mailer";
import { estimateWompiFeeCop, getPaymentFeeSettings } from "../payment-fee-settings";

/**
 * Comisión ESTIMADA de Wompi para esta transacción — con la tarifa vigente
 * ahora mismo (`payment_fee_settings`), nunca la que haya en el momento en
 * que alguien mire el dashboard después. `undefined` si la consulta falla:
 * nunca bloquea la aprobación del pago por esto, el neto simplemente queda
 * sin dato para esa venta.
 */
async function estimateWompiFee(pool: Pool, amountCop: number): Promise<number | undefined> {
  try {
    const settings = await getPaymentFeeSettings(createDb(pool));
    return estimateWompiFeeCop(amountCop, settings);
  } catch {
    return undefined;
  }
}

/** Comisión exacta que PayPal ya descontó — `undefined` si la captura no la trae (no debería pasar, pero nunca bloquea la aprobación). */
function extractPaypalFeeUsd(capture: PaypalCapture | undefined): number | undefined {
  const fee = capture?.seller_receivable_breakdown?.paypal_fee?.value;
  return fee !== undefined ? Number(fee) : undefined;
}

/**
 * El estado del mundo de pagos, en un solo lugar: acá se decide qué
 * significa "aprobado" o "rechazado" para `orders`/`codes`/`refund_requests`,
 * sea que el disparador sea un webhook (Wompi/PayPal) o una sincronización
 * manual (`GET /api/result` cuando el webhook nunca llegó — ver
 * `syncPaymentIntentWithProvider`). Los clientes de Wompi/PayPal solo hacen
 * transporte; toda la máquina de estados vive acá.
 */

interface ExecResult {
  rows: Record<string, unknown>[];
  rowCount: number | null;
}

async function run(db: Db | TxDb, query: ReturnType<typeof sql>): Promise<ExecResult> {
  const result = (await db.execute(query)) as unknown as ExecResult;
  return { rows: result.rows ?? [], rowCount: result.rowCount ?? null };
}

/* ────────────────────────── registro de eventos (payment_events) ────────────────────────── */

interface RecordEventParams {
  provider: "WOMPI" | "PAYPAL";
  eventId: string;
  eventType: string;
  signatureValid: boolean;
  payload: unknown;
  paymentIntentId?: string;
}

/**
 * Registra el evento y decide si hay que procesarlo. Solo un evento ya
 * `PROCESSED` cuenta como duplicado (`isDuplicate: true` → el llamador
 * responde 200 sin reprocesar, Caso D del diseño). Si quedó en cualquier
 * otro estado (falló la reconsulta, lanzó a mitad de camino, no era final),
 * la entrega nueva retoma la misma fila: si no, el reintento del proveedor
 * se descartaría y el pago aprobado no se aplicaría.
 *
 * Dos entregas simultáneas pueden procesarse a la vez; quien impide
 * acreditar dos veces es `applyApprovedPayment` (FOR UPDATE + estados
 * terminales), no este registro.
 */
async function recordWebhookEvent(
  pool: Pool,
  params: RecordEventParams,
): Promise<{ id: number; isDuplicate: false } | { isDuplicate: true }> {
  const { rows } = await run(
    createDb(pool),
    sql`
      INSERT INTO payment_events (payment_intent_id, provider, event_id, event_type, status, signature_valid, payload)
      VALUES (${params.paymentIntentId ?? null}::uuid, ${params.provider}, ${params.eventId}, ${params.eventType}, 'RECEIVED', ${params.signatureValid}, ${JSON.stringify(params.payload)}::jsonb)
      ON CONFLICT (provider, event_id) DO UPDATE
         SET event_type = EXCLUDED.event_type, status = EXCLUDED.status,
             signature_valid = EXCLUDED.signature_valid, payload = EXCLUDED.payload,
             error_message = NULL, processed_at = NULL, received_at = now()
       WHERE payment_events.status <> 'PROCESSED'
      RETURNING id
    `,
  );
  return rows[0] ? { id: Number(rows[0].id), isDuplicate: false } : { isDuplicate: true };
}

/**
 * Clave para eventos que no se pueden atribuir a un id del proveedor. El id
 * que trae un body sin firma válida no es confiable: guardarlo tal cual
 * ocuparía el lugar del evento legítimo. El hash del body agrupa los
 * reenvíos idénticos en una sola fila.
 */
function untrustedEventId(prefix: "unsigned" | "no-transaction", rawBody: string): string {
  return `${prefix}:${createHash("sha256").update(rawBody).digest("hex")}`;
}

/**
 * `VERIFIED` = confirmado con el proveedor pero todavía sin estado final: no
 * cuenta como duplicado. `PROCESSED` es definitivo: otra entrega simultánea
 * que termine después no lo pisa.
 */
async function markEventStatus(
  pool: Pool,
  eventId: number,
  status: "VERIFIED" | "PROCESSED" | "REJECTED" | "ERROR",
  errorMessage: string | null,
  paymentIntentId?: string,
): Promise<void> {
  const db = createDb(pool);
  await run(
    db,
    sql`
      UPDATE payment_events
         SET status = ${status}, error_message = ${errorMessage}, processed_at = now(),
             payment_intent_id = COALESCE(payment_intent_id, ${paymentIntentId ?? null}::uuid)
       WHERE id = ${eventId} AND status <> 'PROCESSED'
    `,
  );
}

/* ────────────────────────── resolución de intents ────────────────────────── */

interface IntentRow {
  id: string;
  order_id: string;
  status: string;
  amount_cop: number;
  amount_usd: string | null;
  currency: string;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Busca el intent por cualquiera de los identificadores que trae un evento:
 * nuestro id (el `reference` que le mandamos al proveedor) o `provider_ref`.
 * Va todo en una sola consulta porque la captura síncrona de PayPal cambia
 * `provider_ref` de la orden a la captura: buscando uno después del otro, un
 * webhook simultáneo podría no encontrar ninguno de los dos.
 */
async function findIntentByReferences(
  pool: Pool,
  references: string[],
  provider: "WOMPI" | "PAYPAL",
): Promise<IntentRow | undefined> {
  if (references.length === 0) return undefined;
  const list = (values: string[]) => sql.join(values.map((value) => sql`${value}`), sql`, `);
  // Los ids del proveedor no son uuid: compararlos con `id` haría fallar la consulta.
  const ownIds = references.filter((reference) => UUID_RE.test(reference));
  const matchesOwnId = ownIds.length > 0 ? sql`id IN (${list(ownIds)})` : sql`false`;

  const { rows } = await run(
    createDb(pool),
    sql`
      SELECT id, order_id, status, amount_cop, amount_usd, currency FROM payment_intents
       WHERE provider = ${provider} AND (${matchesOwnId} OR provider_ref IN (${list(references)}))
    `,
  );
  return rows[0] as unknown as IntentRow | undefined;
}

/* ────────────────────────── aplicar el resultado del pago ────────────────────────── */

export interface ApprovedPaymentDetails {
  paymentIntentId: string;
  providerRef: string;
  /** En la unidad canónica de `currency`: COP entero, o USD con decimales. */
  amountReceived: number;
  currency: "COP" | "USD";
  paymentMethod?: string;
  payerEmail?: string;
  rawPayload: unknown;
  /**
   * Comisión del proveedor, en la MISMA moneda que `currency` — nunca las
   * dos a la vez. PayPal la manda exacta; Wompi se estima con
   * `estimateWompiFeeCop` al momento de llamar acá (ver comentario de
   * `payment_fee_settings.ts`). `undefined` = no se pudo calcular/extraer
   * (no bloquea la aprobación del pago, el neto simplemente queda sin dato).
   */
  feeCop?: number;
  feeUsd?: number;
  feeIsEstimated?: boolean;
}

export interface ApplyPaymentResult {
  /** false si el intent ya estaba en un estado terminal — no-op idempotente. */
  applied: boolean;
  /** true si había códigos y se entregaron al pedido; false si se creó un refund_request. */
  delivered: boolean;
}

interface ApprovalOutcome extends ApplyPaymentResult {
  /** Solo si el pago se aprobó sin código que entregar: a quién avisarle. */
  unavailableOrder?: { orderNumber: string; email: string };
}

/**
 * Núcleo del Caso A y del Caso B/G del diseño. Llamado tanto por los
 * webhooks como por `capturePaypalPayment` (la captura síncrona de PayPal)
 * y por `syncPaymentIntentWithProvider` — siempre el mismo camino, nunca
 * tres implementaciones distintas de "qué pasa cuando un pago se aprueba".
 */
export async function applyApprovedPayment(pool: Pool, details: ApprovedPaymentDetails): Promise<ApplyPaymentResult> {
  const result = await withTransaction(pool, async (tx): Promise<ApprovalOutcome> => {
    const { rows: intentRows } = await run(
      tx,
      sql`
        SELECT id, order_id, provider, status, amount_cop, amount_usd, currency FROM payment_intents
         WHERE id = ${details.paymentIntentId}::uuid
         FOR UPDATE
      `,
    );
    const intent = intentRows[0] as unknown as (IntentRow & { provider: "WOMPI" | "PAYPAL" }) | undefined;
    if (!intent) return { applied: false, delivered: false };

    // Terminal ya resuelto: no-op idempotente. Cubre tanto el reintento
    // legítimo (mismo evento, distinto payment_events.id por lo que sea)
    // como un evento fuera de orden que llegara después de uno más nuevo
    // — un intent nunca "retrocede" desde un estado terminal.
    if (intent.status === "APPROVED" || intent.status === "FAILED" || intent.status === "REFUNDED") {
      return { applied: false, delivered: false };
    }

    if (details.currency !== intent.currency) {
      throw new WebhookCurrencyMismatchError(intent.currency, details.currency);
    }
    const expected = details.currency === "COP" ? intent.amount_cop : Number(intent.amount_usd);
    const tolerance = details.currency === "COP" ? 1 : 0.01;
    if (Math.abs(details.amountReceived - expected) > tolerance) {
      throw new WebhookAmountMismatchError(expected, details.amountReceived);
    }

    await run(
      tx,
      sql`
        UPDATE payment_intents
           SET status = 'APPROVED', provider_ref = ${details.providerRef},
               raw_payload = ${JSON.stringify(details.rawPayload)}::jsonb,
               fee_cop = ${details.feeCop ?? null}, fee_usd = ${details.feeUsd ?? null},
               fee_is_estimated = ${details.feeIsEstimated ?? false}, updated_at = now()
         WHERE id = ${intent.id}::uuid
      `,
    );

    // ¿Siguen los códigos asignados a este pedido? `attachCodesToOrderItem`
    // (fase 4) ya los movió al puntero permanente en el checkout; acá solo
    // se confirma que el barrido de reservas vencidas no los haya liberado
    // mientras tanto (Caso G: pago tardío).
    const { rows: codeRows } = await run(
      tx,
      sql`
        SELECT c.id FROM codes c
          JOIN order_items oi ON oi.id = c.order_item_id
         WHERE oi.order_id = ${intent.order_id}::uuid AND c.status = 'RESERVED'
         FOR UPDATE
      `,
    );

    if (codeRows.length === 0) {
      const { rows: orderRows } = await run(
        tx,
        sql`
          UPDATE orders
             SET payment_status = 'PAID', delivery_status = 'UNAVAILABLE',
                 payment_method = ${details.paymentMethod ?? null},
                 payer_email = ${details.payerEmail ?? null},
                 paid_at = now(), updated_at = now()
           WHERE id = ${intent.order_id}::uuid
          RETURNING order_number, email
        `,
      );
      await writeAudit(tx, {
        actorType: "SYSTEM",
        action: "order.paid_unavailable",
        entityType: "order",
        entityId: intent.order_id,
        metadata: { paymentIntentId: intent.id },
      });
      // En esta misma transacción: si se creara después y fallara, el
      // reintento vería el intent ya APPROVED y nadie pediría el reembolso.
      // El FOR UPDATE de arriba garantiza además uno solo por pago.
      await insertRefundRequest(tx, {
        orderId: intent.order_id,
        paymentIntentId: intent.id,
        provider: intent.provider,
        amountCop: Number(intent.amount_cop),
        amountUsd: intent.amount_usd === null ? null : Number(intent.amount_usd),
        currency: intent.currency,
      });
      return {
        applied: true,
        delivered: false,
        unavailableOrder: { orderNumber: String(orderRows[0].order_number), email: String(orderRows[0].email) },
      };
    }

    const codeIds = codeRows.map((r) => String(r.id));
    await run(
      tx,
      sql`
        UPDATE codes SET status = 'PAID', reserved_until = NULL
         WHERE id IN (${sql.join(codeIds.map((id) => sql`${id}::uuid`), sql`, `)})
      `,
    );
    await run(
      tx,
      sql`
        UPDATE orders
           SET payment_status = 'PAID', delivery_status = 'PENDING',
               payment_method = ${details.paymentMethod ?? null},
               payer_email = ${details.payerEmail ?? null},
               paid_at = now(), updated_at = now()
         WHERE id = ${intent.order_id}::uuid
      `,
    );
    // Cuenta la compra para fidelización — no-op para invitados (subquery
    // devuelve NULL, `WHERE id = NULL` no matchea nada). A propósito solo
    // acá, en la rama donde el código SÍ quedó asignado — un pedido que
    // termina en `paid_unavailable`/reembolso no debería sumar hacia el
    // próximo nivel. `ensureLoyaltyCoupons`/`resolveLoyaltyTier` leen este
    // contador después, nunca lo escriben.
    await run(
      tx,
      sql`
        UPDATE users SET purchases_count = purchases_count + 1, updated_at = now()
         WHERE id = (SELECT user_id FROM orders WHERE id = ${intent.order_id}::uuid)
      `,
    );

    await writeAudit(tx, {
      actorType: "SYSTEM",
      action: "order.paid",
      entityType: "order",
      entityId: intent.order_id,
      metadata: { paymentIntentId: intent.id, codesPaid: codeIds.length },
    });
    return { applied: true, delivered: true };
  });

  // Lo que habla con terceros queda FUERA de la transacción: el reembolso lo
  // ejecuta después el worker, y un correo que no sale no puede hacer fallar
  // (y reintentar) un pago que ya quedó registrado.
  if (result.unavailableOrder) {
    const { orderNumber, email } = result.unavailableOrder;
    try {
      await sendMail({ to: email, subject: "Sobre tu pedido — BombaLoot", ...paymentUnavailableEmail(orderNumber) });
    } catch (error) {
      console.error("[pagos] No se pudo avisar que el pedido va a reembolso.", { orderNumber, error });
    }
  }

  return { applied: result.applied, delivered: result.delivered };
}

/** Rechazo/cancelación del proveedor. Mismo guard de "no retroceder desde terminal" que arriba. */
export async function applyFailedPayment(pool: Pool, paymentIntentId: string, providerStatus: string): Promise<void> {
  await withTransaction(pool, async (tx) => {
    const { rows } = await run(
      tx,
      sql`SELECT id, order_id, status FROM payment_intents WHERE id = ${paymentIntentId}::uuid FOR UPDATE`,
    );
    const intent = rows[0];
    if (!intent || (intent.status !== "PENDING" && intent.status !== "INITIATED")) return;

    await run(
      tx,
      sql`UPDATE payment_intents SET status = 'FAILED', updated_at = now() WHERE id = ${paymentIntentId}::uuid`,
    );
    await run(
      tx,
      sql`
        UPDATE orders SET payment_status = 'FAILED', last_payment_error = ${providerStatus}, updated_at = now()
         WHERE id = ${intent.order_id}::uuid AND payment_status = 'PENDING'
      `,
    );
    // Libera los códigos que el checkout había asignado a este pedido —
    // mismo criterio que `sweepExpiredPendingOrders` (fase 4).
    await run(
      tx,
      sql`
        UPDATE codes c
           SET status = 'AVAILABLE', reservation_id = NULL, reserved_until = NULL, order_item_id = NULL
          FROM order_items oi
         WHERE c.order_item_id = oi.id AND oi.order_id = ${intent.order_id}::uuid AND c.status = 'RESERVED'
      `,
    );
    await writeAudit(tx, {
      actorType: "SYSTEM",
      action: "order.failed",
      entityType: "order",
      entityId: String(intent.order_id),
      metadata: { paymentIntentId, reason: providerStatus },
    });
  });
}

/* ────────────────────────── Wompi ────────────────────────── */

export interface WebhookResult {
  status: number;
  body: unknown;
}

export async function processWompiWebhook(pool: Pool, rawBody: string): Promise<WebhookResult> {
  let event: WompiEventPayload;
  try {
    event = JSON.parse(rawBody) as WompiEventPayload;
  } catch {
    return { status: 400, body: { error: "JSON inválido" } };
  }

  const signedTx = extractWompiTransaction(event);

  let signatureValid = false;
  try {
    signatureValid = verifyWompiWebhookSignature(event);
  } catch {
    signatureValid = false;
  }

  if (!signatureValid) {
    await recordWebhookEvent(pool, {
      provider: "WOMPI",
      eventId: untrustedEventId("unsigned", rawBody),
      eventType: event.event ?? "unknown",
      signatureValid: false,
      payload: event,
    });
    return { status: 401, body: { error: "Firma inválida" } };
  }

  if (!signedTx) {
    await recordWebhookEvent(pool, {
      provider: "WOMPI",
      eventId: untrustedEventId("no-transaction", rawBody),
      eventType: event.event ?? "unknown",
      signatureValid: true,
      payload: event,
    });
    return { status: 400, body: { error: "Payload sin transacción" } };
  }

  const recorded = await recordWebhookEvent(pool, {
    provider: "WOMPI",
    eventId: signedTx.id,
    eventType: event.event ?? "unknown",
    signatureValid: true,
    payload: event,
  });
  if (recorded.isDuplicate) {
    return { status: 200, body: { duplicate: true } };
  }

  // La firma de Wompi cubre transaction.id/status/amount_in_cents, pero NO
  // transaction.reference — justo el campo que decide qué pedido se
  // acredita (hallazgo de la auditoría de seguridad, 2026-09-04). En vez de
  // confiar en el reference/monto/estado del body del webhook, se vuelve a
  // pedir la transacción por su id (que SÍ está firmado, `signedTx.id`)
  // directo a la API de Wompi con la private key — de acá en más se usa
  // SOLO lo que Wompi tiene guardado para ese id, nunca lo que vino en el
  // POST. Un atacante no puede hacer que la API de Wompi devuelva un
  // reference falso para una transacción real que no controla.
  let tx: WompiTransactionData;
  try {
    const response = await getWompiTransaction(signedTx.id);
    tx = response.data;
  } catch (error) {
    await markEventStatus(
      pool,
      recorded.id,
      "ERROR",
      `no se pudo confirmar la transacción contra Wompi: ${(error as Error).message}`,
    );
    return { status: 502, body: { error: "No se pudo confirmar la transacción con Wompi" } };
  }

  let intent: IntentRow | undefined;
  try {
    intent = await findIntentByReferences(pool, [tx.reference], "WOMPI");
    if (!intent) {
      await markEventStatus(pool, recorded.id, "REJECTED", `reference sin payment_intent: ${tx.reference}`);
      return { status: 404, body: { error: "orden no encontrada" } };
    }

    // Wompi usa el mismo id para todos los eventos de una transacción: un
    // estado que todavía puede cambiar no cierra el evento.
    let isFinal = true;
    if (tx.status === "APPROVED") {
      const amountReceived = tx.amount_in_cents / 100;
      await applyApprovedPayment(pool, {
        paymentIntentId: intent.id,
        providerRef: tx.id,
        amountReceived,
        currency: "COP",
        paymentMethod: tx.payment_method_type,
        payerEmail: tx.customer_email,
        rawPayload: event,
        feeCop: await estimateWompiFee(pool, amountReceived),
        feeIsEstimated: true,
      });
    } else if (tx.status === "DECLINED" || tx.status === "VOIDED" || tx.status === "ERROR") {
      await applyFailedPayment(pool, intent.id, tx.status);
    } else {
      isFinal = false;
    }
    await markEventStatus(pool, recorded.id, isFinal ? "PROCESSED" : "VERIFIED", null, intent.id);
  } catch (error) {
    await markEventStatus(pool, recorded.id, "ERROR", (error as Error).message, intent?.id);
    throw error;
  }

  return { status: 200, body: { ok: true } };
}

/* ────────────────────────── PayPal ────────────────────────── */

function extractPaypalCapture(order: PaypalOrderResponse): PaypalCapture | undefined {
  return order.purchase_units?.[0]?.payments?.captures?.[0];
}

/**
 * `resource` de un webhook de PayPal: una captura (PAYMENT.CAPTURE.COMPLETED,
 * DENIED, DECLINED), un reembolso (PAYMENT.CAPTURE.REFUNDED) o una orden
 * (CHECKOUT.ORDER.*). Solo la orden trae `purchase_units`.
 */
type PaypalWebhookResource = Partial<PaypalOrderResponse> &
  Partial<PaypalCapture> & { supplementary_data?: { related_ids?: { order_id?: string } } };

/**
 * Todo lo que puede identificar nuestro intent. `provider_ref` es la orden de
 * PayPal hasta que se aprueba y la captura después, así que hacen falta los
 * dos. Un reembolso solo apunta a su captura por el link `up`.
 */
function paypalReferences(resource: PaypalWebhookResource): string[] {
  const parentId = resource.links?.find((link) => link.rel === "up")?.href.split("/").pop();
  return [
    resource.purchase_units?.[0]?.reference_id,
    resource.supplementary_data?.related_ids?.order_id,
    resource.id,
    parentId,
  ].filter((reference): reference is string => Boolean(reference));
}

export async function processPaypalWebhook(
  pool: Pool,
  rawBody: string,
  headers: PaypalWebhookHeaders,
): Promise<WebhookResult> {
  let event: {
    id: string;
    event_type: string;
    resource: PaypalWebhookResource;
  };
  try {
    event = JSON.parse(rawBody);
  } catch {
    return { status: 400, body: { error: "JSON inválido" } };
  }

  const signatureValid = await verifyPaypalWebhookSignature(headers, event).catch(() => false);

  if (!signatureValid) {
    await recordWebhookEvent(pool, {
      provider: "PAYPAL",
      eventId: untrustedEventId("unsigned", rawBody),
      eventType: event.event_type ?? "unknown",
      signatureValid: false,
      payload: event,
    });
    return { status: 401, body: { error: "Firma inválida" } };
  }

  const recorded = await recordWebhookEvent(pool, {
    provider: "PAYPAL",
    eventId: event.id,
    eventType: event.event_type,
    signatureValid: true,
    payload: event,
  });
  if (recorded.isDuplicate) {
    return { status: 200, body: { duplicate: true } };
  }

  let intent: IntentRow | undefined;
  try {
    const { event_type: eventType, resource } = event;
    const references = paypalReferences(resource);
    intent = await findIntentByReferences(pool, references, "PAYPAL");
    if (!intent) {
      await markEventStatus(pool, recorded.id, "REJECTED", `referencia sin payment_intent: ${references.join(", ")}`);
      return { status: 404, body: { error: "orden no encontrada" } };
    }

    let isFinal = true;
    if (eventType === "PAYMENT.CAPTURE.COMPLETED" || eventType === "CHECKOUT.ORDER.COMPLETED") {
      const capture =
        eventType === "PAYMENT.CAPTURE.COMPLETED"
          ? (resource as PaypalCapture)
          : extractPaypalCapture(resource as PaypalOrderResponse);
      // Una orden "completada" puede tener la captura rechazada o en
      // revisión: lo que dice si se cobró es el estado de la captura.
      if (capture?.status === "COMPLETED") {
        await applyApprovedPayment(pool, {
          paymentIntentId: intent.id,
          providerRef: capture.id,
          amountReceived: Number(capture.amount?.value ?? 0),
          currency: "USD",
          paymentMethod: "PAYPAL",
          rawPayload: event,
          feeUsd: extractPaypalFeeUsd(capture),
          feeIsEstimated: false,
        });
      } else if (capture?.status === "DECLINED" || capture?.status === "FAILED") {
        await applyFailedPayment(pool, intent.id, capture.status);
      } else {
        isFinal = false;
      }
    } else if (
      // DENIED es el nombre del evento en Payments v1; DECLINED, el de v2.
      eventType === "PAYMENT.CAPTURE.DENIED" ||
      eventType === "PAYMENT.CAPTURE.DECLINED" ||
      eventType === "CHECKOUT.ORDER.VOIDED"
    ) {
      await applyFailedPayment(pool, intent.id, eventType);
    } else if (eventType === "PAYMENT.CAPTURE.REFUNDED") {
      await markRefundWebhookReceived(pool, intent.id);
    }
    await markEventStatus(pool, recorded.id, isFinal ? "PROCESSED" : "VERIFIED", null, intent.id);
  } catch (error) {
    await markEventStatus(pool, recorded.id, "ERROR", (error as Error).message, intent?.id);
    throw error;
  }

  return { status: 200, body: { ok: true } };
}

async function markRefundWebhookReceived(pool: Pool, paymentIntentId: string): Promise<void> {
  const db = createDb(pool);
  await run(
    db,
    sql`
      UPDATE refund_requests SET webhook_received_at = now()
       WHERE payment_intent_id = ${paymentIntentId}::uuid AND webhook_received_at IS NULL
    `,
  );
}

/* ────────────────────────── sincronización manual (webhook perdido) ────────────────────────── */

/**
 * Caso C del diseño: el `payment_intent` sigue INITIATED más de lo
 * razonable y el webhook nunca llegó (o se perdió). Se consulta al
 * proveedor directamente y, si dice aprobado, se aplica el mismo camino que
 * hubiera tomado el webhook — nunca una implementación paralela.
 */
export async function syncPaymentIntentWithProvider(
  pool: Pool,
  paymentIntentId: string,
): Promise<{ synced: boolean }> {
  const db = createDb(pool);
  const { rows } = await run(
    db,
    sql`
      SELECT id, order_id, provider, provider_ref, status
        FROM payment_intents WHERE id = ${paymentIntentId}::uuid
    `,
  );
  const intent = rows[0] as
    | { id: string; order_id: string; provider: "WOMPI" | "PAYPAL"; provider_ref: string | null; status: string }
    | undefined;
  if (!intent || intent.status !== "INITIATED") return { synced: false };

  if (intent.provider === "WOMPI") {
    const remote = await getWompiTransactionByReference(intent.id).catch(() => undefined);
    if (!remote) return { synced: false };
    if (remote.status === "APPROVED") {
      const amountReceived = remote.amount_in_cents / 100;
      await applyApprovedPayment(pool, {
        paymentIntentId: intent.id,
        providerRef: remote.id,
        amountReceived,
        currency: "COP",
        paymentMethod: remote.payment_method_type,
        payerEmail: remote.customer_email,
        rawPayload: { manualSync: true, remote },
        feeCop: await estimateWompiFee(pool, amountReceived),
        feeIsEstimated: true,
      });
      return { synced: true };
    }
    if (remote.status === "DECLINED" || remote.status === "VOIDED" || remote.status === "ERROR") {
      await applyFailedPayment(pool, intent.id, remote.status);
      return { synced: true };
    }
    return { synced: false };
  }

  if (!intent.provider_ref) return { synced: false };
  const remoteOrder = await getPaypalOrder(intent.provider_ref).catch(() => undefined);
  if (!remoteOrder) return { synced: false };
  const capture = extractPaypalCapture(remoteOrder);
  // Igual que en el webhook: una orden "completada" puede tener la captura en
  // revisión o rechazada. Solo la captura dice si se cobró.
  if (capture?.status === "COMPLETED") {
    await applyApprovedPayment(pool, {
      paymentIntentId: intent.id,
      providerRef: capture.id,
      amountReceived: Number(capture.amount?.value ?? 0),
      currency: "USD",
      paymentMethod: "PAYPAL",
      rawPayload: { manualSync: true, remoteOrder },
      feeUsd: extractPaypalFeeUsd(capture),
      feeIsEstimated: false,
    });
    return { synced: true };
  }
  if (remoteOrder.status === "VOIDED" || capture?.status === "DECLINED" || capture?.status === "FAILED") {
    await applyFailedPayment(pool, intent.id, capture?.status ?? remoteOrder.status);
    return { synced: true };
  }
  return { synced: false };
}
