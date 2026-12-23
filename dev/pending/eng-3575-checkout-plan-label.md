## ENG-3575: Stripe checkout reads the price's plan label (2026-12-23)

`checkout.session.completed` now sets the plan from `metadata.plan` on the price or its product, through the same `resolveSubscriptionTypeForPrice` that subscription updates use (ENG-2724). Before, only the Starter and Pro price ids were known, so a new customer on a Max or custom price kept their old plan when `customer.subscription.created` arrived before the account was linked.

The account is linked first and the plan is written second. If the product lookup fails, the webhook answers 500 and Stripe sends it again. The label is required: a price without a valid one leaves the plan as it is and logs the price and customer ids. Labels match tier names in any case. If the plan settings cannot be read, the webhook also answers 500; if the product was deleted in Stripe, it answers 200 and the plan stays as it is. Subscription updates follow the same rules.
