## ENG-3216: classify load_browser_cookies "unavailable" results as config (2026-12-07)

Post-deploy, every load_browser_cookies failure (Dev-AW-LoopEvents, 12-03..12-06, 6/6 sampled) was the #4285 honest "Browser tools are not available in this session" result, still tagged failureType=bug. These are sessions with no cookie-capable browser, an environment gap; CONFIG_RE in backend/src/utils/toolFailureType.ts now matches both unavailable wordings. Real injection errors stay bug.
