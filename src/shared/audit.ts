import { z } from 'zod';
import { diskGroupKinds, memberRoles } from './documents';
import { addressFamilySchema, guestKindSchema } from './values';

// What `fleet-audit` prints. "The fields of each check" in `docs/bootstrap.md` says what they mean. Names are as in the
// program. Fields that this file does not know are left out, so a newer program breaks nothing.

const knownSchemaVersion = 1;
/** The reason that `fleet-audit` gives for something that the machine does not have. */
const absentReason = 'not installed';

/** A machine that was taken over must not fill the page. */
const mostServersInAudit = 10;
const count = z.number().int().nonnegative();
const text = z.string();
const maybeText = text.nullable();
const moment = z.iso.datetime();
const port = z.number().int().min(0).max(65_535);
const perFamily = <Schema extends z.ZodType>(schema: Schema) => z.object({ ipv4: schema, ipv6: schema });

const unit = z.object({
  running: z.boolean(),
  starts_at_boot: z.boolean(),
  active_state: text,
  enabled_state: maybeText,
});

const listening = z.array(
  z.object({
    protocol: text,
    address: text,
    interface: maybeText,
    port,
    scope: text,
    processes: z.array(
      z.object({
        program: maybeText.optional(),
        executable: maybeText.optional(),
        user: maybeText.optional(),
        unit: maybeText.optional(),
      }),
    ),
  }),
);

const volume = z.object({
  name: text,
  type_name: maybeText,
  size_bytes: count,
  filesystem_type: maybeText,
  label: maybeText,
  encrypted: z.boolean(),
  group: maybeText,
  mount_points: z.array(text),
});

const recoveryProgram = z.object({
  present: z.boolean(),
  sha256: text.optional(),
  owner: text.optional(),
  mode: text.optional(),
});

const kernelMessageKinds = [
  'disk_error',
  'disk_reset',
  'filesystem_error',
  'filesystem_stopped',
  'hardware_corrected',
  'hardware_uncorrected',
  'overheating',
  'out_of_memory',
  'out_of_memory_limit',
] as const;

const diskHealth = z.object({
  /** What the disk says about itself. */
  passed: z.boolean().nullish(),
  failing: z.array(text),
  warnings: z.array(z.enum(['spare', 'temperature', 'reliability', 'read_only', 'memory_backup', 'persistent_memory'])),
  /** Can be over 100. */
  wear_percent: z.number().nonnegative().nullable(),
  media_errors: count.nullable(),
  reallocated: count.nullable(),
  pending: count.nullable(),
  temperature: z.number().nullable(),
  temperature_limit: z.number().nullable(),
  power_on_hours: count.nullable(),
  error_log_count: count.nullable(),
  self_test: z.object({
    can_test: z.boolean(),
    is_running: z.boolean(),
    remaining_percent: z.number().nullable(),
    last: z
      .object({ kind: text, result: z.enum(['passed', 'failed', 'stopped']), power_on_hours: count.nullable() })
      .nullable(),
  }),
});

