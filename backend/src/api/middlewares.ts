import { defineMiddlewares, authenticate } from "@medusajs/medusa"
import { rateLimit } from "express-rate-limit"
import fs from "fs"
import path from "path"
import { getSaleUnitPrice } from "../lib/sale-pricing"
import { validateFirstOrderPromoForRequest } from "../lib/promo-eligibility"

// ---------------------------------------------------------------------------
// Rate limiters for auth/OTP endpoints
// ---------------------------------------------------------------------------

const otpSendLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many requests. Please wait 15 minutes before trying again." },
  keyGenerator: (req) => req.ip ?? "unknown",
})

const otpVerifyLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "Too many verification attempts. Please wait 15 minutes." },
  keyGenerator: (req) => req.ip ?? "unknown",
})

export default defineMiddlewares({
  routes: [
    // ---------------------------------------------------------------------------
    // Server-side sale price injection — sets unit_price at add-to-cart time
    // using direct SQL so the Medusa cart line item stores the correct discounted
    // price. This ensures the order (created from the cart) records the sale price.
    // ---------------------------------------------------------------------------
    {
      matcher: "/store/carts/:cartId/line-items",
      method: "POST",
      middlewares: [
        async (req: any, _res: any, next: () => void) => {
          try {
            const variantId = req.body?.variant_id
            if (variantId) {
              const salePrice = await getSaleUnitPrice(String(variantId))
              if (salePrice !== null) {
                req.body.unit_price = salePrice
              }
            }
          } catch {
            // Never block the cart on sale-pricing errors
          }
          next()
        },
      ],
    },

    // ---------------------------------------------------------------------------
    // First-order coupon guard (FIRST10): block applying or completing with FIRST10
    // if the customer/email already has at least one delivered order.
    // ---------------------------------------------------------------------------
    {
      matcher: "/store/carts/:id/promotions",
      method: "POST",
      middlewares: [
        async (req: any, res: any, next: () => void) => {
          try {
            const emailHeader = req.headers?.["x-customer-email"]
            const result = await validateFirstOrderPromoForRequest({
              cartId: req.params?.id || req.params?.cartId,
              promoCodes: req.body?.promo_codes,
              authHeader: req.headers?.authorization,
              emailOverride: typeof emailHeader === "string" ? emailHeader : null,
            })
            if (!result.allowed) {
              res.status(400).json({ message: result.message })
              return
            }
          } catch (err) {
            console.error("[promo-eligibility] Failed to validate promo eligibility:", err)
          }
          next()
        },
      ],
    },
    {
      matcher: "/store/carts/:id/complete",
      method: "POST",
      middlewares: [
        async (req: any, res: any, next: () => void) => {
          try {
            const result = await validateFirstOrderPromoForRequest({
              cartId: req.params?.id || req.params?.cartId,
              authHeader: req.headers?.authorization,
            })
            if (!result.allowed) {
              res.status(400).json({ message: result.message })
              return
            }
          } catch (err) {
            console.error("[promo-eligibility] Failed to validate cart completion:", err)
          }
          next()
        },
      ],
    },

    // Preserve raw body for Razorpay webhook signature verification
    {
      matcher: "/store/payments/razorpay/webhook",
      method: "POST",
      bodyParser: { preserveRawBody: true },
    },

    // Admin upload size cap
    {
      matcher: "/admin/uploads",
      method: "POST",
      bodyParser: { sizeLimit: 2 * 1024 * 1024 },
    },

    // ---------------------------------------------------------------------------
    // Rate limiting on auth / OTP endpoints
    // ---------------------------------------------------------------------------
    {
      matcher: "/store/auth/forgot-password",
      method: "POST",
      middlewares: [otpSendLimiter],
    },
    {
      matcher: "/auth/customer/verify/request",
      method: "POST",
      middlewares: [otpSendLimiter],
    },
    {
      matcher: "/auth/customer/verify/confirm",
      method: "POST",
      middlewares: [otpVerifyLimiter],
    },
    {
      matcher: "/store/auth/otp",
      method: "POST",
      middlewares: [otpSendLimiter],
    },
    {
      matcher: "/store/auth/otp/verify",
      method: "POST",
      middlewares: [otpVerifyLimiter],
    },
    {
      matcher: "/store/auth/phone-login",
      method: "POST",
      middlewares: [otpSendLimiter],
    },

    // ---------------------------------------------------------------------------
    // Protect custom admin routes with Medusa admin authentication
    // (Medusa does not automatically guard custom /admin/* routes)
    // ---------------------------------------------------------------------------
    {
      matcher: "/admin/customer-order-requests*",
      middlewares: [authenticate("user", ["session", "bearer"])],
    },
    {
      matcher: "/admin/store/sales*",
      middlewares: [authenticate("user", ["session", "bearer"])],
    },
    {
      matcher: "/admin/payments/razorpay*",
      middlewares: [authenticate("user", ["session", "bearer"])],
    },
    // ---------------------------------------------------------------------------
    // Serve uploaded files (with path traversal prevention)
    // ---------------------------------------------------------------------------
    {
      matcher: "/uploads/*",
      middlewares: [
        (req, res, next) => {
          const urlPath = req.originalUrl.split("?")[0]
          const filename = urlPath.replace(/^\/uploads\//, "").replace(/^\/+/, "")
          const filePath = path.resolve("/app/uploads", filename)

          // Prevent path traversal — resolved path must stay inside /app/uploads
          if (!filePath.startsWith("/app/uploads/")) {
            res.status(400).end()
            return
          }

          if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
            res.sendFile(filePath)
          } else {
            next()
          }
        },
      ],
    },
  ],
})
