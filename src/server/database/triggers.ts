import { hostRoleCodes } from '../../shared';
import type { Connection } from './migrate';

// Rules that look at more than one row, which a table constraint cannot do. They are installed at every start
// instead of in a migration, because Drizzle Kit rebuilds a table to change it and SQLite then drops its triggers
// without a word.
const triggerPrefix = 'fleet_rule_';

/** Whether a row of `machine` has a main role for which `isHostRole` is true. */
const isHost = (row: string) => `exists (
  select 1 from role where id = ${row}.primary_role_id and code in (${hostRoleCodes.map((code) => `'${code}'`).join(', ')}))`;

const parentRoleRule = `
  select raise(abort, 'The parent must be a Proxmox node or a TrueNAS system')
    from machine as parent where parent.id = new.parent_id and not ${isHost('parent')};`;

const parentRules = `
  select raise(abort, 'A machine cannot be its own ancestor')
    where new.id in (
      with recursive ancestor(id) as (
        select new.parent_id
        union
        select machine.parent_id from machine join ancestor on machine.id = ancestor.id
      )
      select id from ancestor where id is not null
    );
  select raise(abort, 'A virtual machine or container is hosted where its parent is')
    where new.kind in ('vm', 'lxc')
      and new.hosting <> (select hosting from machine where id = new.parent_id);`;

const identifierRules = `
  select raise(abort, 'This identifier was used before and cannot be given out again')
    where exists (select 1 from identifier_history where identifier = new.identifier);`;

const identifierPartRules = `
  select raise(abort, 'The identifier does not match the role, number and location')
    where new.identifier is not null
      and new.identifier <> (select code from role where id = new.primary_role_id)
        || printf('%02d.', new.sequence) || (select code from location where id = new.location_id);`;

const randomId = `lower(
  hex(randomblob(4)) || '-' || hex(randomblob(2)) || '-4' || substr(hex(randomblob(2)), 2) || '-a' ||
  substr(hex(randomblob(2)), 2) || '-' || hex(randomblob(6)))`;
const now = `cast(unixepoch('subsec') * 1000 as integer)`;
const recordOldIdentifier = `
  insert into identifier_history (id, created_at, updated_at, machine_id, identifier, changed_at)
    values (${randomId}, ${now}, ${now}, old.id, old.identifier, ${now});`;

const triggers: Record<string, string> = {
  machine_parent_on_insert: `after insert on machine begin ${parentRoleRule} ${parentRules} end`,
  machine_new_parent_on_update: `after update of parent_id on machine
    when new.parent_id is not old.parent_id begin ${parentRoleRule} end`,
  // Only when it was one. The migration that removed the kinds for Proxmox and TrueNAS left the role as it was, so a machine with
  // another role can have children, and its other fields must still be saved.
  machine_children_on_update: `before update of primary_role_id on machine
    when exists (select 1 from machine where parent_id = old.id) begin
    select raise(abort, 'A machine with children must stay a Proxmox node or a TrueNAS system')
      where ${isHost('old')} and not ${isHost('new')};
  end`,
  machine_parent_on_update: `after update of parent_id, kind, hosting on machine begin ${parentRules}
    update machine set hosting = new.hosting
      where parent_id = new.id and kind in ('vm', 'lxc') and hosting <> new.hosting;
  end`,
  machine_identifier_on_insert: `before insert on machine begin ${identifierRules} end`,
  machine_identifier_on_update: `before update of identifier on machine
    when new.identifier is not old.identifier begin ${identifierRules} end`,
  machine_identifier_after_update: `after update of identifier on machine
    when old.identifier is not null and new.identifier is not old.identifier and old.lifecycle <> 'awaiting_ip' begin
    ${recordOldIdentifier}
  end`,
  // Only when it is set. After a change of role or location the owner may keep the old one.
  machine_identifier_parts_on_insert: `after insert on machine begin ${identifierPartRules} end`,
  machine_identifier_parts_on_update: `after update of identifier on machine
    when new.identifier is not old.identifier begin ${identifierPartRules} end`,
  // An order that was changed or cancelled before the machine existed gives its identifier back.
  machine_identifier_on_delete: `before delete on machine
    when old.identifier is not null and old.lifecycle <> 'awaiting_ip' begin
    ${recordOldIdentifier}
  end`,
  machine_waiting_again: `before update of lifecycle on machine
    when new.lifecycle = 'awaiting_ip' and old.lifecycle <> 'awaiting_ip' and old.identifier is not null begin
    select raise(abort, 'A machine that exists cannot go back to waiting for its address');
  end`,
  identifier_history_on_delete: `before delete on identifier_history begin
    select raise(abort, 'Identifiers in the history cannot be deleted');
  end`,
  identifier_history_on_update: `before update of identifier on identifier_history
    when new.identifier <> old.identifier begin
    select raise(abort, 'Identifiers in the history cannot be changed');
  end`,
  machine_central_on_delete: `before delete on machine when old.is_central = 1 begin
    select raise(abort, 'The central machine cannot be deleted');
  end`,
  location_code_on_update: `before update of code on location
    when new.code <> old.code and exists (select 1 from machine where location_id = old.id) begin
    select raise(abort, 'The code of a location cannot change once a machine uses it');
  end`,
  location_in_use_on_update: `before update of in_use on location
    when new.in_use = 0 and exists (select 1 from machine where location_id = old.id) begin
    select raise(abort, 'A machine uses this location');
  end`,
  event_on_update: `before update on event
    when new.id is not old.id or new.type is not old.type or new.message is not old.message
      or new.actor is not old.actor or new.created_at is not old.created_at
      or new.machine_id is not null and new.machine_id is not old.machine_id
      or new.machine_id is null and exists (select 1 from machine where id = old.machine_id) begin
    select raise(abort, 'Events cannot be changed');
  end`,
  event_on_delete: `before delete on event begin
    select raise(abort, 'Events cannot be deleted');
  end`,
};

/** Writes only when something differs, so that Fleet also starts when the disk is full. */
export function installTriggers(connection: Connection) {
  // SQLite keeps the text of a trigger as it was given, except for these two words.
  const wanted = Object.entries(triggers).map(
    ([name, definition]) => `CREATE TRIGGER ${triggerPrefix}${name} ${definition}`,
  );
  const installed = new Set(listTriggers(connection).map(({ sql }) => sql));
  if (installed.size === wanted.length && wanted.every((sql) => installed.has(sql))) return;
  connection.transaction(() => {
    removeTriggers(connection);
    wanted.forEach((sql) => connection.exec(sql));
  })();
}

export function removeTriggers(connection: Connection) {
  for (const { name } of listTriggers(connection)) {
    connection.exec(`drop trigger "${name}"`);
  }
}

const listTriggers = (connection: Connection) =>
  connection
    .prepare<[string], { name: string; sql: string }>(
      `select name, sql from sqlite_master where type = 'trigger' and name glob ?`,
    )
    .all(`${triggerPrefix}*`);
