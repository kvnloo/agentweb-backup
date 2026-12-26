// Get table prefix based on NODE_ENV (defaults to empty string for production)
const tablePrefix = (): string => (process.env.NODE_ENV === 'development' ? 'Dev-' : '');

/** Fixed when this file loads, which is before `dotenv.config()` runs: it misses a NODE_ENV that is set only in `.env`. */
export const TABLE_PREFIX = tablePrefix();

/** Environment-qualified DynamoDB table name, read from NODE_ENV on each call. New code should build table names through this. */
export const tableName = (base: string): string => `${tablePrefix()}${base}`;
