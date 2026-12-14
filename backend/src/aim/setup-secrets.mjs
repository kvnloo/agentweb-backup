#!/usr/bin/env node
// Makes the three secrets on YOUR machine and prints them once. Nothing is written to disk and
// nothing is sent anywhere. Put the three lines in your own secret store (the same place your
// other environment secrets live). The platform never receives them and cannot ask for them.
import { randomBytes } from 'node:crypto';

const make = () => randomBytes(32).toString('base64url');
for (const name of ['AIM_CODES_SECRET', 'AIM_KEYS_SECRET', 'AIM_SALT']) console.log(`${name}=${make()}`);
console.error('\nShown once. Keep AIM_SALT for good: a new salt gives every account a new hash.');
