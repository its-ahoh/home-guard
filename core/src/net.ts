import { createSocket } from 'node:dgram';
import { networkInterfaces } from 'node:os';

/**
 * This machine's address on the home network, for the pairing link: the one it reaches other
 * networks from. The first address in the list can belong to Docker on a NAS.
 */
export async function lanAddress(): Promise<string> {
  const socket = createSocket('udp4');
  try {
    // Connecting a UDP socket only picks a route. Nothing is sent. 192.0.2.1 is reserved for examples.
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject);
      socket.connect(9, '192.0.2.1', resolve);
    });
    return socket.address().address;
  } catch {
    // No route out: use the first address there is.
  } finally {
    socket.close();
  }
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) return a.address;
  }
  return 'localhost';
}
