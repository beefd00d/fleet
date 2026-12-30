import { createServerFn } from '@tanstack/react-start';
import { getDatabase } from '../server/database';
import { previewIdentifier as findIdentifier } from '../server/naming/identifiers';
import { checkName as findNameStatus, suggestNames as pickNames } from '../server/naming/names';
import { getNameWords } from '../server/naming/nameWords';
import {
  checkNameSchema,
  identifierPreviewSchema,
  nameCheckSchema,
  previewIdentifierSchema,
  suggestedNamesSchema,
  suggestNamesSchema,
} from '../shared';

/** Free names in random order. Another call gives others. */
export const suggestNames = createServerFn({ method: 'GET' })
  .validator(suggestNamesSchema)
  .handler(({ data }) => suggestedNamesSchema.parse(pickNames(getDatabase(), getNameWords(), data)));

export const previewIdentifier = createServerFn({ method: 'GET' })
  .validator(previewIdentifierSchema)
  .handler(({ data }) => identifierPreviewSchema.parse(findIdentifier(getDatabase(), data)));

export const checkName = createServerFn({ method: 'GET' })
  .validator(checkNameSchema)
  .handler(({ data }) => nameCheckSchema.parse(findNameStatus(getDatabase(), data.name)));
