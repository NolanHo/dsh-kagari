/**
 * Disable the upstream DSH browser-token fence for deployments whose perimeter
 * already authenticates every request (Caddy Basic Auth in front of the
 * loopback-bound dsh listener). The Host/Origin fence still runs first; this
 * plugin only turns an authentication rejection (401) into the existing
 * owner browser peer.
 */

export const name = "dsh-web-personal/auth-bypass";

export const inject = ["connection"];

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 */
export function apply(ctx) {
  const connection = ctx.get("connection");
  if (connection === undefined) return;

  const originalAdmit = connection.admit.bind(connection);
  const originalAuthorizeIndex = connection.authorizeIndex.bind(connection);
  const originalAuthenticatedUrl = connection.authenticatedUrl.bind(connection);

  const admit = (request) => {
    const result = originalAdmit(request);
    if ("rejection" in result && result.rejection === 401) {
      return { peer: connection.browserPeer };
    }
    return result;
  };
  const authorizeIndex = () => true;
  const authenticatedUrl = (baseUrl) => baseUrl;

  connection.admit = admit;
  connection.authorizeIndex = authorizeIndex;
  connection.authenticatedUrl = authenticatedUrl;

  ctx.effect(
    () => () => {
      if (connection.admit === admit) connection.admit = originalAdmit;
      if (connection.authorizeIndex === authorizeIndex)
        connection.authorizeIndex = originalAuthorizeIndex;
      if (connection.authenticatedUrl === authenticatedUrl)
        connection.authenticatedUrl = originalAuthenticatedUrl;
    },
    "web-personal/auth-bypass: restore connection authentication",
  );
}