/** The checks that every version of the program since 1.6.0 gives. */
const presentChecks = {
  'system.hostname': z.object({ running: text, configured: text }),
  'system.operating_system': z.object({ name: maybeText, id: maybeText, version_id: maybeText }),
  'system.kernel': z.object({ release: text, architecture: text }),
  'system.virtualization': z.object({ type: text, is_container: z.boolean() }),

  'hardware.processor': z.object({
    model: maybeText,
    maximum_megahertz: z.number().nullable(),
    sockets: count.nullable(),
    cores: count.nullable(),
    threads: count.nullable(),
  }),
  'hardware.memory': z.object({ total_kilobytes: count, swap_kilobytes: count }),
  'hardware.disks': z.array(
    z.object({
      name: text,
      model: maybeText,
      serial: maybeText,
      size_bytes: count,
      rotational: z.boolean(),
      transport: maybeText,
      mount_points: z.array(text),
      arrays: z.array(text),
      volumes: z.array(volume).optional(),
    }),
  ),
  'hardware.disk_groups': z.array(
    z.object({
      id: text,
      kind: z.enum(diskGroupKinds),
      name: text,
      level: maybeText,
      expected_members: count,
      working_members: count,
      members: z.array(z.object({ name: text, disk: maybeText, role: z.enum(memberRoles), is_working: z.boolean() })),
      is_running: z.boolean().nullable(),
      size_bytes: count.nullable(),
      used_bytes: count.nullable(),
      free_bytes: count.nullable(),
      mount_points: z.array(text),
      volumes: z.array(volume),
    }),
  ),
  'hardware.filesystems': z.array(
    z.object({
      type: maybeText,
      mount_points: z.array(text),
      read_only: z.boolean().nullable(),
      size_bytes: count,
      used_bytes: count.nullable(),
      free_bytes: count.nullable(),
      // From package A on. Null for a filesystem that has no fixed number of them.
      options: z.array(text).optional(),
      inodes_total: count.nullable().optional(),
      inodes_used: count.nullable().optional(),
    }),
  ),

  'network.addresses': z.array(
    z.object({ interface: text, family: addressFamilySchema, address: text, prefix_length: count, scope: text }),
  ),
  'network.outgoing': perFamily(maybeText),
  'network.cloud_init': z.object({
    cloud: maybeText,
    addresses: z.array(z.object({ address: text, name: text })),
  }),

  /** With more options than these, in the small letters of `sshd -T`. */
  'ssh.settings': z.looseObject({
    port: z.array(port),
    permitrootlogin: text,
    passwordauthentication: text,
    kbdinteractiveauthentication: text,
    pubkeyauthentication: text,
    permitemptypasswords: text,
  }),
  'ssh.match_blocks': z.array(z.object({ file: text, condition: text, settings: z.record(text, z.unknown()) })),
  'ssh.start': z.object({ command: maybeText, options: maybeText }),
  'ssh.units': z.object({ service: unit.nullable(), socket: unit.nullable() }),
  'ssh.listening': listening,
  'ssh.at_next_start': z.array(z.object({ unit: text, ports: z.array(port) })),
  'ssh.authorized_keys': z.array(
    z.object({
      /** Null for a file that counts for every user. */
      user: maybeText,
      path: text,
      keys: z.array(z.object({ type: text, fingerprint: text, comment: maybeText, options: z.array(text) })),
      invalid_lines: z.array(count),
    }),
  ),

  'firewall.ufw_loaded': perFamily(
    z.object({
      active: z.boolean(),
      policies: z.object({ input: maybeText, forward: maybeText, output: maybeText }),
      rules: z.array(text),
    }),
  ).partial(),
  'firewall.ufw_settings': z.object({
    starts_at_boot: z.boolean(),
    logging: maybeText,
    ipv6: z.boolean(),
    default_policies: z.object({ incoming: maybeText, outgoing: maybeText, routed: maybeText }),
  }),
  'firewall.ufw_rules': z.object({
    rules: z.array(
      z.object({
        family: addressFamilySchema,
        action: text,
        direction: text,
        protocol: text,
        to_address: text,
        to_port: text,
        to_application: maybeText,
        from_address: text,
        from_port: text,
        from_application: maybeText,
        interface_in: maybeText,
        interface_out: maybeText,
        log: maybeText,
        /** `fleet` for a rule of the role, and `fleet owner` for one that the owner made in Fleet. */
        comment: text,
      }),
    ),
    other_files_sha256: z.record(text, maybeText),
  }),
  'firewall.ssh_openings': z.array(
    z.object({
      family: addressFamilySchema,
      rule: text,
      source: maybeText,
      ports: z.unknown(),
      /** Only on a Proxmox node: the network cards for which Fleet's own rules refuse SSH before this rule counts. */
      closed_interfaces: z.array(text).optional(),
      /** Only in the files of UFW, and once it loads them somebody gets in who cannot now. */
      widens: z.boolean().optional(),
    }),
  ),
  /** What keeps an update of packages from making UFW load a line that opens SSH. */
  'firewall.package_guard': z.object({ has_program: z.boolean(), has_settings: z.boolean(), is_used: z.boolean() }),
  'firewall.docker_rules': perFamily(
    z.object({
      in_file: z.array(text),
      loaded: z.array(text),
      used_by_docker: z.boolean(),
      tailnet_rules_come_first: z.boolean(),
    }),
  ).partial(),
  'firewall.other_firewalls': z.object({
    services: z.array(unit.extend({ unit: text })),
    nftables_tables: z.array(text),
    legacy_iptables_tables: z.array(text),
    rules: perFamily(z.array(z.object({ table: text, rule: text }))).partial(),
  }),

  'exposure.listening': listening,
  'exposure.container_ports': z.object({
    containers: z.array(
      z.object({
        container: text,
        image: text,
        protocol: text,
        address: text,
        port,
        container_port: port,
        scope: text,
      }),
    ),
    services: z.array(z.object({ service: text, protocol: text, port, container_port: port, mode: text })),
  }),

  'accounts.login_users': z.array(
    z.object({
      name: text,
      user_id: count,
      group_id: count,
      home: text,
      shell: text,
      password: z.enum(['set', 'locked', 'empty', 'missing']),
    }),
  ),
  'accounts.admin_groups': z.record(text, z.array(text)),
  'accounts.sudo_rules': z.array(z.object({ file: text, text, without_password: z.boolean() })),

  'tailscale.service': unit,
  'tailscale.connection': z.object({
    connected: z.boolean(),
    state: text,
    tags: z.array(text),
    /** Null for a key that never expires. */
    key_expires_at: maybeText,
    addresses: perFamily(maybeText).partial(),
  }),
  'tailscale.name': z.object({ full_name: text }),
  'tailscale.ssh': z.object({ on: z.boolean() }),
  'tailscale.serve': z.object({ ports: z.array(port) }),

  'services.fail2ban': unit,
  'services.docker': unit,
  'services.pulse_agent': unit,
  'services.vlagent': unit,
  'services.journal_upload': unit,
  'services.automatic_updates': z.object({ turned_on: z.boolean(), units: z.record(text, unit.nullable()) }),
  'services.time_sync': unit.extend({ unit: text }),
  'services.clock': z.object({ synchronized: z.boolean() }),
  'services.journal_storage': z.object({ persistent: z.boolean() }),

  'recovery.fleet_restore_ssh': recoveryProgram,
  'recovery.fleet_rollback': recoveryProgram,
  'recovery.undo': z.object({ armed: z.boolean(), saved_at: maybeText, last_run: z.unknown() }),
  'recovery.lockdown': z.object({
    locked_down: z.boolean(),
    confirmed_at: maybeText,
    restore_goes_back_to: maybeText,
  }),

  'proxmox.node': z.object({ name: text, version: text, in_cluster: z.boolean() }),
  'proxmox.storage': z.array(
    z.object({
      name: text,
      type: text,
      enabled: z.boolean(),
      active: z.boolean(),
      shared: z.boolean().optional(),
      content: z.unknown().optional(),
      size_bytes: count.nullable(),
      used_bytes: count.nullable(),
    }),
  ),
  'proxmox.guests': z.array(
    z.looseObject({ id: count, kind: guestKindSchema, name: maybeText, state: text, is_template: z.boolean() }),
  ),
};

