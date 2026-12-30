import type { ServerRequest } from 'srvx';

/**
 * The address the connection came from. The server fills in `ip` from the socket. It uses `X-Forwarded-For` only
 * with the option `trustProxy`, which must stay off: anyone can send that header.
 */
export const peerAddressOf = (request: Request): string | undefined => (request as ServerRequest).ip;
