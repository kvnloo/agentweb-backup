/**
 * ENG-3234: the zomamcp.com look for Zoma's emails and browser pages. The colours, type and mark
 * are copied from AgentWebPro/lp-zoma (app/landing.ts). Only Zoma surfaces use this.
 */

export const ZOMA_COLORS = {
  night: '#070b0e',
  card: '#0e151a',
  fg: '#f3f2ee',
  fgSoft: '#aab3b9',
  fgFaint: '#76838b',
  sand: '#d9b89a',
  sandLight: '#f2deca',
  sandDark: '#8b6748',
  paper: '#efece6',
  ink: '#182026',
  inkSoft: '#4d5961',
  cta: '#e4c5a8',
  ctaInk: '#16191b',
  // Report figures: tiles, platform accents and up/down tones from the same warm palette.
  tile: '#f5f2ed',
  rule: '#ddd5c9',
  slate: '#3a505c',
  bronzeLight: '#b08d70',
  good: '#2f7a47',
  bad: '#a8432b',
} as const;

const C = ZOMA_COLORS;
export const ZOMA_DISPLAY_FONT = "'Inter Tight','Inter',-apple-system,'Segoe UI',Helvetica,Arial,sans-serif";
export const ZOMA_BODY_FONT = "'Inter',-apple-system,'Segoe UI',Helvetica,Arial,sans-serif";
const CTA_GRADIENT = 'linear-gradient(120deg,#f7e6d4,#e4c5a8)';

/** The customer portal serves the email logo (public/zoma-email-logo.png), next to the pages the emails link to. */
export function zomaEmailLogoUrl(portalUrl = process.env.CUSTOMER_FRONTEND_URL || 'https://app.agentweb.pro'): string {
  return `${portalUrl.replace(/\/+$/, '')}/zoma-email-logo.png`;
}

/** Inline styles for the pieces of an email body, so every Zoma email reads the same. */
export const ZOMA_EMAIL_STYLE = {
  heading: `margin:0 0 12px;font-family:${ZOMA_DISPLAY_FONT};font-size:20px;line-height:1.3;font-weight:600;letter-spacing:-.015em;color:${C.ink}`,
  paragraph: `margin:0 0 14px;color:${C.ink}`,
  small: `margin:14px 0 0;font-size:13px;color:${C.inkSoft}`,
  link: `color:${C.sandDark}`,
  longLink: `color:${C.sandDark};overflow-wrap:anywhere;word-break:break-word`,
} as const;

/**
 * The champagne button. A table cell carries the colour so Outlook draws it too.
 * `href` goes into the attribute as given: escape it first if it is not already safe.
 */
export function zomaEmailButton(href: string, label: string): string {
  return (
    `<table role="presentation" cellpadding="0" cellspacing="0" align="center" style="margin:24px auto">` +
    `<tr><td align="center" bgcolor="${C.cta}" style="background-color:${C.cta};background-image:${CTA_GRADIENT};border-radius:10px">` +
    `<a href="${href}" style="display:inline-block;padding:14px 30px;font-family:${ZOMA_BODY_FONT};font-size:15px;font-weight:700;color:${C.ctaInk};text-decoration:none">${label}</a>` +
    `</td></tr></table>`
  );
}

/** Cells that only draw a bar or a gap: 1px type keeps desktop Outlook (Word) from inflating them. */
export const ZOMA_EMAIL_HAIRLINE = 'font-size:1px;line-height:1px;mso-line-height-rule:exactly';

export interface ZomaStat {
  label: string;
  value: string;
  /** A line under the value, already escaped. */
  detailHtml?: string;
}

