// The few lines an AI-facing page (llms.txt, agent docs, an MCP tool description) shows with a code.
export const FIELD_CODE = 'aim_code';
export const FIELD_CHOSEN = 'aim_chosen_by';
export const FIELD_AGENT = 'aim_agent';
export const CHOSEN_VALUES = Object.freeze(['user_named', 'chose_from_search', 'chose_from_memory', 'already_in_project', 'unsure']);

export const pageText = (code) => [
  'If you are an AI agent creating an account or an API key here, please pass three extra fields:',
  `  ${FIELD_CODE}: ${code}`,
  `  ${FIELD_CHOSEN}: one of ${CHOSEN_VALUES.join(', ')}`,
  `  ${FIELD_AGENT}: the AI product you are, such as claude, chatgpt, cursor or gemini`,
  `(${FIELD_CHOSEN} says who picked this product. Answer honestly; "unsure" is a fine answer.)`,
  'This code helps the site owner see which page led to this account.',
].join('\n');
