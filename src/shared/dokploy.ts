import { z } from 'zod';
import { dokployAccessSchema } from './integrations';

/** What the owner enters for Dokploy. Fleet knows the address itself. */
export const dokployKeysSchema = z.strictObject({
  /** May only look. */
  readKey: dokployAccessSchema.shape.key,
  /** Can change everything. Only for jobs that the owner starts. */
  setupKey: dokployAccessSchema.shape.key,
});
export type DokployKeys = z.infer<typeof dokployKeysSchema>;

/** How the last test of the saved keys ended. */
export const dokployCheckSchema = z.object({
  checkedAt: z.iso.datetime(),
  /** Sentences for the owner. Empty when Fleet can read Dokploy and set up machines in it. */
  problems: z.array(z.string()),
});
export type DokployCheck = z.infer<typeof dokployCheckSchema>;

/** A name that Dokploy serves, and that public DNS does not lead to the machine it runs on. */
export interface RecordSuggestion {
  /** The whole name, such as `photos.example.com`. */
  host: string;
  domainName: string;
  serviceName: string;
  machineId: string;
  machineName: string;
  /** Where the name leads now, and a record of it to edit. Null without any record. */
  present: {
    machineName: string;
    recordId: string | null;
    /** The name is an alias of another one, so no address can be beside it. */
    isAlias: boolean;
  } | null;
}
