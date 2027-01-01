import { monitoringServices, type IntegrationHealth, type MonitoringService } from '../../shared';
import type { Reader } from '../database/connection';
import { readIntegrationHealth } from './integrationHealth';
import { isPulseSetUp, type PulseSettings } from './pulseAccess';
import { isTailscaleSetUp, type TailscaleSettings } from './tailscaleAccess';

interface ServiceHealth extends IntegrationHealth {
  label: string;
  /** Without its access it is not read, which is no fault. */
  isSetUp: boolean;
}

/** How reading each service goes, for the pages that show its data. */
export function readServiceHealth(
  database: Reader,
  settings: PulseSettings & TailscaleSettings,
  now = new Date(),
): ServiceHealth[] {
  const isSetUp: Record<MonitoringService, boolean> = {
    pulse: isPulseSetUp(settings),
    tailscale: isTailscaleSetUp(settings),
    network: true,
    truenas: true,
  };
  return (Object.keys(monitoringServices) as MonitoringService[]).map((service) => ({
    ...readIntegrationHealth(database, service, now),
    label: monitoringServices[service],
    isSetUp: isSetUp[service],
  }));
}
