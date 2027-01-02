import { z } from 'zod';

// Every list of allowed values in the database. The schema builds its constraints from these lists, so adding a
// value here needs a migration.

export const machineKinds = ['vps', 'dedicated', 'network_device', 'sftp', 'other'] as const;
export const machineKindSchema = z.enum(machineKinds);
export type MachineKind = z.infer<typeof machineKindSchema>;

// What runs inside a Proxmox node: virtual machines and LXC containers.
export const guestKinds = ['vm', 'lxc'] as const;
export const guestKindSchema = z.enum(guestKinds);
export type GuestKind = z.infer<typeof guestKindSchema>;

export const hostingKinds = ['provider', 'home'] as const;
export const hostingKindSchema = z.enum(hostingKinds);
export type HostingKind = z.infer<typeof hostingKindSchema>;

export const machineLifecycles = [
  'unassigned',
  'awaiting_ip',
  'draft',
  'bootstrapping',
  'active',
  'failed',
  'retired',
] as const;
export const machineLifecycleSchema = z.enum(machineLifecycles);
export type MachineLifecycle = z.infer<typeof machineLifecycleSchema>;
/** A first setup can start, or start again. */
export const lifecyclesToSetUp: readonly MachineLifecycle[] = ['draft', 'failed'];

export const manageLevels = ['record', 'monitor', 'manage'] as const;
export const manageLevelSchema = z.enum(manageLevels);
export type ManageLevel = z.infer<typeof manageLevelSchema>;

export const virtualizationKinds = ['kvm', 'lxc', 'bare_metal', 'other'] as const;
export const virtualizationKindSchema = z.enum(virtualizationKinds);
export type VirtualizationKind = z.infer<typeof virtualizationKindSchema>;

export const specsSources = ['detected', 'none'] as const;
export const specsSourceSchema = z.enum(specsSources);
export type SpecsSource = z.infer<typeof specsSourceSchema>;

export const trafficCountingMethods = ['unknown', 'in_and_out', 'out_only', 'larger_of_in_or_out'] as const;
export const trafficCountingMethodSchema = z.enum(trafficCountingMethods);
export type TrafficCountingMethod = z.infer<typeof trafficCountingMethodSchema>;

export const healthStatuses = ['at_risk', 'down', 'warning', 'unknown', 'healthy'] as const;
export const healthStatusSchema = z.enum(healthStatuses);
export type HealthStatus = z.infer<typeof healthStatusSchema>;

export const addressFamilies = ['ipv4', 'ipv6'] as const;
export const addressFamilySchema = z.enum(addressFamilies);
export type AddressFamily = z.infer<typeof addressFamilySchema>;

export const addressScopes = ['public', 'tailnet', 'lan', 'private'] as const;
export const addressScopeSchema = z.enum(addressScopes);
export type AddressScope = z.infer<typeof addressScopeSchema>;

// Used wherever a value was either read from a machine or typed by the owner.
export const valueSources = ['detected', 'entered'] as const;
export const valueSourceSchema = z.enum(valueSources);
export type ValueSource = z.infer<typeof valueSourceSchema>;

/** The databases on the central machine that can say where an address is. The first one needs no key. */
export const fallbackDatabases = ['db-ip', 'geolite2'] as const;
export const fallbackDatabaseSchema = z.enum(fallbackDatabases);
export type FallbackDatabase = z.infer<typeof fallbackDatabaseSchema>;

/** Who said where an address is. */
export const lookupSources = [...fallbackDatabases, 'iplocate'] as const;
export const lookupSourceSchema = z.enum(lookupSources);
export type LookupSource = z.infer<typeof lookupSourceSchema>;

export const addressStatuses = ['active', 'missing'] as const;
export const addressStatusSchema = z.enum(addressStatuses);
export type AddressStatus = z.infer<typeof addressStatusSchema>;

// Why Fleet thinks that a private address has a certain use. See "Addresses" in docs/data-model.md.
export const addressEvidences = [
  'cloud_init_anchor',
  'cloud_init_private',
  'shared_interface',
  'separate_interface',
] as const;
export const addressEvidenceSchema = z.enum(addressEvidences);
export type AddressEvidence = z.infer<typeof addressEvidenceSchema>;

export const sshMethods = ['password', 'fleet_key'] as const;
export const sshMethodSchema = z.enum(sshMethods);
export type SshMethod = z.infer<typeof sshMethodSchema>;

export const sshAccessStatuses = ['untested', 'working', 'refused', 'unreachable', 'host_key_changed'] as const;
export const sshAccessStatusSchema = z.enum(sshAccessStatuses);
export type SshAccessStatus = z.infer<typeof sshAccessStatusSchema>;

export const fleetKeyTypes = ['ed25519', 'rsa4096'] as const;
export const fleetKeyTypeSchema = z.enum(fleetKeyTypes);
export type FleetKeyType = z.infer<typeof fleetKeyTypeSchema>;

export const linkMatchMethods = ['auto', 'manual'] as const;
export const linkMatchMethodSchema = z.enum(linkMatchMethods);
export type LinkMatchMethod = z.infer<typeof linkMatchMethodSchema>;

export const discoveredItemStatuses = ['new', 'linked', 'ignored'] as const;
export const discoveredItemStatusSchema = z.enum(discoveredItemStatuses);
export type DiscoveredItemStatus = z.infer<typeof discoveredItemStatusSchema>;

export const expectationAuthors = ['setup', 'owner'] as const;
export const expectationAuthorSchema = z.enum(expectationAuthors);
export type ExpectationAuthor = z.infer<typeof expectationAuthorSchema>;

export const checkStatuses = ['ok', 'changed', 'unknown'] as const;
export const checkStatusSchema = z.enum(checkStatuses);
export type CheckStatus = z.infer<typeof checkStatusSchema>;

