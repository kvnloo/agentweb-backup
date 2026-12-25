## ENG-3750: One running Performance Max campaign no longer fails the Google serving check for the whole account (2026-12-25)

The serving check (`mode: serving_chain`) looks at the ads of Search campaigns only. In Zoma, one running campaign of another type made the answer for the account a failure, also when a Search campaign was serving. Zoma now answers with the state of the checked campaigns and lists the others in `not_checked` as unknown. It stays a failure when nothing could be checked, or when a campaign couldn't be checked for another reason. Emma's answer is unchanged.