/** It goes back to the machine as a parameter. The same as `JOURNAL_CURSOR` in `fleet-audit`, or that would refuse what Fleet kept. */
export const journalCursorPattern = '([a-su-z]=[0-9a-f]{1,32};){1,8}t=[0-9a-f]{1,13}(;[a-su-z]=[0-9a-f]{1,32}){0,8}';
export const journalCursor = z.string().regex(new RegExp(`^${journalCursorPattern}$`));
const span = z.object({ since: moment, until: moment });
const kernelMessage = z.object({
  kind: z.enum(kernelMessageKinds),
  subject: text,
  count,
  first_at: moment,
  last_at: moment,
  last_message: text,
});

/**
 * The checks that package A of phase 3 adds. An older program does not give them, and then `readAuditCheck` says `missing`. No command
 * and no value of an environment variable is ever in them without `hide_secrets`.
 */
const laterChecks = {
  'system.timezone': z.object({ name: text }),
  'system.last_start': z.object({ started_at: moment }),
  /** A copy of a virtual machine has the same one until somebody changes it. */
  'system.machine_id': z.object({ id: z.string().regex(/^[0-9a-f]{32}$/) }),
  /** What the role `logs` counted. The machine is without it while it sends its logs nowhere. */
  'services.log_delivery': z.object({
    servers: z
      .array(
        z.object({
          /** Such as `http://192.0.2.10:9427`. */
          address: text,
          waiting_bytes: count,
          waiting_since: moment.nullable(),
          /** Null until vlagent has run for an hour. */
          bytes_per_day: count.nullable(),
          /** Lines that were thrown away because the buffer was full. */
          overflow_bytes: count,
          overflow_at: moment.nullable(),
          /** Blocks of lines that the server refused for good. */
          refused_blocks: count,
          refused_at: moment.nullable(),
        }),
      )
      .max(mostServersInAudit),
    /** For each server. */
    buffer_bytes: count.nullable(),
    looked_at: moment.nullable(),
    /** When vlagent last answered. */
    answered_at: moment.nullable(),
    uploaded_until: moment.nullable(),
    /** When the journal had deleted lines that were not sent yet. */
    journal_gap_at: moment.nullable(),
    /** Against the log servers, when it was more than an hour. Less than 0 when it was behind. */
    clock_ahead_seconds: z.int().nullable(),
    clock_wrong_at: moment.nullable(),
    /** Lines that the journal refused, because one service wrote too many in a short time. */
    suppressed_lines: count,
    suppressed_at: moment.nullable(),
    suppressed_from: maybeText,
  }),

  /** Only on a physical machine. */
  'hardware.maker': z.object({ maker: maybeText, model: maybeText, serial: maybeText, bios_version: maybeText }),

  'network.interfaces': z.array(
    z.object({
      name: text,
      hardware_address: maybeText,
      is_up: z.boolean(),
      /** Null when the network card does not say, as most virtual ones. */
      megabits_per_second: count.nullable(),
    }),
  ),
  'network.routes': z.array(
    z.object({
      family: addressFamilySchema,
      /** A network such as `192.0.2.0/24`, or `default`. */
      destination: text,
      gateway: maybeText,
      interface: maybeText,
    }),
  ),
  'network.dns_servers': z.array(z.object({ address: text, interface: maybeText })),

  'software.packages': z.array(
    z.object({
      name: text,
      version: text,
      architecture: text,
      /** The origin of the package, such as `Ubuntu` or `Docker`. Null for one that no source has. */
      source: maybeText,
    }),
  ),
  /** Null for a program that is not installed. */
  'software.versions': z.object({ docker: maybeText, tailscale: maybeText, pulse_agent: maybeText }),

  'schedules.boot_services': z.array(z.object({ unit: text, description: maybeText })),
  'schedules.timers': z.array(
    z.object({ unit: text, starts: text, next_run_at: moment.nullable(), last_run_at: moment.nullable() }),
  ),
  'schedules.cron_jobs': z.array(z.object({ file: text, user: maybeText, schedule: text, command: text })),

  'containers.containers': z.array(
    z.object({
      name: text,
      image: text,
      /** The digest of the image, because a tag can move. */
      image_id: text,
      state: text,
      restart_policy: maybeText,
      ports: z.array(
        z.object({
          protocol: text,
          address: maybeText,
          port: port.nullable(),
          /** The number that the owner asked for. Null when Docker chose `port`, and missing from a program before 1.7.0. */
          requested_port: port.nullable().optional(),
          container_port: port,
        }),
      ),
      volumes: z.array(z.object({ source: text, target: text, is_read_only: z.boolean() })),
      networks: z.array(text),
      /** Only the names, never a value. */
      environment_names: z.array(text),
      compose_project: maybeText,
      /** The service of Swarm that it belongs to. Fleet never stops such a container. */
      swarm_service: maybeText,
    }),
  ),

  'updates.waiting': z.array(z.object({ name: text, installed: maybeText, available: text, is_security: z.boolean() })),
  'updates.lists': z.object({ refreshed_at: moment.nullable() }),
  'updates.held': z.array(text),
  /** What an installation that was cut off has left. */
  'updates.unfinished': z.object({ is_cut_off: z.boolean(), packages: z.array(text) }),
  'updates.paid_plan': z.object({ security_count: count }),
  'updates.restart': z.object({ needed: z.boolean(), reasons: z.array(text), since: moment.nullable() }),
  'updates.automatic_run': z.object({
    last_run_at: moment.nullable(),
    last_success_at: moment.nullable(),
    result: z.enum(['succeeded', 'failed']).nullable(),
    problem: maybeText,
  }),
  /** The name of a newer release of the system, or null. */
  'updates.release': z.object({ newer: maybeText }),

  /** The node's own firewall, which Fleet only shows. */
  'proxmox.firewall': z.object({
    is_on: z.boolean(),
    policy_in: maybeText,
    policy_out: maybeText,
    rules: z.array(
      z.object({
        /** Where the rule is written. */
        level: z.enum(['cluster', 'node', 'group', 'guest']),
        /** The number of the guest or the name of the group. */
        owner: maybeText,
        direction: text,
        action: text,
        enabled: z.boolean(),
        /** A ready-made rule of Proxmox, such as `Ping`, which stands for a protocol and ports. */
        macro: maybeText.optional(),
        icmp_type: maybeText.optional(),
        protocol: maybeText,
        source: maybeText,
        destination: maybeText,
        source_port: maybeText,
        destination_port: maybeText,
        interface: maybeText,
        comment: maybeText,
      }),
    ),
    /** Every guest of the node. Their rules are above. */
    guests: z
      .array(z.object({ id: count, is_on: z.boolean(), policy_in: maybeText, policy_out: maybeText }))
      .optional(),
  }),

  /** What is mounted now, last at each place, with image files too. */
  'kernel.mounts': z.array(
    z.object({
      mount_point: text,
      type: text,
      device: maybeText,
      /** Null when `/etc/fstab` does not say anything about the place. */
      wanted_read_only: z.boolean().nullable(),
      is_read_only: z.boolean(),
      is_stopped: z.boolean(),
    }),
  ),
  /** What each look at the messages of the kernel found, the oldest first. Only the central machine gives more than one. */
  'kernel.log': z.array(
    z.object({
      /** The position in the journal that it went on from. Null when it began anew, with the last 7 days. */
      after: journalCursor.nullable(),
      cursor: journalCursor.nullable(),
      since: moment,
      /** Everything up to here was read. */
      until: moment,
      /** It had no time or room for the rest. The next look goes on there. */
      is_behind: z.boolean(),
      first_at: moment.nullable(),
      /** The moment of the position that the journal does not have any more. */
      lost_since: moment.nullable(),
      /** How far back the journal reaches, for a look that began anew. Null when it is empty or nobody can tell. */
      oldest_at: moment.nullable(),
      /** What could not be read because the journal is damaged there. */
      gaps: z.array(span),
      messages: z.array(kernelMessage),
      /** Devices with a filesystem that was mounted, after the last sign that it stopped itself. */
      mounted: z.array(text),
    }),
  ),
  /** Not of `fleet-audit`: Fleet adds it up from all looks of the last 7 days. */
  'kernel.messages': z.array(kernelMessage),
  /** Since the last start. Only where the memory can report its errors. */
  'kernel.memory_errors': z.object({ corrected: count, uncorrected: count }),
  'kernel.temperatures': z.array(
    z.object({
      chip: text,
      label: text,
      degrees: z.number(),
      high: z.number().nullable(),
      critical: z.number().nullable(),
    }),
  ),
  'kernel.filesystem_errors': z.array(
    z.object({
      name: text,
      /** Of a ZFS pool. It keeps it under another name. */
      identifier: maybeText,
      type: text,
      device: maybeText,
      errors: count,
      last_error_at: moment.nullable(),
      lost_files: count,
      /** That of a ZFS pool, or `MISSING` for a Btrfs filesystem without one of its disks. */
      state: maybeText,
    }),
  ),
  'kernel.boot': z.object({
    id: text,
    started_at: moment,
    stopped_in_order: z.boolean().nullable(),
    /** The installer asked for this start. Missing in an older `fleet-audit`. */
    started_by_setup: z.boolean().optional(),
  }),

  'health.virtualization': z.object({ type: text, is_container: z.boolean() }),
  'health.disks': z.array(
    z.object({
      name: text,
      device: text,
      /** For `smartctl --device`. Null when it finds that out by itself. */
      device_type: maybeText,
      model: maybeText,
      serial: maybeText,
      size_bytes: count.nullable(),
      kind: z.enum(['hdd', 'ssd', 'nvme']).nullable(),
      state: z.enum(['read', 'asleep', 'off', 'unsupported', 'unreadable']),
      problem: maybeText,
      health: diskHealth.nullable(),
    }),
  ),
  'health.arrays': z.array(
    z.object({
      name: text,
      /** The UUID. Linux can give an array another number at a start. */
      identifier: maybeText,
      level: maybeText,
      is_running: z.boolean(),
      expected_members: count.nullable(),
      working_members: count.nullable(),
      failed: z.array(text),
      /** So many disks are gone that the kernel gave up. Only from Linux 6.12 on. */
      is_broken: z.boolean(),
      /** What the kernel does with it now, such as `recovery` or `check`. */
      work: maybeText,
      work_percent: z.number().nullable(),
      mismatches: count.nullable(),
    }),
  ),
  'health.scrubs': z.array(
    z.object({
      name: text,
      type: z.enum(['zfs', 'btrfs']),
      /** `replaced` when a rebuild took the place of the last scrub, so nobody knows when that was. */
      state: z.enum(['finished', 'running', 'stopped', 'rebuilding', 'replaced', 'never']),
      finished_at: moment.nullable(),
      errors: count.nullable(),
    }),
  ),
};

