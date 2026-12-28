## ENG-3954: billing-summary returns an organization member's own Zoma plan (2026-12-28)

`GET /api/stripe/billing-summary` answered members billed through the owner before it looked for a Zoma plan. It now returns the member's own `zomaPlan`, and still no card. A member's request can now answer 503 when Stripe can't be read.
