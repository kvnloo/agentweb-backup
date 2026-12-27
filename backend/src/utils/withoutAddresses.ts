/** ENG-3401: an error message as it may be logged: anything that reads as an email address is replaced, since provider errors can quote the recipient. */
export const withoutAddresses = (e: unknown): string =>
  String((e as { message?: unknown } | null)?.message ?? e).replace(/[^\s<>"'(),;:]+@[^\s<>"'(),;:]+/g, '[address]');