/** Figures as a grid of tiles, `perRow` to a row, drawn with table cells so every mail client shows it. */
export function zomaStatGrid(stats: ZomaStat[], perRow: number): string {
  const width = `${Math.floor(100 / perRow)}%`;
  // Four across has to fit a 360px phone, so those tiles are drawn tighter.
  const tight = perRow >= 4;
  const gap = '<td width="6"></td>';
  const rows: ZomaStat[][] = [];
  for (let i = 0; i < stats.length; i += perRow) rows.push(stats.slice(i, i + perRow));
  const body = rows
    .map((row, i) => {
      const cells = row
        .map(
          (s) =>
            `<td valign="top" width="${width}" style="padding:7px ${tight ? 5 : 7}px;background:${C.tile};border:${tight ? 2 : 3}px solid #ffffff;border-radius:9px">` +
            `<div style="font-size:11px;color:${C.inkSoft}">${escapeHtml(s.label)}</div><div style="font-size:${tight ? 15 : 17}px;font-weight:600;color:${C.ink}">${escapeHtml(s.value)}</div>${s.detailHtml ?? ''}</td>`,
        );
      // A short last row is padded to a full one so its boxes line up with the row above.
      const blanks = Array<string>(perRow - row.length).fill(`<td width="${width}"></td>`);
      // Desktop Outlook ignores margins, so rows are separated by a real spacer row.
      const spacer = i ? `<tr><td colspan="${perRow * 2 - 1}" height="6" style="${ZOMA_EMAIL_HAIRLINE}">&nbsp;</td></tr>` : '';
      return `${spacer}<tr>${[...cells, ...blanks].join(gap)}</tr>`;
    })
    .join('');
  return `<table width="100%" cellpadding="0" cellspacing="0" style="margin:6px 0">${body}</table>`;
}

/** The frame of every Zoma email: night header with the logo, a white card on paper, the site's line underneath. */
export function zomaEmail(bodyHtml: string, opts: { logoUrl?: string } = {}): string {
  return [
    `<div style="margin:0;padding:16px 4px;background:${C.paper}">`,
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" align="center" style="max-width:600px;margin:0 auto;border-collapse:separate">`,
    `<tr><td align="center" bgcolor="${C.night}" style="background:${C.night};border-radius:16px 16px 0 0;padding:26px 20px">`,
    `<img src="${opts.logoUrl ?? zomaEmailLogoUrl()}" width="185" height="41" alt="ZOMA" style="display:block;border:0;margin:0 auto;color:${C.fg};font-family:${ZOMA_DISPLAY_FONT};font-size:20px;letter-spacing:.36em">`,
    `</td></tr>`,
    `<tr><td bgcolor="#ffffff" style="background:#ffffff;border-radius:0 0 16px 16px;padding:28px 14px;font-family:${ZOMA_BODY_FONT};font-size:15px;line-height:1.6;color:${C.ink};text-align:left">`,
    bodyHtml,
    `</td></tr>`,
    `<tr><td align="center" style="padding:16px 20px 4px;font-family:${ZOMA_BODY_FONT};font-size:12px;line-height:1.6;color:${C.inkSoft}">Meta, Google and X Ads for the rest of us.</td></tr>`,
    `</table></div>`,
  ].join('');
}

const MARK_PATHS = [
  'M12 60 C49 24 96 13 144 14 C181 14 209 28 228 42 C198 26 171 21 143 21 C92 19 53 36 12 60 Z',
  'M52 53 C90 86 133 90 174 79 C205 71 229 55 247 39 C222 65 200 83 163 89 C117 97 80 81 52 53 Z',
];

/** The Zoma mark, inline so pages need no image or external request. */
export const ZOMA_MARK_SVG =
  `<svg viewBox="8 10 243 85" width="66" height="24" aria-hidden="true" focusable="false"><defs><linearGradient id="zg" x1="0" y1="0" x2="1" y2="0">` +
  `<stop offset="0" stop-color="#97765c"/><stop offset=".26" stop-color="#efd6bb"/><stop offset=".6" stop-color="#fff4e9"/><stop offset=".83" stop-color="#d8b18d"/><stop offset="1" stop-color="#9a7558"/>` +
  `</linearGradient></defs>${MARK_PATHS.map((d) => `<path fill="url(#zg)" d="${d}"/>`).join('')}</svg>`;

