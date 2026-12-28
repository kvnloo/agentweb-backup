/** ENG-3953: Meta takes an ad set for link clicks or landing page views in a leads campaign; our own table refused both. */
import { applyMetaAdSetCreateRules } from '../services/agentMode/metaAdSetCreateRules';

const create = (optimization_goal: string, objective = 'OUTCOME_LEADS') => applyMetaAdSetCreateRules({
  name: 'Ad set', optimization_goal, billing_event: 'IMPRESSIONS', daily_budget: 20, targeting: { geo_locations: { countries: ['US'] } },
  ...(optimization_goal === 'OFFSITE_CONVERSIONS' && { promoted_object: { pixel_id: '5', custom_event_type: 'LEAD' } }),
}, { id: 'c1', objective });

it.each(['OFFSITE_CONVERSIONS', 'LINK_CLICKS', 'LANDING_PAGE_VIEWS'])('a leads campaign takes an ad set for %s', (goal) => {
  expect(create(goal)).toEqual({ campaignHasBudget: false, sendBidStrategy: true, strategy: 'LOWEST_COST_WITHOUT_CAP' });
});

it.each(['REACH', 'IMPRESSIONS', 'THRUPLAY', 'POST_ENGAGEMENT', 'APP_INSTALLS', 'VALUE'])('a leads campaign still refuses %s, and names what it takes', (goal) => {
  expect(() => create(goal)).toThrow(`Optimization goal "${goal}" is not compatible with campaign objective "OUTCOME_LEADS". Allowed: OFFSITE_CONVERSIONS, LINK_CLICKS, LANDING_PAGE_VIEWS`);
});

it('a sales campaign still refuses link clicks', () => {
  expect(() => create('LINK_CLICKS', 'OUTCOME_SALES')).toThrow('Allowed: OFFSITE_CONVERSIONS, VALUE');
});
