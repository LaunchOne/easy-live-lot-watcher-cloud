// Runs outside Railway. Only reads aggregate health; no auction API key is required.
export async function audit(env, storage, request = fetch) {
  let problem = "";
  try {
    const response = await request(new URL("/health/alerts", env.WATCHER_URL), {
      signal: AbortSignal.timeout(8000), cache: "no-store"
    });
    const data = await response.json();
    if (!response.ok || data.ok !== true || !Number.isFinite(data.checkedAt) ||
      Math.abs(Date.now() - data.checkedAt) > 90000) {
      problem = data.failedPushes || data.preflightFailures ? "Pushover delivery needs attention."
        : data.feedWarnings ? "A watched auction feed needs attention." : "Watcher health could not be verified.";
    }
  } catch {
    problem = "The cloud auction watcher could not be reached.";
  }
  const state = await storage.get("incident") || { failures: 0, notified: false };
  state.failures = problem ? state.failures + 1 : 0;
  const warn = state.failures >= 2 && !state.notified;
  const recover = !problem && state.notified;
  await storage.put("incident", state);
  if (!warn && !recover) return;
  const body = new URLSearchParams({
    token: env.PUSHOVER_APP_TOKEN, user: env.PUSHOVER_USER_KEY, priority: "1",
    title: warn ? "Auction Alerts needs attention" : "Auction Alerts restored",
    message: warn ? problem + " Check your auction directly." : "The independent check can verify alert monitoring again."
  });
  const response = await request("https://api.pushover.net/1/messages.json", {
    method: "POST", body, signal: AbortSignal.timeout(6000)
  });
  if (!response.ok || (await response.json()).status !== 1) throw new Error("External monitor push failed");
  await storage.put("incident", { ...state, notified: warn });
}

export class HealthMonitor {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.pending = null;
  }

  async fetch() {
    this.pending ||= audit(this.env, this.ctx.storage).finally(() => { this.pending = null; });
    await this.pending;
    return new Response("ok");
  }
}

export default {
  async scheduled(_event, env) {
    const id = env.MONITOR.idFromName("auction-health");
    const result = await env.MONITOR.get(id).fetch("https://internal/check");
    if (!result.ok) throw new Error("Independent audit failed");
  }
};
