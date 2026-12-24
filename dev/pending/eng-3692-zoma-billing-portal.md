## ENG-3692: Stripe's portal can open for a Zoma plan (2026-12-24)

`POST /api/stripe/create-customer-portal-session` with `{"plan": "zoma"}` opens the Stripe customer that holds the signed-in user's Zoma plan. Without a plan it answers 404 and never opens another customer. Requests without that field work as before. The button on Settings > Subscription follows separately.
