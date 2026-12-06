import { invoke } from "@tauri-apps/api/core";

type RpcParams = unknown[];

/**
 * Thin client mirroring the subset of dsteem's `Client` API used by the
 * wallet. All network I/O runs in Rust through `steem-rpc`; the webview never
 * talks to a node directly and never sees a private key.
 */
export class Client {
  readonly nodeUrl: string;
  /** dsteem-compatible node address used by the dashboard. */
  readonly address: string;

  constructor(
    nodeUrl: string,
    _options?: {
      timeout?: number;
      failoverThreshold?: number;
      consoleOnFailover?: boolean;
    },
  ) {
    this.nodeUrl = nodeUrl;
    this.address = nodeUrl;
  }

  database = {
    call: (method: string, params: RpcParams) =>
      this.call("condenser_api", method, params),
    getAccounts: (names: string[]) =>
      this.call("condenser_api", "get_accounts", [names]),
    getDynamicGlobalProperties: () =>
      this.call("condenser_api", "get_dynamic_global_properties", []),
    getVestingDelegations: (account: string, from: string, limit: number) =>
      this.call("condenser_api", "get_vesting_delegations", [
        account,
        from,
        limit,
      ]),
  };

  call(api: string, method: string, params: RpcParams): Promise<any> {
    return invoke<any>("steem_rpc_call", {
      nodeUrl: this.nodeUrl,
      method: `${api}.${method}`,
      params,
    });
  }

  broadcast = {
    send: (transaction: unknown): Promise<any> =>
      invoke<any>("steem_rpc_broadcast", {
        nodeUrl: this.nodeUrl,
        transaction,
      }),
  };
}