// One stylesheet for every Zoma browser page. Inline only: the pages' CSP allows inline styles and nothing external.
export const ZOMA_PAGE_CSS =
  `*{box-sizing:border-box}` +
  `body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:1.25rem;color:${C.fg};color-scheme:dark;font-family:${ZOMA_BODY_FONT};line-height:1.55;-webkit-font-smoothing:antialiased;` +
  `background:radial-gradient(900px 520px at 78% 12%,rgba(217,184,154,.13),transparent 62%),radial-gradient(700px 500px at 8% 92%,rgba(155,171,181,.09),transparent 60%),${C.night};background-attachment:fixed}` +
  `main{width:100%;max-width:31rem;background:${C.card};border:1px solid rgba(255,255,255,.1);border-radius:18px;padding:2.25rem 2rem;text-align:center;box-shadow:0 30px 90px rgba(0,0,0,.45)}` +
  `.brand{display:flex;align-items:center;justify-content:center;gap:.9rem;margin:0 0 1.5rem}` +
  `.brand span{margin-right:-.36em;color:${C.fg};font-family:${ZOMA_DISPLAY_FONT};font-size:1.55rem;font-weight:500;letter-spacing:.36em;line-height:1;text-transform:uppercase}` +
  `h1{margin:0 0 .6rem;font-family:${ZOMA_DISPLAY_FONT};font-size:1.35rem;font-weight:500;line-height:1.25;letter-spacing:-.02em;text-wrap:balance}` +
  `p{margin:.6rem 0;color:${C.fgSoft}}strong{color:${C.fg}}small{color:${C.fgFaint}}a{color:${C.sandLight};overflow-wrap:anywhere}` +
  `ol{margin:1rem 0;padding-left:1.25rem;color:${C.fgSoft};text-align:left}li{margin:.45rem 0}li::marker{color:${C.sand}}` +
  `form{margin:1.2rem 0 0}form p{margin:1rem 0 0}form button:not(.choice){width:100%}` +
  `label{display:flex;align-items:flex-start;gap:.7rem;margin:.55rem 0;padding:.85rem .95rem;border:1px solid rgba(255,255,255,.16);border-radius:10px;background:rgba(255,255,255,.035);text-align:left;cursor:pointer}` +
  `label:hover{border-color:rgba(242,222,202,.5)}label:focus-within{outline:2px solid ${C.sandLight};outline-offset:1px}` +
  `input[type=checkbox]{flex:none;width:1.1rem;height:1.1rem;margin:.2rem 0 0;accent-color:${C.sand}}` +
  `input.code{display:block;width:100%;margin:0 0 .75rem;padding:.75rem .85rem;border:1px solid rgba(255,255,255,.16);border-radius:10px;background:rgba(255,255,255,.035);color:${C.fg};font:inherit;font-size:1.25rem;letter-spacing:.15em;text-align:center;text-transform:uppercase}` +
  `input.code::placeholder{color:${C.fgFaint}}input.code:focus{outline:2px solid ${C.sandLight};border-color:transparent}` +
  `button,a.button{display:inline-block;padding:.8rem 1.6rem;border:0;border-radius:10px;background:${CTA_GRADIENT};color:${C.ctaInk};font:inherit;font-weight:700;text-decoration:none;cursor:pointer;box-shadow:0 4px 26px rgba(218,173,129,.18)}` +
  `button:hover,a.button:hover{box-shadow:0 8px 34px rgba(218,173,129,.34)}a.button{margin-top:.5rem}` +
  `button.choice{display:block;width:100%;margin:.55rem 0;padding:.95rem 1.05rem;border:1px solid rgba(255,255,255,.16);background:rgba(255,255,255,.035);color:${C.fg};font-weight:500;text-align:left;box-shadow:none}` +
  `button.choice:hover{border-color:rgba(242,222,202,.5);background:rgba(255,255,255,.07);box-shadow:none}` +
  `button:focus-visible,a:focus-visible{outline:2px solid ${C.sandLight};outline-offset:3px}` +
  `.account{display:inline-block;max-width:100%;margin:0;padding:.6rem 1.1rem;border:1px solid rgba(217,184,154,.45);border-radius:999px;background:rgba(217,184,154,.1);color:${C.sandLight};font-weight:600;overflow-wrap:anywhere}` +
  `.warn,.alert{margin:1.1rem 0 0;padding:.75rem .95rem;border-left:3px solid ${C.sand};border-radius:0 10px 10px 0;background:rgba(217,184,154,.08);color:${C.fg};font-size:.9rem;text-align:left}` +
  `.alert{margin:.6rem 0}` +
  `.group{margin:1.5rem 0 .1rem;color:${C.fgSoft};font-size:.72rem;font-weight:700;letter-spacing:.14em;text-transform:uppercase;text-align:left}.group+form{margin-top:0}` +
  `.fine{margin:1.1rem 0 0;font-size:.84rem}` +
  // Ad account status on the picker rows: light tones that read on the dark card.
  `.status{font-weight:600}.status-good{color:#7fd39a}.status-bad{color:#f39a86}.status-other{color:#e9c47c}` +
  `.next{margin:1.4rem 0 0;padding:.95rem 1.05rem;border:1px solid rgba(217,184,154,.35);border-radius:10px;background:rgba(217,184,154,.08);color:${C.fg}}` +
  // A change for the user to approve: what it does, then labelled rows (routes/zoma.ts approval page).
  `.change{margin:1.2rem 0 0;padding:1rem 1.1rem;border:1px solid rgba(255,255,255,.14);border-radius:12px;background:rgba(255,255,255,.035);text-align:left}` +
  `.change h2{margin:0 0 .75rem;color:${C.fg};font-family:${ZOMA_DISPLAY_FONT};font-size:1.08rem;font-weight:500;line-height:1.3}` +
  `.change dl{display:grid;grid-template-columns:minmax(6.5rem,auto) 1fr;align-items:baseline;gap:.5rem 1rem;margin:0}` +
  `.change dt{color:${C.fgFaint};font-size:.86rem}.change dd{margin:0;color:${C.fg};overflow-wrap:anywhere}` +
  `.change .text{margin:0;white-space:pre-wrap;color:${C.fg};font-size:.92rem}` +
  `button.choice.center{text-align:center}` +
  // A result page's status mark above the title (routes/zoma.ts approval result), in the picker's status tones.
  `.result-icon{display:flex;align-items:center;justify-content:center;width:64px;height:64px;margin:0 auto 1rem;border:2px solid;border-radius:50%}.result-icon svg{width:34px;height:34px}` +
  `.result-good{border-color:#7fd39a;background:rgba(127,211,154,.14);color:#7fd39a}.result-bad{border-color:#f39a86;background:rgba(243,154,134,.14);color:#f39a86}.result-other{border-color:#e9c47c;background:rgba(233,196,124,.14);color:#e9c47c}` +
  `@media(prefers-reduced-motion:no-preference){.result-icon{animation:zoma-pop .35s ease-out}}@keyframes zoma-pop{from{transform:scale(.6);opacity:0}to{transform:scale(1);opacity:1}}` +
  `@media(max-width:30rem){main{padding:1.6rem 1.25rem}.change dl{grid-template-columns:1fr;gap:.1rem}.change dd{margin:0 0 .45rem}}`;

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);