export const checkSeverities = ['critical', 'warning', 'notice'] as const;
export const checkSeveritySchema = z.enum(checkSeverities);
export type CheckSeverity = z.infer<typeof checkSeveritySchema>;

export const notificationKinds = ['finding', 'recovery', 'daily_summary', 'test'] as const;
export type NotificationKind = (typeof notificationKinds)[number];

export const systemSections = [
  'system',
  'hardware',
  'disks',
  'filesystems',
  'network',
  'firewall',
  'open_ports',
  'accounts',
  'software',
  'services_and_schedules',
  'containers',
] as const;
export const systemSectionSchema = z.enum(systemSections);
export type SystemSection = z.infer<typeof systemSectionSchema>;

export const firewallTypes = ['ufw', 'proxmox', 'none'] as const;
export const firewallTypeSchema = z.enum(firewallTypes);
export type FirewallType = z.infer<typeof firewallTypeSchema>;

export const monitorTypes = ['http', 'tcp', 'ping'] as const;
export const monitorTypeSchema = z.enum(monitorTypes);
export type MonitorType = z.infer<typeof monitorTypeSchema>;

export const monitorExpectations = ['up', 'closed'] as const;
export const monitorExpectationSchema = z.enum(monitorExpectations);
export type MonitorExpectation = z.infer<typeof monitorExpectationSchema>;

export const monitorAddressFamilies = ['ipv4', 'ipv6', 'both'] as const;
export const monitorAddressFamilySchema = z.enum(monitorAddressFamilies);
export type MonitorAddressFamily = z.infer<typeof monitorAddressFamilySchema>;

/** `partial` is one that only some places cannot reach, and `unknown` one that no place could check. */
export const monitorStates = ['up', 'partial', 'down', 'unknown'] as const;
export type MonitorState = (typeof monitorStates)[number];

export const reachKinds = ['internet', 'tailnet'] as const;
export const reachKindSchema = z.enum(reachKinds);
export type ReachKind = z.infer<typeof reachKindSchema>;

export const dnsRecordOwners = ['fleet', 'external'] as const;
export const dnsRecordOwnerSchema = z.enum(dnsRecordOwners);
export type DnsRecordOwner = z.infer<typeof dnsRecordOwnerSchema>;

export const dnsAddressModes = ['primary', 'specific'] as const;
export const dnsAddressModeSchema = z.enum(dnsAddressModes);
export type DnsAddressMode = z.infer<typeof dnsAddressModeSchema>;

export const dnsChangeResults = ['pending', 'succeeded', 'failed'] as const;
export const dnsChangeResultSchema = z.enum(dnsChangeResults);
export type DnsChangeResult = z.infer<typeof dnsChangeResultSchema>;

/** Who gets and renews the certificate of a name: Fleet, or whatever the owner has set up for it. */
export const httpsKeepers = ['fleet', 'elsewhere'] as const;

export const certificateStatuses = ['pending', 'active', 'renewing', 'failed', 'retired'] as const;
export const certificateStatusSchema = z.enum(certificateStatuses);
export type CertificateStatus = z.infer<typeof certificateStatusSchema>;

export const certificateDeliveryMethods = ['dokploy', 'files'] as const;
export const certificateDeliveryMethodSchema = z.enum(certificateDeliveryMethods);
export type CertificateDeliveryMethod = z.infer<typeof certificateDeliveryMethodSchema>;

/** What answers on the web ports of a machine without Dokploy, and is told to read a new certificate. */
export const certificateProxies = ['caddy', 'nginx'] as const;

export const scheduleRunResults = ['running', 'succeeded', 'failed', 'skipped'] as const;
export const scheduleRunResultSchema = z.enum(scheduleRunResults);
export type ScheduleRunResult = z.infer<typeof scheduleRunResultSchema>;

/** `interrupted` when Fleet was stopped during it. */
export const pollStates = ['succeeded', 'failed', 'skipped', 'interrupted'] as const;
export type PollState = (typeof pollStates)[number];

export const benchmarkTriggers = ['schedule', 'manual', 'setup'] as const;
export const benchmarkTriggerSchema = z.enum(benchmarkTriggers);
export type BenchmarkTrigger = z.infer<typeof benchmarkTriggerSchema>;

export const benchmarkStatuses = ['ok', 'skipped', 'failed'] as const;
export const benchmarkStatusSchema = z.enum(benchmarkStatuses);
export type BenchmarkStatus = z.infer<typeof benchmarkStatusSchema>;

export const serviceSources = ['dokploy', 'container', 'truenas'] as const;
export const serviceSourceSchema = z.enum(serviceSources);
export type ServiceSource = z.infer<typeof serviceSourceSchema>;

export const serviceTypes = ['application', 'compose', 'database', 'container'] as const;
export const serviceTypeSchema = z.enum(serviceTypes);
export type ServiceType = z.infer<typeof serviceTypeSchema>;

export const jobStatuses = ['queued', 'running', 'succeeded', 'failed', 'cancelled'] as const;
export const jobStatusSchema = z.enum(jobStatuses);
export type JobStatus = z.infer<typeof jobStatusSchema>;

export const jobStepStatuses = ['pending', 'running', 'succeeded', 'failed', 'skipped'] as const;
export const jobStepStatusSchema = z.enum(jobStepStatuses);
export type JobStepStatus = z.infer<typeof jobStepStatusSchema>;

export const guideStepStatuses = ['open', 'completed', 'skipped', 'overridden'] as const;
export const guideStepStatusSchema = z.enum(guideStepStatuses);
export type GuideStepStatus = z.infer<typeof guideStepStatusSchema>;
