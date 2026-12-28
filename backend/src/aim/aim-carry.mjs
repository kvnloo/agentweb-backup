// Carries a sign-up code from the address bar to a cookie, so the sign-up can find it later with codeFrom(), and notes the
// AI product a visit came from, so the sign-up can say so with fromOf().
// It is a plain browser script: put it on your pages as <script src="/aim-carry.js"></script>. On a page whose
// address has ?aim_code=..., it keeps the code in a first-party cookie for 30 days and takes it out of the address. On a
// page reached from an AI product (the link's referrer, or its utm_source), it keeps that product's name, such as
// "chatgpt", in the first-party cookie aim_from for 30 days: the name only, nothing about the person.
// It sends nothing anywhere, reads no cookie, and never stops the page: any error is ignored.
// Under Node (the test and the install tool) there is no page, so it does nothing.
(function aimCarry(g) {
  try {
    if (!g || typeof g.document === 'undefined' || !g.location || typeof g.URL !== 'function') return;
    const url = new g.URL(g.location.href);
    const secure = g.location.protocol === 'https:' ? '; Secure' : '';
    // the same list as AI_SOURCES in index.mjs
    const sites = [['chat.openai.com', 'chatgpt'], ['chatgpt.com', 'chatgpt'], ['claude.ai', 'claude'], ['perplexity.ai', 'perplexity'],
      ['gemini.google.com', 'gemini'], ['copilot.microsoft.com', 'copilot'], ['chat.mistral.ai', 'mistral'], ['meta.ai', 'meta'],
      ['chat.deepseek.com', 'deepseek'], ['grok.com', 'grok']];
    const named = (v) => {
      const h = String(v || '').trim().toLowerCase().replace(/^www\./, '');
      // a bare "meta" tags Facebook and Instagram ads: only the site meta.ai counts for Meta AI
      const hit = sites.find(([site, name]) => (h === name && name !== 'meta') || h === site || h.endsWith(`.${site}`));
      return hit ? hit[1] : null;
    };
    let from = null;
    try { from = g.document.referrer ? named(new g.URL(g.document.referrer).hostname) : null; } catch { from = null; }
    from = from || named(url.searchParams.get('utm_source'));
    if (from) g.document.cookie = `aim_from=${from}; Max-Age=2592000; Path=/; SameSite=Lax${secure}`;
    const code = (url.searchParams.get('aim_code') || '').trim();
    if (!code) return;
    if (/^aim1\.[a-z]\.[0-9a-f]{16}\.[0-9a-z]{1,10}\.[0-9a-f]{24}$/.test(code)) {
      g.document.cookie = `aim_code=${code}; Max-Age=2592000; Path=/; SameSite=Lax${secure}`;
    }
    url.searchParams.delete('aim_code');
    if (g.history && typeof g.history.replaceState === 'function') g.history.replaceState(g.history.state, '', url.toString());
  } catch { /* never break the page */ }
}(typeof globalThis !== 'undefined' ? globalThis : undefined));
