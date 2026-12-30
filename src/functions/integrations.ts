import { queryOptions } from '@tanstack/react-query';
import { createServerFn } from '@tanstack/react-start';
import { getDatabase } from '../server/database';
import { formatMoment } from '../server/formatMoment';
import {
  readPorkbunAccess,
  removePorkbunKeys,
  savePorkbunKeys,
  testPorkbunKeys,
} from '../server/integrations/porkbunAccess';
import { getWebSettings } from '../server/settings';
import { actorOf } from '../server/signIn/actorOf';
import { noInputSchema, porkbunKeysSchema } from '../shared';

export const fetchPorkbunAccess = createServerFn({ method: 'GET' })
  .validator(noInputSchema)
  .handler(() => {
    const access = readPorkbunAccess(getDatabase(), getWebSettings());
    const { check } = access;
    return { ...access, check: check && { ...check, checkedAt: formatMoment(new Date(check.checkedAt)) } };
  });

export const porkbunQuery = () =>
  queryOptions({ queryKey: ['integrations', 'porkbun'], queryFn: () => fetchPorkbunAccess() });

export const saveKeysOfPorkbun = createServerFn({ method: 'POST' })
  .validator(porkbunKeysSchema)
  .handler(({ data, context }) => savePorkbunKeys(getDatabase(), getWebSettings(), data, actorOf(context)));

export const testKeysOfPorkbun = createServerFn({ method: 'POST' })
  .validator(noInputSchema)
  .handler(() => testPorkbunKeys(getDatabase(), getWebSettings()));

export const removeKeysOfPorkbun = createServerFn({ method: 'POST' })
  .validator(noInputSchema)
  .handler(({ context }) => removePorkbunKeys(getDatabase(), getWebSettings(), actorOf(context)));
