import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { consumeOrderedCart, markCartOrdered } from "@/lib/ordered-cart";
import type { OrderStatus } from "@/server/services/checkout-service";

/**
 * Regresión de un error real: después de un pedido pagado y entregado, el
 * carrito seguía mostrando los productos ya comprados. La regla se prueba
 * sin DOM (el setup corre en Node): `PaymentResultReal` solo llama a
 * `clear()` cuando `consumeOrderedCart` devuelve `true`.
 */

const ORDER_A = "11111111-1111-4111-8111-111111111111";
const ORDER_B = "22222222-2222-4222-8222-222222222222";

function fakeStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
  };
}

beforeEach(() => {
  vi.stubGlobal("localStorage", fakeStorage());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("consumeOrderedCart — cuándo se vacía el carrito", () => {
  it.each<OrderStatus>(["COMPLETED", "PAID_PENDING_DELIVERY", "PAID_AWAITING_REFUND"])(
    "%s: el pago se aprobó, se vacía",
    (status) => {
      markCartOrdered(ORDER_A);
      expect(consumeOrderedCart(ORDER_A, status)).toBe(true);
    },
  );

  it.each<OrderStatus>(["PENDING_PAYMENT", "PAYMENT_EXPIRED", "FAILED", "REFUNDED"])(
    "%s: se conserva, y si después se aprueba todavía se vacía",
    (status) => {
      markCartOrdered(ORDER_A);
      expect(consumeOrderedCart(ORDER_A, status)).toBe(false);
      expect(consumeOrderedCart(ORDER_A, "COMPLETED")).toBe(true);
    },
  );

  it("recargar o reabrir el resultado del mismo pedido no vuelve a vaciar", () => {
    markCartOrdered(ORDER_A);
    expect(consumeOrderedCart(ORDER_A, "PAID_PENDING_DELIVERY")).toBe(true);
    expect(consumeOrderedCart(ORDER_A, "COMPLETED")).toBe(false);
  });

  it("un pedido pagado antes de que existiera la marca no toca el carrito", () => {
    expect(consumeOrderedCart(ORDER_A, "COMPLETED")).toBe(false);
  });

  it("abrir un pedido viejo no consume la marca del pedido en curso", () => {
    markCartOrdered(ORDER_A);
    markCartOrdered(ORDER_B);
    expect(consumeOrderedCart(ORDER_A, "COMPLETED")).toBe(false);
    expect(consumeOrderedCart(ORDER_B, "COMPLETED")).toBe(true);
  });

  it("sin localStorage disponible no lanza ni vacía", () => {
    const blocked = () => {
      throw new Error("SecurityError");
    };
    vi.stubGlobal("localStorage", { getItem: blocked, setItem: blocked, removeItem: blocked });
    expect(() => markCartOrdered(ORDER_A)).not.toThrow();
    expect(consumeOrderedCart(ORDER_A, "COMPLETED")).toBe(false);
  });
});
