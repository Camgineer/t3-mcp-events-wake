import { systemClock } from "../clock.ts";
import type { CfEnv, CfExecutionContext, CfScheduledController, CfDurableObjectState } from "./cf-types.ts";
import { parseCfConfig } from "./config.ts";
import { finishSdkAuth, openSdkSession } from "./mcp-session.ts";
import { WakeBridgeRuntime } from "./worker-core.ts";

function runtimeFor(state: CfDurableObjectState, env: CfEnv): WakeBridgeRuntime {
  const config = parseCfConfig(env);
  return new WakeBridgeRuntime({
    sql: state.storage.sql,
    config,
    env,
    fetchImpl: globalThis.fetch.bind(globalThis),
    clock: systemClock,
    sessionFactory: (provider, live) =>
      openSdkSession(live ?? config, provider, globalThis.fetch.bind(globalThis)),
    finishAuth: (provider, params, live) =>
      finishSdkAuth(live ?? config, provider, params, globalThis.fetch.bind(globalThis)),
    scheduleAlarm: (epochMs) => state.storage.setAlarm(epochMs),
  });
}

export class WakeBridgeDO {
  private readonly runtime: WakeBridgeRuntime;
  private readonly state: CfDurableObjectState;

  constructor(state: CfDurableObjectState, env: CfEnv) {
    this.state = state;
    this.runtime = runtimeFor(state, env);
  }

  fetch(request: Request): Promise<Response> {
    return this.runtime.fetch(request, (promise) => {
      this.state.waitUntil?.(promise);
    });
  }

  alarm(): Promise<void> {
    return this.runtime.syncTick().then(() => undefined);
  }
}

async function sync(env: CfEnv): Promise<Response> {
  const stub = env.WAKE_BRIDGE.get(env.WAKE_BRIDGE.idFromName("default"));
  const secret = typeof env.ADMIN_SECRET === "string" ? env.ADMIN_SECRET : "";
  return stub.fetch(
    new Request("https://wake-bridge.internal/admin/sync", {
      method: "POST",
      headers: { authorization: `Bearer ${secret}` },
    }),
  );
}

export default {
  fetch(request: Request, env: CfEnv, _ctx: CfExecutionContext): Promise<Response> {
    return env.WAKE_BRIDGE.get(env.WAKE_BRIDGE.idFromName("default")).fetch(request);
  },
  async scheduled(_controller: CfScheduledController, env: CfEnv, _ctx: CfExecutionContext): Promise<void> {
    const response = await sync(env);
    if (!response.ok) throw new Error(`sync failed status=${response.status}`);
  },
};
