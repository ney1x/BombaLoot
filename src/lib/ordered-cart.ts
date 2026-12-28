import type { OrderStatus } from "@/server/services/checkout-service";

/**
 * Recuerda qué pedido salió del carrito actual, para vaciarlo una sola vez
 * cuando ese pedido quede pagado. `/checkout` pone la marca al crear el
 * pedido y la pantalla de resultado la consume.
 *
 * Es una marca de "pedido en curso" y no una lista de pedidos ya
 * procesados: así, recargar o reabrir el resultado de una compra vieja
 * (incluso anterior a que existiera esta marca) nunca borra lo que el
 * comprador agregó después. `localStorage` y no `sessionStorage` porque
 * tiene que vivir lo mismo que el carrito, aunque el proveedor de pago
 * devuelva al comprador en otra pestaña.
 */
const KEY = "loadout-cart-order";

/** `Record` y no una lista: un estado nuevo no compila hasta decidir acá. */
const PAYMENT_APPROVED: Record<OrderStatus, boolean> = {
  COMPLETED: true,
  PAID_PENDING_DELIVERY: true,
  // Se cobró aunque no hubiera código: dejar el carrito lleno invita a pagar
  // dos veces lo mismo mientras llega el reembolso.
  PAID_AWAITING_REFUND: true,
  PENDING_PAYMENT: false,
  // Puede aprobarse tarde: la marca queda puesta por si eso pasa.
  PAYMENT_EXPIRED: false,
  FAILED: false,
  REFUNDED: false,
};

export function markCartOrdered(orderId: string): void {
  try {
    localStorage.setItem(KEY, orderId);
  } catch {}
}

/**
 * `true` si hay que vaciar el carrito ahora. Consume la marca, así que para
 * un mismo pedido devuelve `true` una sola vez.
 */
export function consumeOrderedCart(orderId: string, orderStatus: OrderStatus): boolean {
  if (!PAYMENT_APPROVED[orderStatus]) return false;
  try {
    if (localStorage.getItem(KEY) !== orderId) return false;
    localStorage.removeItem(KEY);
    return true;
  } catch {
    return false;
  }
}
