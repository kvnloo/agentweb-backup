/** The chat in the portal: where a person answers a card or a question that an agent cannot answer for them. */
export function chatUrl(sessionId: string): string {
  return `${(process.env.CUSTOMER_FRONTEND_URL || 'https://app.agentweb.pro').replace(/\/$/, '')}/agent-mode/${encodeURIComponent(sessionId)}`;
}
