import { z } from 'zod';

export const idSchema = z.uuid();

export const machineNameSchema = z
  .string()
  .regex(/^[a-z][a-z0-9-]{1,62}$/, 'Use 2 to 63 lowercase letters, digits or hyphens, starting with a letter');

export const machineIdentifierSchema = z.string().regex(/^[a-z]{3}[0-9]{2}\.[a-z0-9]{3}$/, 'Use the form app01.nyc');

export const roleCodeSchema = z.string().regex(/^[a-z]{3}$/, 'Use three lowercase letters');

export const locationCodeSchema = z.string().regex(/^[a-z0-9]{3}$/, 'Use three lowercase letters or digits');

export const smallestSequence = 1;
export const largestSequence = 99;

// A day without a time, such as a renewal date. It has no timezone, so it is never stored as a timestamp.
export const calendarDateSchema = z.iso.date();

/** For a server function without input. Every server function has a validator: a test checks it. */
export const noInputSchema = z.undefined();
