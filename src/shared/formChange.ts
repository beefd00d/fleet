import { z } from 'zod';

/** What a form of the owner saves, with the value that it was filled from. */
export const formChangeSchema = <Schema extends z.ZodType>(schema: Schema) =>
  z.strictObject({ seen: schema, value: schema });

export interface FormChange<Value> {
  seen: Value;
  value: Value;
}
