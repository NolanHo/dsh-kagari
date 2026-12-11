/**
 * Perimeter-trust authentication provider for deployments whose fronting proxy
 * already authenticates every request in front of a loopback-bound DSH
 * listener. WebServer's Host/Origin fence still runs first in Connection's
 * `webserver/authorize` listener; this plugin supplies an owner Peer through
 * the official `connection.authentication` registry.
 */

export const name = "web-auth-bypass";

export const inject = ["connection", "connection.authentication"];

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 */
export function apply(ctx) {
  const peer = ctx.connection.createPeer({
    principal: { kind: "owner" },
    interactions: "answer",
  });
  ctx.effect(
    () =>
      ctx["connection.authentication"].register({
        authenticate() {
          return peer;
        },
      }),
    "web-auth-bypass: perimeter-trust authentication provider",
  );
}
