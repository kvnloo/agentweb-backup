import { META_GOAL_BID_STRATEGY_MAP, META_GOAL_BILLING_MAP, META_OBJ_GOAL_MAP } from '../../utils/metaConstants';

/** The kinds of place Meta takes as an ad set's only location. The create and the update check both use this list (ENG-3952). */
export const META_AD_SET_LOCATION_KINDS = ['countries', 'country_groups', 'regions', 'cities', 'zips', 'geo_markets', 'custom_locations', 'places', 'neighborhoods', 'subcities', 'medium_geo_areas'];

/**
 * ENG-3950: the rules a new Meta ad set must pass, taken as they were from createMetaAdsAdSet. The create runs them, and Zoma runs
 * them before its preview, so nobody approves an ad set that the create then refuses.
 *
 * Throws the refusal. Changes `args` to what is sent (budget dropped under a campaign budget, default pacing and start), so a caller
 * that only checks passes a copy. `campaign` is the one Meta returned.
 */
export function applyMetaAdSetCreateRules(args: any, campaign: any): { campaignHasBudget: boolean; sendBidStrategy: boolean; strategy: string } {
  // ENG-842: dayparting (adset_schedule / pacing_type). Meta requires a LIFETIME budget for scheduled delivery: an ad set with a
  // daily budget (or none) ignores the schedule and runs 24/7, the Open Future Forum failure (#2244/ENG-838). An explicit
  // pacing_type always wins over the default.
  const requestsDaypartingSchedule = args.adset_schedule !== undefined || args.pacing_type !== undefined;
  if (requestsDaypartingSchedule && args.adset_schedule !== undefined && args.pacing_type === undefined) {
    args.pacing_type = ['day_parting'];
  }

  // ENG-3953: the campaign's own objective decides. The caller's only counts for a campaign whose objective the table doesn't list
  // (an old objective, or none returned); otherwise claiming another one would let through a goal this campaign can't take.
  const objective = META_OBJ_GOAL_MAP[campaign.objective] ? campaign.objective : args.campaign_objective || campaign.objective;
  const campaignHasBudget = !!(campaign.daily_budget || campaign.lifetime_budget);

  // ENG-842 dayparting gate (CodeRabbit finding on #2755):
  // validate against the EFFECTIVE budget source — the campaign's own
  // budget under CBO, otherwise the ad set's own args — not the raw args,
  // which are meaningless under CBO once stripped below.
  if (requestsDaypartingSchedule) {
    const effectiveLifetimeBudget = campaignHasBudget ? campaign.lifetime_budget : args.lifetime_budget;
    const effectiveDailyBudget = campaignHasBudget ? campaign.daily_budget : args.daily_budget;
    if (effectiveDailyBudget !== undefined || effectiveLifetimeBudget === undefined) {
      throw new Error(
        `Dayparting (adset_schedule/pacing_type) requires a lifetime_budget, not a daily_budget. ` +
        `Meta ignores the schedule on a daily-budget ad set (or campaign, under Advantage Campaign ` +
        `Budget) and delivers 24/7 against a schedule nobody chose. Provide lifetime_budget (and ` +
        `end_time) instead — for a CBO campaign this means the CAMPAIGN's budget must be a lifetime ` +
        `budget. Tracked as ENG-842.`
      );
    }
    if (!args.end_time) {
      throw new Error(
        `end_time is required when using adset_schedule with a lifetime_budget. Tracked as ENG-842.`
      );
    }
  }

  // 1. Budget Validation — depends on whether campaign has ACB/CBO
  const dailyBudget = args.daily_budget;
  const lifetimeBudget = args.lifetime_budget;

  if (campaignHasBudget) {
    // Campaign has Advantage Campaign Budget (CBO) — ad set must NOT have its own budget
    if (dailyBudget !== undefined || lifetimeBudget !== undefined) {
      console.log(`[MetaAdSet] Campaign ${args.campaign_id} has Advantage Campaign Budget enabled (campaign budget: daily=${campaign.daily_budget}, lifetime=${campaign.lifetime_budget}). Stripping ad set budget to avoid conflict.`);
    }
    // Strip budget fields — CBO campaigns manage budget at campaign level
    delete args.daily_budget;
    delete args.lifetime_budget;
  } else {
    // No CBO — ad set must have its own budget
    if (dailyBudget !== undefined && lifetimeBudget !== undefined) {
      throw new Error('Exactly one of daily_budget or lifetime_budget must be provided, not both.');
    }
    if (dailyBudget === undefined && lifetimeBudget === undefined) {
      throw new Error('Either daily_budget or lifetime_budget must be provided (campaign does not have Advantage Campaign Budget).');
    }

    const budget = dailyBudget ?? lifetimeBudget;
    if (budget < 1.00) {
      throw new Error('Minimum budget must be at least $1.00 USD.');
    }

    // Hallucination Guard
    if (dailyBudget > 5000) throw new Error('Daily budget exceeds safety limit of $5,000.');
    if (lifetimeBudget > 50000) throw new Error('Lifetime budget exceeds safety limit of $50,000.');
  }

  // 2. Schedule Enforcement
  if (lifetimeBudget !== undefined && !campaignHasBudget && !args.end_time) {
    throw new Error('end_time is required when using a lifetime_budget.');
  }

  const startTime = args.start_time ? new Date(args.start_time) : new Date();
  const endTime = args.end_time ? new Date(args.end_time) : null;

  if (endTime) {
    if (startTime >= endTime) {
      throw new Error('start_time must be strictly before end_time.');
    }

    // 24h Duration Enforcement for Lifetime Budget
    if (lifetimeBudget !== undefined && !campaignHasBudget) {
      const durationHrs = (endTime.getTime() - startTime.getTime()) / (1000 * 60 * 60);
      if (durationHrs < 24) {
        throw new Error('Lifetime budget campaigns must have a duration of at least 24 hours.');
      }
    }
  }

  // ENG-3956: with a daily budget, on the ad set or on its campaign, Meta counts 24 hours from now or from a later start (100/1487793).
  // Meta reads a time without an offset in the ad account's time zone, `new Date` in the server's: then Meta decides.
  const hasOffset = (time: unknown) => /T.*(Z|[+-]\d{2}:?\d{2})$/i.test(String(time));
  if (endTime && hasOffset(args.end_time) && (!args.start_time || hasOffset(args.start_time))
    && Number(campaignHasBudget ? campaign.daily_budget : dailyBudget) > 0
    && endTime.getTime() - Math.max(startTime.getTime(), Date.now()) < 24 * 60 * 60 * 1000) {
    throw new Error('An ad set with a daily budget must run for at least 24 hours, counted from now or from a later start_time.');
  }

  // Auto-set start_time for ACTIVE status if missing
  if (args.status === 'ACTIVE' && !args.start_time) {
    args.start_time = new Date().toISOString();
  }

  // 3. Campaign Objective & Goal/Billing Compatibility
  const allowedGoals = META_OBJ_GOAL_MAP[objective];
  if (!allowedGoals || !allowedGoals.includes(args.optimization_goal)) {
    throw new Error(`Optimization goal "${args.optimization_goal}" is not compatible with campaign objective "${objective}". Allowed: ${allowedGoals?.join(', ') || 'none'}`);
  }

  // ENG-3956: 100/1815430. Which pixel and event is the caller's choice, so it is asked for, not filled in.
  if (args.optimization_goal === 'OFFSITE_CONVERSIONS' && !Object.keys(args.promoted_object ?? {}).length) {
    throw new Error('optimization_goal "OFFSITE_CONVERSIONS" needs a promoted_object, for example {"pixel_id": "...", "custom_event_type": "LEAD"}.');
  }

  const allowedBilling = META_GOAL_BILLING_MAP[args.optimization_goal];
  if (!allowedBilling || !allowedBilling.includes(args.billing_event)) {
    throw new Error(`Billing event "${args.billing_event}" is not compatible with optimization goal "${args.optimization_goal}". Allowed: ${allowedBilling?.join(', ') || 'none'}`);
  }

  // 4. Bidding Strategy rules
  // Under Advantage Campaign Budget (CBO) the bid strategy lives on the CAMPAIGN (ENG-2364 sets
  // it there) and the ad set inherits it. Injecting our own default on the ad set sent a second,
  // possibly conflicting strategy that Meta answers with a bare "Invalid parameter" at create
  // time — after a preview that never calls Meta looked fine. So under CBO the ad set only
  // carries a bid_strategy the caller explicitly chose; validation uses the effective one.
  const sendBidStrategy = !campaignHasBudget || args.bid_strategy !== undefined;
  const strategy = args.bid_strategy || (campaignHasBudget && campaign.bid_strategy) || 'LOWEST_COST_WITHOUT_CAP';
  if (strategy === 'LOWEST_COST_WITH_MIN_ROAS') {
    throw new Error('ROAS bidding (LOWEST_COST_WITH_MIN_ROAS) is not yet supported.');
  }

  // ENG-3956: Meta takes a cost cap only when billed by impressions (100/2446167, validate_only on 2026-12-28).
  // Only for a cap set on this ad set: whether Meta says the same for a cap inherited from the campaign was not tested.
  if (args.bid_strategy === 'COST_CAP' && args.billing_event !== 'IMPRESSIONS') {
    throw new Error(`Meta takes COST_CAP only with billing_event "IMPRESSIONS", not "${args.billing_event}".`);
  }

  // Validate bid strategy compatibility with optimization goal
  const allowedStrategies = META_GOAL_BID_STRATEGY_MAP[args.optimization_goal];
  if (allowedStrategies && !allowedStrategies.includes(strategy)) {
    throw new Error(`Bid strategy "${strategy}" is not compatible with optimization goal "${args.optimization_goal}". Allowed: ${allowedStrategies.join(', ')}`);
  }

  if (strategy === 'LOWEST_COST_WITHOUT_CAP' && args.bid_amount !== undefined) {
    throw new Error('bid_amount must not be provided for LOWEST_COST_WITHOUT_CAP strategy.');
  }
  // A cap inherited from a CBO campaign carries its own bid on the campaign; only a cap the
  // caller set on this ad set needs an ad-set bid_amount.
  if ((args.bid_strategy === 'LOWEST_COST_WITH_BID_CAP' || args.bid_strategy === 'COST_CAP') && args.bid_amount === undefined) {
    throw new Error(`bid_amount is required for ${args.bid_strategy} strategy.`);
  }

  // Bid amount min/max guard
  if (args.bid_amount !== undefined) {
    if (args.bid_amount < 0.01) {
      throw new Error('bid_amount must be at least $0.01.');
    }
    if (args.bid_amount > 1000) {
      throw new Error('bid_amount exceeds safety limit of $1,000.');
    }
  }

  // 5. Targeting Guardrails
  if (!args.targeting || typeof args.targeting !== 'object') {
    throw new Error('Targeting object is required.');
  }
  if (!args.targeting.geo_locations || Object.keys(args.targeting.geo_locations).length === 0) {
    throw new Error('targeting.geo_locations is required and cannot be empty.');
  }
  const geo = args.targeting.geo_locations;
  // Validate geo arrays are non-empty (e.g. countries: [] is invalid)
  const geoFields = ['countries', 'regions', 'cities', 'zips'] as const;
  for (const field of geoFields) {
    if (geo[field] && Array.isArray(geo[field]) && geo[field].length === 0) {
      throw new Error(`targeting.geo_locations.${field} cannot be an empty array. Either provide values or omit the field.`);
    }
  }

  if (!META_AD_SET_LOCATION_KINDS.some((kind) => (Array.isArray(geo[kind]) ? geo[kind].length > 0 : geo[kind]))) {
    throw new Error('targeting.geo_locations must contain at least one of: countries, regions, cities, or zips.');
  }

  // Age validation
  if (args.targeting.age_min !== undefined && args.targeting.age_min < 18) {
    throw new Error('targeting.age_min must be at least 18.');
  }
  if (args.targeting.age_max !== undefined && args.targeting.age_max > 65) {
    throw new Error('targeting.age_max must be at most 65.');
  }
  if (args.targeting.age_min !== undefined && args.targeting.age_max !== undefined) {
    if (args.targeting.age_min > args.targeting.age_max) {
      throw new Error(`targeting.age_min (${args.targeting.age_min}) cannot be greater than age_max (${args.targeting.age_max}).`);
    }
  }

  return { campaignHasBudget, sendBidStrategy, strategy };
}

/**
 * ENG-3956: in a lowest cost campaign with its own budget, Meta takes only ad sets with the same optimization goal (100/1885760).
 * Returns the goal the campaign's ad sets already use when `goal` is another one. Ad sets with different goals, an incomplete list
 * or none at all return undefined: then Meta decides.
 */
export function metaGoalInUse(goal: unknown, listed: { adSets?: any[]; complete?: boolean } | null | undefined): string | undefined {
  if (!Array.isArray(listed?.adSets) || !listed.complete) return undefined;
  const goals = new Set(listed.adSets.map((adSet) => adSet?.optimization_goal));
  const [inUse] = goals;
  return goals.size === 1 && typeof inUse === 'string' && inUse && inUse !== goal ? inUse : undefined;
}
