/**
 * Compatibility layer: the ACP client implementation now lives in
 * `@likewater/agents` (issue #36) so `@likewater/meta` can execute ACP handoffs
 * without depending on the CLI package. Existing CLI imports of
 * `./acp-client.js` keep working unchanged.
 */
export {
  AcpClient,
  AcpClientError,
  type AcpDelegateOptions,
  type AcpDelegateResult,
  type AcpDelegateToolCall,
  type AcpInitializeInfo,
  type AcpPermissionDecision,
  type AcpPermissionHandler,
  type AcpPermissionOptionInfo,
  type AcpPermissionRequest,
  type AcpPromptResponse,
  DEFAULT_ACP_TIMEOUT_MS,
  runAcpDelegate,
  splitAcpCommand,
} from "@likewater/agents";
