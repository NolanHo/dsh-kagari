/** Host core: socket and in-process native clients shared by the plugin and its host service. */

export {
  ShelloutClient,
  ShelloutRpcError,
  type ClientOptions,
  type ShelloutRequestOptions,
  type ShelloutRpcClient,
} from "./client.js";
export {
  NativeShelloutClient,
  isNativeAddonAvailable,
  resolveDefaultSupBinaryPath,
  type NativeClientOptions,
} from "./native-client.js";