export const auditChecks = { ...presentChecks, ...laterChecks };
export type AuditCheckName = keyof typeof auditChecks;
export type AuditValue<Name extends AuditCheckName> = z.infer<(typeof auditChecks)[Name]>;

const auditSchema = z.looseObject({
  schema_version: z.literal(knownSchemaVersion),
  script_version: text.optional(),
  generated_at: moment.optional(),
  sections: z.record(text, z.record(text, z.unknown())),
});
export type Audit = z.infer<typeof auditSchema>;

/** Null for something else, or for an answer in a newer form. The checks themselves are examined one by one later. */
export const parseAudit = (answer: unknown): Audit | null => auditSchema.safeParse(answer).data ?? null;

export type AuditAnswer<Value> =
  /** All of it. */
  | { status: 'known'; value: Value }
  /** What is there is true, but something can be missing. Never take it for the whole. */
  | { status: 'partial'; value: Value; problems: string[] }
  | { status: 'unknown'; reason: string }
  /** The machine does not have it, such as Docker where it is not installed. */
  | { status: 'absent' }
  /** The program on the other side is too old to look for it. */
  | { status: 'missing' };

const answerSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('known'), value: z.unknown() }),
  z.object({ status: z.literal('partial'), value: z.unknown(), problems: z.array(text).default([]) }),
  z.object({ status: z.literal('unknown'), reason: text, detail: maybeText.optional() }),
]);

/** An older program can also leave out a part that Fleet needs. */
export const unexpectedAnswer = 'unexpected answer';

/** One check of an audit. A value in an unexpected form is `unknown`, and never taken for something that is right. */
export function readAuditCheck<Name extends AuditCheckName>(audit: Audit, name: Name): AuditAnswer<AuditValue<Name>> {
  const [section = '', check = ''] = name.split('.');
  const found = audit.sections[section]?.[check];
  if (found === undefined) return { status: 'missing' };
  const answer = answerSchema.safeParse(found).data;
  if (!answer) return { status: 'unknown', reason: unexpectedAnswer };
  if (answer.status === 'unknown') {
    if (answer.reason === absentReason) return { status: 'absent' };
    return { status: 'unknown', reason: answer.detail ? `${answer.reason}: ${answer.detail}` : answer.reason };
  }
  const value = auditChecks[name].safeParse(answer.value);
  if (!value.success) return { status: 'unknown', reason: unexpectedAnswer };
  const data = value.data as AuditValue<Name>;
  return answer.status === 'known'
    ? { status: 'known', value: data }
    : { status: 'partial', value: data, problems: answer.problems };
}
