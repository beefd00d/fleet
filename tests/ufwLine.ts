import type { UfwRule } from '../src/shared';

/** The family, then what UFW writes after "### tuple ###". */
export function readUfwLine(line: string): UfwRule {
  const fields = line.split(' ');
  const [family, action = '', protocol = '', toPort = '', toAddress = '', fromPort = '', fromAddress = ''] = fields;
  const route = fields.at(-1) ?? '';
  return {
    family: family === 'ipv6' ? 'ipv6' : 'ipv4',
    action: action.replace('route:', ''),
    direction: action.startsWith('route:') ? 'routed' : 'in',
    protocol,
    to_address: toAddress,
    to_port: toPort,
    to_application: fields.length > 8 ? (fields[7] ?? null) : null,
    from_address: fromAddress,
    from_port: fromPort,
    from_application: null,
    interface_in: route.startsWith('in_') ? route.slice('in_'.length) : null,
    interface_out: null,
    log: null,
    comment: '',
  };
}
