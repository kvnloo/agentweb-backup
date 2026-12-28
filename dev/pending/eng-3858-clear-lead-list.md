## ENG-3858: set_landing_page_lead_list refuses to clear the list beside an unknown input (2026-12-27)

`lead_list_id: null` (or empty text) together with an input the tool doesn't have, such as `list_id: "l1"`, is refused and names that input. It used to remove the lead list from the live page. ENG-3852 had added the check only for a missing `lead_list_id` or one of the wrong type.
