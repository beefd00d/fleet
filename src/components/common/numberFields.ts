import type { FormRule } from 'antd';
import type { ZodNumber } from 'zod';

/** A form keeps numbers as they were typed, so that what is not allowed is refused and not changed to something else. */
export const toTexts = <Name extends string>(numbers: Record<Name, number>) =>
  Object.fromEntries(Object.entries(numbers).map(([name, value]) => [name, String(value)])) as Record<Name, string>;

/** An empty field is no zero, and nobody means 100 with `1e2`. */
export const toNumber = (text: string) => (/^-?\d+(\.\d+)?$/.test(text.trim()) ? Number(text) : NaN);

/** The other way round from `toTexts`. */
export const toNumbers = <Name extends string>(texts: Record<Name, string>) =>
  Object.fromEntries(Object.entries<string>(texts).map(([name, text]) => [name, toNumber(text)]));

export const numberRule = (schema: ZodNumber): FormRule => ({
  validator: (_, text: string) => {
    const { error } = schema.safeParse(toNumber(text));
    return error ? Promise.reject(new Error(error.issues[0]?.message)) : Promise.resolve();
  },
});
