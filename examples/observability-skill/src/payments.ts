/**
 * Stands in for a payment provider's client so the examples can show each
 * outcome: a charge, a decline, and a timeout.
 */

export class CardDeclinedError extends Error {
  override name = "CardDeclinedError";
}

export interface Order {
  id: string;
  total: number;
  paymentMethod: string;
  currency: string;
}

/** Charges the card token. "tok_declined" declines; "tok_timeout" times out. */
export async function chargeCard(token: string, total: number): Promise<Order> {
  if (token === "tok_declined") {
    throw new CardDeclinedError("Card declined: insufficient funds");
  }
  if (token === "tok_timeout") {
    throw new Error("Timed out after 5000 ms");
  }
  return { id: crypto.randomUUID(), total, paymentMethod: "card", currency: "USD" };
}