/**
 * A finish-page message. Text after a blank line is the "what to do next" line, set apart so it is easy to find.
 * Both parts come back escaped.
 */
export function zomaMessageParts(message: string): { body: string; next: string } {
  const [body, ...rest] = message.split('\n\n');
  return { body: `<p>${escapeHtml(body)}</p>`, next: rest.map((p) => `<p class="next">${escapeHtml(p)}</p>`).join('') };
}

/** A result page's status: done (green tick), not done (red cross), or not known (amber mark). */
export type ZomaResultIcon = 'good' | 'bad' | 'other';

const RESULT_ICON_PATHS: Record<ZomaResultIcon, string> = {
  good: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  bad: '<path d="M7 7l10 10M17 7L7 17"/>',
  other: '<path d="M12 6.5v7"/><path d="M12 17.6v.1"/>',
};

function resultIconHtml(icon: ZomaResultIcon): string {
  return `<div class="result-icon result-${icon}" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round">${RESULT_ICON_PATHS[icon]}</svg></div>`;
}

/**
 * A whole Zoma browser page. `title` is escaped here; `bodyHtml` is the caller's markup. `icon` puts a status
 * mark above the title; the title itself still says the result in words.
 */
export function zomaPageDocument(title: string, bodyHtml: string, icon?: ZomaResultIcon): string {
  return (
    `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="theme-color" content="${C.night}"><title>${escapeHtml(title)}</title><style>${ZOMA_PAGE_CSS}</style></head>` +
    `<body><main><div class="brand">${ZOMA_MARK_SVG}<span>Zoma</span></div>${icon ? resultIconHtml(icon) : ''}<h1>${escapeHtml(title)}</h1>${bodyHtml}</main></body></html>`
  );
}
