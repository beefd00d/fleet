import { desc, eq } from 'drizzle-orm';
import type { Database } from '../database/connection';
import { event } from '../database/schema';
import { formatMoment } from '../formatMoment';

const eventsShown = 100;

export type EventType =
  | 'address_added'
  | 'address_changed'
  | 'address_removed'
  | 'benchmark_changed'
  | 'certificate_changed'
  | 'check_accepted'
  | 'check_changed'
  | 'dns_changed'
  | 'firewall_changed'
  | 'fleet_update'
  | 'integration_changed'
  | 'job_cancelled'
  | 'job_started'
  | 'limits_changed'
  | 'log_server_ready'
  | 'log_rules_changed'
  | 'login_refused'
  | 'login_turned_off'
  | 'machine_added'
  | 'machine_changed'
  | 'machine_detected'
  | 'machine_restarted'
  | 'machine_set_up'
  | 'monitor_changed'
  | 'order_cancelled'
  | 'public_ssh_closed'
  | 'reserved_names_changed'
  | 'schedule_changed'
  | 'timezone_changed'
  | 'sftp_changed'
  | 'updates_installed';

interface NewEvent {
  machineId: string | null;
  type: EventType;
  message: string;
  actor: string;
}

/** Call it in the transaction of the change, so that neither exists without the other. */
export function recordEvent(database: Pick<Database, 'insert'>, values: NewEvent) {
  database.insert(event).values(values).run();
}

/** The latest events of a machine, newest first. */
export const listEvents = (database: Database, machineId: string) =>
  database
    .select({ id: event.id, message: event.message, actor: event.actor, createdAt: event.createdAt })
    .from(event)
    .where(eq(event.machineId, machineId))
    .orderBy(desc(event.createdAt))
    .limit(eventsShown)
    .all()
    .map(({ createdAt, ...rest }) => ({ ...rest, at: formatMoment(createdAt) }));

export type MachineEvent = ReturnType<typeof listEvents>[number];
