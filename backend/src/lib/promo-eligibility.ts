import { authenticateCustomer } from "./customer-auth"
import { withPooledClient } from "./db"

export const FIRST_ORDER_PROMO_CODES = new Set(["FIRST10"])

export const FIRST_ORDER_PROMO_ERROR_MESSAGE =
  "FIRST10 is only valid on your first order. You have already used this offer on a delivered order."

export function normalizePromoCode(code: unknown): string {
  return typeof code === "string" ? code.trim().toUpperCase() : ""
}

export function isFirstOrderPromoCode(code: unknown): boolean {
  return FIRST_ORDER_PROMO_CODES.has(normalizePromoCode(code))
}

export function extractFirstOrderPromoCodes(codes: unknown): string[] {
  if (!Array.isArray(codes)) return []
  return codes
    .map(normalizePromoCode)
    .filter((code) => FIRST_ORDER_PROMO_CODES.has(code))
}

/**
 * Check whether a customer (by customer_id or email) has at least one
 * non-canceled delivered order.
 */
export async function hasDeliveredOrder(identity: {
  customerId?: string | null
  email?: string | null
}): Promise<boolean> {
  const customerId = typeof identity.customerId === "string" ? identity.customerId.trim() : ""
  const email = typeof identity.email === "string" ? identity.email.trim().toLowerCase() : ""

  if (!customerId && !email) {
    return false
  }

  return withPooledClient(
    "promo_eligibility_lookup",
    async () => undefined,
    async (client) => {
      const conditions: string[] = []
      const params: string[] = []

      if (customerId) {
        params.push(customerId)
        conditions.push(`o.customer_id = $${params.length}`)
      }
      if (email) {
        params.push(email)
        conditions.push(`LOWER(o.email) = $${params.length}`)
      }

      const result = await client.query(
        `SELECT 1
         FROM "order" o
         LEFT JOIN order_fulfillment of ON of.order_id = o.id AND of.deleted_at IS NULL
         LEFT JOIN fulfillment f ON f.id = of.fulfillment_id AND f.deleted_at IS NULL
         WHERE (${conditions.join(" OR ")})
           AND o.deleted_at IS NULL
           AND o.canceled_at IS NULL
           AND COALESCE(LOWER(o.status::text), '') != 'canceled'
           AND (
             (o.metadata->'shipment'->>'status') = 'delivered'
             OR f.delivered_at IS NOT NULL
           )
         LIMIT 1`,
        params
      )

      return (result.rowCount ?? 0) > 0
    }
  )
}

export async function getCartPromoAndIdentity(cartId: string): Promise<{
  customerId: string | null
  email: string | null
  promoCodes: string[]
}> {
  if (!cartId) {
    return { customerId: null, email: null, promoCodes: [] }
  }

  return withPooledClient(
    "promo_cart_lookup",
    async () => undefined,
    async (client) => {
      const cartRes = await client.query<{ customer_id: string | null; email: string | null }>(
        `SELECT customer_id, email FROM cart WHERE id = $1 AND deleted_at IS NULL LIMIT 1`,
        [cartId]
      )
      const promoRes = await client.query<{ code: string }>(
        `SELECT p.code
         FROM cart_promotion cp
         JOIN promotion p ON p.id = cp.promotion_id
         WHERE cp.cart_id = $1
           AND cp.deleted_at IS NULL
           AND p.deleted_at IS NULL`,
        [cartId]
      )

      return {
        customerId: cartRes.rows[0]?.customer_id ?? null,
        email: cartRes.rows[0]?.email ?? null,
        promoCodes: promoRes.rows.map((r) => normalizePromoCode(r.code)).filter(Boolean),
      }
    }
  )
}

export async function validateFirstOrderPromoForRequest(input: {
  cartId?: string
  promoCodes?: unknown
  authHeader?: string
  emailOverride?: string | null
}): Promise<{ allowed: boolean; message?: string }> {
  const requestedFirstOrderCodes = extractFirstOrderPromoCodes(input.promoCodes)
  const cartInfo = input.cartId
    ? await getCartPromoAndIdentity(input.cartId)
    : { customerId: null, email: null, promoCodes: [] }

  const hasFirstOrderPromo =
    requestedFirstOrderCodes.length > 0 ||
    (input.promoCodes === undefined && cartInfo.promoCodes.some((c) => isFirstOrderPromoCode(c)))

  if (!hasFirstOrderPromo) {
    return { allowed: true }
  }

  const authCustomer = await authenticateCustomer(input.authHeader)
  const customerId = authCustomer?.customerId || cartInfo.customerId || null
  const email =
    (typeof input.emailOverride === "string" && input.emailOverride.trim()) ||
    authCustomer?.email ||
    cartInfo.email ||
    null

  const alreadyDelivered = await hasDeliveredOrder({ customerId, email })
  if (alreadyDelivered) {
    return {
      allowed: false,
      message: FIRST_ORDER_PROMO_ERROR_MESSAGE,
    }
  }

  return { allowed: true }
}

