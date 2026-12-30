/**
 * In-memory order store of the reference API server (P1-47), shared by the REST routes and the
 * GraphQL endpoint.
 */

/** Order states. `pending` becomes `paid` when paid, or by itself on its third read. */
export type OrderState = 'pending' | 'paid' | 'cancelled';

/** An order as the REST API returns it. */
export interface Order {
  id: string;
  sku: string;
  qty: number;
  state: OrderState;
  /** ISO 8601 creation time. */
  createdAt: string;
}

/** What creating or replacing an order takes. */
export interface OrderInput {
  sku: string;
  qty: number;
}

/** A problem with order input; `field` names the property. */
export class OrderInputError extends Error {
  readonly field: string;
  constructor(field: string, message: string) {
    super(message);
    this.name = 'OrderInputError';
    this.field = field;
  }
}

/** A change refused because of the order's state. */
export class OrderStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OrderStateError';
  }
}

/** Reads after which a pending order is paid by itself (an asynchronous payment, simulated). */
export const AUTO_PAY_AFTER_READS = 3;

const SKU = /^[A-Z0-9][A-Z0-9-]{0,31}$/;

/**
 * Checks order input. With `partial`, missing properties are allowed (PATCH).
 *
 * @throws OrderInputError
 */
export function checkOrderInput(value: unknown, partial: boolean): Partial<OrderInput> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new OrderInputError('', 'The body must be a JSON object with `sku` and `qty`.');
  }
  const input = value as Record<string, unknown>;
  for (const key of Object.keys(input)) {
    if (key !== 'sku' && key !== 'qty') {
      throw new OrderInputError(
        key,
        `Unknown property \`${key}\`; an order has \`sku\` and \`qty\`.`,
      );
    }
  }
  const out: Partial<OrderInput> = {};
  if (input.sku !== undefined || !partial) {
    if (typeof input.sku !== 'string' || !SKU.test(input.sku)) {
      throw new OrderInputError(
        'sku',
        '`sku` must be 1 to 32 upper-case letters, digits or dashes, for example "TSHIRT-M".',
      );
    }
    out.sku = input.sku;
  }
  if (input.qty !== undefined || !partial) {
    if (
      typeof input.qty !== 'number' ||
      !Number.isInteger(input.qty) ||
      input.qty < 1 ||
      input.qty > 100
    ) {
      throw new OrderInputError('qty', '`qty` must be an integer from 1 to 100.');
    }
    out.qty = input.qty;
  }
  return out;
}

interface StoredOrder {
  order: Order;
  reads: number;
}

/** The order store. */
export class OrderStore {
  #orders = new Map<string, StoredOrder>();
  #byIdempotencyKey = new Map<string, string>();
  #next = 1;
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  /** Drops every order and resets ids to `1`. */
  reset(): void {
    this.#orders.clear();
    this.#byIdempotencyKey.clear();
    this.#next = 1;
  }

  /**
   * Creates a pending order. With an `idempotencyKey` seen before, returns that order and
   * `created: false` instead.
   */
  create(input: OrderInput, idempotencyKey?: string): { order: Order; created: boolean } {
    if (idempotencyKey !== undefined) {
      const known = this.#byIdempotencyKey.get(idempotencyKey);
      const stored = known === undefined ? undefined : this.#orders.get(known);
      if (stored !== undefined) return { order: { ...stored.order }, created: false };
    }
    const id = String(this.#next++);
    const order: Order = {
      id,
      sku: input.sku,
      qty: input.qty,
      state: 'pending',
      createdAt: new Date(this.#now()).toISOString(),
    };
    this.#orders.set(id, { order, reads: 0 });
    if (idempotencyKey !== undefined) this.#byIdempotencyKey.set(idempotencyKey, id);
    return { order: { ...order }, created: true };
  }

  /**
   * Reads an order. Each read counts: a pending order is paid on its
   * {@link AUTO_PAY_AFTER_READS}th read, so a retrying assertion can wait for `paid`.
   */
  read(id: string): Order | undefined {
    const stored = this.#orders.get(id);
    if (stored === undefined) return undefined;
    stored.reads++;
    if (stored.order.state === 'pending' && stored.reads >= AUTO_PAY_AFTER_READS) {
      stored.order.state = 'paid';
    }
    return { ...stored.order };
  }

  /** Orders in creation order, optionally filtered by state; does not count as reads. */
  list(state?: OrderState, limit?: number): Order[] {
    const out: Order[] = [];
    for (const { order } of this.#orders.values()) {
      if (state !== undefined && order.state !== state) continue;
      out.push({ ...order });
      if (limit !== undefined && out.length >= limit) break;
    }
    return out;
  }

  /**
   * Changes a pending order.
   *
   * @throws OrderStateError when the order is not pending.
   */
  update(id: string, change: Partial<OrderInput>): Order | undefined {
    const stored = this.#orders.get(id);
    if (stored === undefined) return undefined;
    if (stored.order.state !== 'pending') {
      throw new OrderStateError(
        `Order ${id} is ${stored.order.state}; only pending orders change.`,
      );
    }
    Object.assign(stored.order, change);
    return { ...stored.order };
  }

  /**
   * Pays a pending order (paying a paid order again is a no-op).
   *
   * @throws OrderStateError when the order is cancelled.
   */
  pay(id: string): Order | undefined {
    const stored = this.#orders.get(id);
    if (stored === undefined) return undefined;
    if (stored.order.state === 'cancelled') {
      throw new OrderStateError(`Order ${id} is cancelled and cannot be paid.`);
    }
    stored.order.state = 'paid';
    return { ...stored.order };
  }

  /**
   * Cancels a pending order (cancelling a cancelled order again is a no-op).
   *
   * @throws OrderStateError when the order is paid.
   */
  cancel(id: string): Order | undefined {
    const stored = this.#orders.get(id);
    if (stored === undefined) return undefined;
    if (stored.order.state === 'paid') {
      throw new OrderStateError(`Order ${id} is paid and cannot be cancelled.`);
    }
    stored.order.state = 'cancelled';
    return { ...stored.order };
  }

  /** Deletes an order; `false` when there is none. */
  delete(id: string): boolean {
    return this.#orders.delete(id);
  }
}
