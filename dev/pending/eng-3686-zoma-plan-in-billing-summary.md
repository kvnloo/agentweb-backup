## ENG-3686: billing-summary reports the Zoma plan (2026-12-24)

`GET /api/stripe/billing-summary` adds `zomaPlan` (status, monthly price, end of the trial or period, cancelled or not) for a user who holds a Zoma plan. Without a plan the answer is unchanged. A Stripe error stays a 503. Settings > Subscription in the customer portal needs this to stop showing "Free" to those users; the page changes in its own PR.
