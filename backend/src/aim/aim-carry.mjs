// Carries a sign-up code from the address bar to a cookie, so the sign-up can find it later with codeFrom().
// It is a plain browser script: put it on your pages as <script src="/aim-carry.js"></script>. On a page whose
// address has ?aim_code=..., it keeps the code in a first-party cookie for 30 days and takes it out of the address.
// It sends nothing anywhere, reads no other cookie, and never stops the page: any error is ignored.
// Under Node (the test and the install tool) there is no page, so it does nothing.
(function aimCarry(g) {
  try {
    if (!g || typeof g.document === 'undefined' || !g.location || typeof g.URL !== 'function') return;
    const url = new g.URL(g.location.href);
    const code = (url.searchParams.get('aim_code') || '').trim();
    if (!code) return;
    if (/^aim1\.[a-z]\.[0-9a-f]{16}\.[0-9a-z]{1,10}\.[0-9a-f]{24}$/.test(code)) {
      const secure = g.location.protocol === 'https:' ? '; Secure' : '';
      g.document.cookie = `aim_code=${code}; Max-Age=2592000; Path=/; SameSite=Lax${secure}`;
    }
    url.searchParams.delete('aim_code');
    if (g.history && typeof g.history.replaceState === 'function') g.history.replaceState(g.history.state, '', url.toString());
  } catch { /* never break the page */ }
}(typeof globalThis !== 'undefined' ? globalThis : undefined));
