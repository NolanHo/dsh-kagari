/**
 * How the client reaches the service: one unix-domain socket.
 *
 * Remote execution no longer uses a command transport. The service owns ssh
 * and every remote call is a short request; the host plugin only speaks to
 * the local service.
 */
import net from "node:net";
import type { Duplex } from "node:stream";

/** Transport selection. */
export type TransportOptions = { readonly kind: "socket"; readonly path: string };

/**
 * Open the socket transport.
 * @param options - socket path.
 * @param timeoutMs - bound on connect.
 * @returns a duplex carrying protocol frames.
 */
export async function openTransport(options: TransportOptions, timeoutMs: number): Promise<Duplex> {
  return await new Promise<Duplex>((resolve, reject) => {
    const socket = net.connect(options.path);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`runner socket ${options.path} did not accept within ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref();
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.removeAllListeners("error");
      resolve(socket);
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      socket.destroy();
      reject(
        new Error(`runner socket ${options.path} unreachable: ${error.code ?? error.message}`),
      );
    });
  });
}
