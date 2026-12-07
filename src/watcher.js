import { dueStage, liveDistance } from "./easy-live.js";

const TEN_MINUTES = 10 * 60 * 1000;
const POST_START_FEED_GRACE_MS = 10 * 60 * 1000;
const FAILURE_CONFIRMATION_COUNT = 2;

function alertKey(auctionKey, lot, stage) {
  return `${auctionKey}::${lot}::${Number(stage)}`;
}

function formatTimedStage(seconds) {
  if (seconds < 60) return `${seconds} second${seconds === 1 ? "" : "s"}`;
  const minutes = seconds / 60;
  return `${Number.isInteger(minutes) ? minutes : minutes.toFixed(1)} minute${minutes === 1 ? "" : "s"}`;
}

export class Watcher {
  constructor({ store, monitor, pushover, pollIntervalMs = 30000, checkTimeoutMs = 180000, now = () => Date.now() }) {
    this.store = store;
    this.monitor = monitor;
    this.pushover = pushover;
    this.pollIntervalMs = pollIntervalMs;
    this.checkTimeoutMs = checkTimeoutMs;
    this.now = now;
    this.timer = null;
    this.running = false;
    this.lastLoopAt = null;
    this.lastLoopCompletedAt = null;
    this.lastProgressAt = null;
    this.currentAuctionKey = "";
    this.currentCheckStartedAt = null;
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.run().catch((error) => console.error("Watcher loop failed", error)), this.pollIntervalMs);
    this.timer.unref?.();
    this.run().catch((error) => console.error("Initial watcher loop failed", error));
  }

  async stop() {
    this.stopping = true;
    clearInterval(this.timer);
    this.timer = null;
    await this.monitor.stop();
  }

  async run() {
    if (this.running) return;
    this.running = true;
    this.lastLoopAt = this.now();
    this.lastProgressAt = this.lastLoopAt;
    try {
      for (const auction of Object.values(this.store.state.auctions)) {
        if (!auction.lots?.length) continue;
        if (this.stopping) break;
        await this.checkAuction(auction);
      }
      this.lastLoopCompletedAt = this.now();
    } finally {
      this.running = false;
    }
  }

  async checkAuction(auction) {
    const previous = this.store.state.runtime[auction.auctionKey] || {};
    if (previous.monitoringComplete && previous.configUpdatedAt === auction.updatedAt) return;
    try {
      this.currentAuctionKey = auction.auctionKey;
      this.currentCheckStartedAt = this.now();
      this.lastProgressAt = this.currentCheckStartedAt;
      const rawSnapshot = await this.monitorWithTimeout(auction);
      const snapshot = this.confirmTerminalLots(rawSnapshot, previous);
      if (this.stopping) return;
      const terminalLots = this.terminalLots(auction, snapshot);
      await this.store.mutate(async (state) => {
        if (state.auctions[auction.auctionKey] !== auction || this.stopping) return;
        const validFeed = auction.mode === "timed"
          ? snapshot.lots?.some(lot => Number.isFinite(lot.deadlineMs) || lot.confirmedEnded)
          : Boolean(snapshot.currentLot);
        const missingLotNumbers = (snapshot.lots || []).filter(lot => lot.unavailable ||
          (!lot.ended && !Number.isFinite(lot.deadlineMs) && (previous.missingLotNumbers?.includes(lot.lot) ||
            previous.lots?.some(old => old.lot === lot.lot && Number.isFinite(old.deadlineMs)))))
          .map(lot => lot.lot);
        const liveFeedDue = previous.lastValidFeedAt || previous.currentLot ||
          (Number.isFinite(snapshot.startsAtMs) && this.now() >= snapshot.startsAtMs + POST_START_FEED_GRACE_MS);
        const missingFeed = !snapshot.auctionEnded && (auction.mode === "live"
          ? liveFeedDue && !snapshot.currentLot : missingLotNumbers.length > 0);
        state.runtime[auction.auctionKey] = {
          ...snapshot,
          auctionKey: auction.auctionKey,
          lastCheckedAt: this.now(),
          lastSuccessAt: this.now(),
          lastValidFeedAt: validFeed ? this.now() : previous.lastValidFeedAt || null,
          missingLotNumbers,
          missingFeedChecks: missingFeed ? Number(previous.missingFeedChecks || 0) + 1 : 0,
          error: "",
          configUpdatedAt: auction.updatedAt,
          monitoringComplete: Boolean(snapshot.auctionEnded || terminalLots.size === auction.lots.length)
        };
        if (!missingFeed) await this.recoverIncident(state, auction);
        await this.evaluateAlerts(state, auction, snapshot);
        await this.evaluatePreAuctionReadiness(state, auction, snapshot);
        if (missingFeed && state.readiness[auction.auctionKey]?.status !== "warning") {
          const problem = auction.mode === "timed"
            ? `No verified countdown for watched lots ${missingLotNumbers.join(", ")}.`
            : "The current live lot could not be verified.";
          await this.recordFailure(state, auction, new Error(problem));
        }
        await this.preflight(state, auction, snapshot);
        await this.checkReceipts(state, auction);
        if (missingFeed && state.runtime[auction.auctionKey].missingFeedChecks >= 2) {
          await this.resetAuctionPages(auction.auctionKey);
        }
        const auctionRemoved = this.retireTerminalLots(state, auction, terminalLots, snapshot);
        if (auctionRemoved) {
          await this.monitor.closeAuction(auction.auctionKey);
          await this.monitor.closeAuction(`${auction.auctionKey}:catalogue`);
          await this.monitor.closeAuction(`${auction.auctionKey}:live`);
        }
      });
    } catch (error) {
      if (this.stopping || this.store.state.auctions[auction.auctionKey] !== auction) return;
      await this.resetAuctionPages(auction.auctionKey);
      await this.handleFailure(auction, error);
    } finally {
      this.currentAuctionKey = "";
      this.currentCheckStartedAt = null;
      this.lastProgressAt = this.now();
    }
  }

  async monitorWithTimeout(auction) {
    let timer = null;
    const monitoring = auction.mode === "timed"
      ? this.monitor.timedAuction(auction)
      : this.monitor.liveAuction(auction);
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error(
          `Auction page check timed out after ${Math.max(1, Math.ceil(this.checkTimeoutMs / 1000))} seconds. The stalled page was reset and monitoring will retry automatically.`
        );
        error.code = "AUCTION_CHECK_TIMEOUT";
        reject(error);
      }, this.checkTimeoutMs);
    });
    try {
      return await Promise.race([monitoring, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  async resetAuctionPages(auctionKey) {
    await Promise.allSettled([
      this.monitor.closeAuction(auctionKey),
      this.monitor.closeAuction(`${auctionKey}:catalogue`),
      this.monitor.closeAuction(`${auctionKey}:live`)
    ]);
  }

  isComplete(auction, snapshot) {
    if (snapshot.auctionEnded) return true;
    const trackedCount = auction.lots?.length || snapshot.lots?.length || 0;
    return Boolean(trackedCount && this.terminalLots(auction, snapshot).size === trackedCount);
  }

  terminalLots(auction, snapshot) {
    if (snapshot.auctionEnded) return new Set((auction.lots || []).map((lot) => lot.lot));
    if (auction.mode === "timed") {
      return new Set((snapshot.lots || [])
        .filter((lot) => lot.confirmedEnded || Number(lot.expiredChecks || 0) >= 2)
        .map((lot) => lot.lot));
    }
    if (!snapshot.currentLot) return new Set();
    return new Set((auction.lots || []).filter((watched) => {
      const remaining = liveDistance(snapshot.currentLot, watched.lot, snapshot.order);
      return Number.isFinite(remaining) && remaining < 0;
    }).map((watched) => watched.lot));
  }

  retireTerminalLots(state, auction, terminalLots, snapshot) {
    if (!terminalLots.size) return false;
    state.completedLots ||= {};
    state.completedLots[auction.auctionKey] ||= {};
    for (const lot of terminalLots) {
      state.completedLots[auction.auctionKey][lot] = {
        completedAt: this.now(),
        configUpdatedAt: auction.updatedAt,
        mode: auction.mode
      };
      for (const key of Object.keys(state.alerts)) {
        if (key.startsWith(`${auction.auctionKey}::${lot}::`)) delete state.alerts[key];
      }
    }
    const storedAuction = state.auctions[auction.auctionKey];
    if (storedAuction) storedAuction.lots = storedAuction.lots.filter((lot) => !terminalLots.has(lot.lot));
    const auctionRemoved = Boolean(snapshot.auctionEnded || !storedAuction?.lots?.length);
    if (auctionRemoved) {
      state.completedAuctions ||= {};
      state.completedAuctions[auction.auctionKey] = {
        completedAt: this.now(),
        configUpdatedAt: auction.updatedAt,
        mode: auction.mode
      };
      delete state.auctions[auction.auctionKey];
      delete state.runtime[auction.auctionKey];
      delete state.incidents[auction.auctionKey];
      delete state.readiness?.[auction.auctionKey];
      delete state.preflights?.[auction.auctionKey];
      this.store.event("monitoring-complete", { auctionKey: auction.auctionKey, label: auction.label });
    } else {
      this.store.event("completed-lots-removed", {
        auctionKey: auction.auctionKey,
        lots: Array.from(terminalLots),
        remainingLots: storedAuction.lots.length
      });
    }
    return auctionRemoved;
  }

  confirmTerminalLots(snapshot, previous) {
    if (snapshot.mode !== "timed") return snapshot;
    const priorLots = new Map((previous.lots || []).map((lot) => [lot.lot, lot]));
    return {
      ...snapshot,
      lots: (snapshot.lots || []).map((lot) => {
        const prior = priorLots.get(lot.lot);
        const sameExpiredDeadline = lot.ended && !lot.confirmedEnded && Number.isFinite(lot.deadlineMs) &&
          Number(prior?.deadlineMs) === Number(lot.deadlineMs);
        return {
          ...lot,
          expiredChecks: lot.confirmedEnded ? 0
            : sameExpiredDeadline ? Number(prior?.expiredChecks || 0) + 1
              : lot.ended && Number.isFinite(lot.deadlineMs) ? 1 : 0
        };
      })
    };
  }

  async evaluateAlerts(state, auction, snapshot) {
    if (snapshot.auctionEnded) return;
    if (auction.mode === "timed") await this.evaluateTimed(state, auction, snapshot);
    else await this.evaluateLive(state, auction, snapshot);
  }

  async evaluateTimed(state, auction, snapshot) {
    for (const watched of auction.lots) {
      const lot = snapshot.lots.find((candidate) => candidate.lot === watched.lot);
      if (!lot || lot.ended || !Number.isFinite(lot.deadlineMs)) continue;
      const remainingSeconds = Math.ceil((lot.deadlineMs - this.now()) / 1000);
      if (remainingSeconds <= 0) continue;
      const processed = new Set(watched.stages.filter(stage => {
        const record = state.alerts[alertKey(auction.auctionKey, watched.lot, stage)];
        return record && record.status !== "pending";
      }));
      const stage = dueStage(watched.stages, remainingSeconds, processed);
      if (stage === null) continue;
      for (const skipped of watched.stages.filter((candidate) => candidate > stage && candidate >= remainingSeconds)) {
        const key = alertKey(auction.auctionKey, watched.lot, skipped);
        if (!state.alerts[key] || state.alerts[key].status === "pending") {
          state.alerts[key] = { status: "skipped", at: this.now() };
        }
      }
      await this.sendStage(state, auction, watched, stage, { deadlineMs: lot.deadlineMs }, {
        title: `Lot ${watched.lot} ends in about ${formatTimedStage(stage)}`,
        message: `${snapshot.label || auction.label}${lot.description ? "\n" + lot.description : ""}`,
        url: lot.url || watched.url || auction.url,
        acknowledgeFor: watched.mustBid ? Math.min(remainingSeconds, 120) : 0
      });
    }
  }

  async evaluateLive(state, auction, snapshot) {
    if (!snapshot.currentLot) return;
    for (const watched of auction.lots) {
      const remaining = liveDistance(snapshot.currentLot, watched.lot, snapshot.order);
      if (!Number.isFinite(remaining) || remaining < 0) continue;
      const processed = new Set(watched.stages.filter(stage => {
        const record = state.alerts[alertKey(auction.auctionKey, watched.lot, stage)];
        return record && record.status !== "pending";
      }));
      const stage = dueStage(watched.stages, remaining, processed);
      if (stage === null) continue;
      for (const skipped of watched.stages.filter((candidate) => candidate > stage && candidate >= remaining)) {
        const key = alertKey(auction.auctionKey, watched.lot, skipped);
        if (!state.alerts[key] || state.alerts[key].status === "pending") {
          state.alerts[key] = { status: "skipped", at: this.now() };
        }
      }
      await this.sendStage(state, auction, watched, stage, { currentLot: snapshot.currentLot }, {
        title: remaining === 0 ? `Lot ${watched.lot} is live now` : `Lot ${watched.lot} is ${remaining} lot${remaining === 1 ? "" : "s"} away`,
        message: snapshot.label || auction.label,
        url: snapshot.bidLiveUrl || auction.bidLiveUrl || auction.url,
        acknowledgeFor: watched.mustBid ? 30 : 0
      });
    }
  }

  async sendStage(state, auction, watched, stage, observation, payload) {
    const key = alertKey(auction.auctionKey, watched.lot, stage);
    const attempts = (state.alerts[key]?.attempts || 0) + 1;
    state.alerts[key] = { status: "pending", at: this.now(), attempts, ...observation };
    // This runs inside the store's serialized mutation. Checkpoint before the network call.
    await this.store.save();
    if (observation.deadlineMs <= this.now() || this.stopping) return;
    this.lastProgressAt = this.now();
    let result;
    const detail = { mode: auction.mode, auctionKey: auction.auctionKey, lot: watched.lot, stage, ...observation };
    try {
      result = await this.pushover.send(payload);
    } catch (error) {
      state.alerts[key].lastFailedAt = this.now();
      this.store.event("alert-failed", { ...detail, error: error.message }, "error");
      return;
    }
    const sentAt = this.now();
    const pushoverRequest = String(result?.request || "");
    state.alerts[key] = { status: "sent", sentAt, pushoverRequest, ...observation };
    if (result?.receipt) {
      state.alerts[key].receipt = result.receipt;
      state.alerts[key].receiptExpiresAt = sentAt + payload.acknowledgeFor * 1000;
    }
    this.store.event("alert-sent", { ...detail, acceptedAt: sentAt, pushoverAccepted: true, pushoverRequest });
    await this.store.save();
  }

  async checkReceipts(state, auction) {
    for (const [key, alert] of Object.entries(state.alerts)) {
      if (!key.startsWith(auction.auctionKey + "::") || !alert.receipt || alert.acknowledgement) continue;
      this.lastProgressAt = this.now();
      try {
        const receipt = await this.pushover.receipt(alert.receipt);
        if (receipt.acknowledged) alert.acknowledgement = "acknowledged";
        else if (receipt.expired) alert.acknowledgement = "expired";
      } catch {
        if (this.now() >= alert.receiptExpiresAt + TEN_MINUTES) alert.acknowledgement = "unknown";
      }
      if (alert.acknowledgement) this.store.event("push-receipt", { key, outcome: alert.acknowledgement });
    }
  }

  async preflight(state, auction, snapshot) {
    if (snapshot.auctionEnded || snapshot.currentLot) return;
    const startsAt = snapshot.startsAtMs;
    if (!Number.isFinite(startsAt) || startsAt <= this.now() || startsAt - this.now() > 15 * 60000) return;
    const record = state.preflights ||= {};
    if (record[auction.auctionKey]?.startsAt === startsAt && record[auction.auctionKey].acceptedAt) return;
    try {
      await this.pushover.send({ title: "Pre-sale push test", message: `${auction.label}: ${auction.lots.length} watched lot(s) saved in the cloud. This is a test alert.`, url: auction.url });
      record[auction.auctionKey] = { startsAt, acceptedAt: this.now() };
      this.store.event("pre-sale-test-accepted", { auctionKey: auction.auctionKey });
    } catch (error) {
      record[auction.auctionKey] = { startsAt, failedAt: this.now() };
      this.store.event("pre-sale-test-failed", { auctionKey: auction.auctionKey, error: error.message }, "error");
    }
  }

  async evaluatePreAuctionReadiness(state, auction, snapshot) {
    if (auction.mode !== "live") return;
    state.readiness ||= {};
    const existing = state.readiness[auction.auctionKey] || {};
    const now = this.now();
    const startsAtMs = snapshot.startsAtMs === null || snapshot.startsAtMs === undefined || snapshot.startsAtMs === ""
      ? Number.NaN : Number(snapshot.startsAtMs);
    if (snapshot.auctionEnded) {
      state.readiness[auction.auctionKey] = { ...existing, status: "complete", checkedAt: now, startsAtMs: Number.isFinite(startsAtMs) ? startsAtMs : null };
      return;
    }
    if (snapshot.currentLot) {
      const recovered = existing.status === "warning";
      state.readiness[auction.auctionKey] = { status: "ready", checkedAt: now, startsAtMs: Number.isFinite(startsAtMs) ? startsAtMs : existing.startsAtMs || null };
      if (recovered) this.store.event("pre-auction-feed-ready", { auctionKey: auction.auctionKey, currentLot: snapshot.currentLot });
      return;
    }
    if (!Number.isFinite(startsAtMs)) {
      state.readiness[auction.auctionKey] = { ...existing, status: "scheduled", checkedAt: now, startsAtMs: null };
      return;
    }
    const warningDue = now >= startsAtMs + POST_START_FEED_GRACE_MS;
    const sameStart = Number(existing.startsAtMs) === startsAtMs;
    if (!warningDue) {
      state.readiness[auction.auctionKey] = { status: "scheduled", checkedAt: now, startsAtMs };
      return;
    }
    if (sameStart && existing.warningSentAt && existing.delivery !== "failed") {
      state.readiness[auction.auctionKey] = { ...existing, status: "warning", checkedAt: now };
      return;
    }
    const message = `${auction.label}\nThe scheduled start time passed at least 10 minutes ago, but the live feed is still unavailable.`;
    let delivery = "failed";
    let pushoverRequest = "";
    try {
      const result = await this.pushover.send({
        title: "Live auction feed needs attention",
        message,
        url: auction.bidLiveUrl || auction.url
      });
      delivery = "accepted";
      pushoverRequest = String(result?.request || "");
    } catch (error) {
      this.store.event("pre-auction-warning-failed", { auctionKey: auction.auctionKey, error: error.message }, "error");
    }
    state.readiness[auction.auctionKey] = {
      status: "warning", checkedAt: now, startsAtMs, warningSentAt: now,
      delivery, pushoverRequest
    };
    this.store.event("pre-auction-warning", {
      auctionKey: auction.auctionKey, startsAtMs, warningSentAt: now,
      pushoverAccepted: delivery === "accepted", pushoverRequest
    }, "warning");
  }

  async handleFailure(auction, error) {
    await this.store.mutate(state => this.recordFailure(state, auction, error));
  }

  async recordFailure(state, auction, error) {
    const now = this.now();
    const runtime = state.runtime[auction.auctionKey] || {};
    const incident = state.incidents[auction.auctionKey];
    const sameIncident = Boolean(incident && !incident.recoveredAt);
    const firstSeen = sameIncident ? incident.firstSeen : now;
    const failureCount = sameIncident ? Number(incident.failureCount || 0) + 1 : 1;
    const notificationCount = sameIncident ? Number(incident.notificationCount || 0) : 0;
    const lastNotifiedAt = sameIncident ? Number(incident.lastNotifiedAt || 0) : 0;
    const confirmed = failureCount >= FAILURE_CONFIRMATION_COUNT;
    const reminderDue = notificationCount === 1 && now - lastNotifiedAt >= TEN_MINUTES;
    const shouldNotify = confirmed && (notificationCount === 0 || reminderDue);
    const problem = error.message || String(error);
    state.runtime[auction.auctionKey] = {
      ...runtime,
      lastCheckedAt: now,
      error: confirmed ? problem : "",
      transientError: confirmed ? "" : problem,
      consecutiveFailures: failureCount,
      monitoringComplete: false
    };
    state.incidents[auction.auctionKey] = {
      firstSeen,
      failureCount,
      lastFailureAt: now,
      lastNotifiedAt: shouldNotify ? now : lastNotifiedAt,
      notificationCount: shouldNotify ? Math.min(2, notificationCount + 1) : notificationCount,
      problem,
      healthySince: null,
      recoveredAt: null
    };
    if (shouldNotify) {
      try {
        await this.pushover.send({
          title: notificationCount === 0 ? "Auction monitoring needs attention" : "Auction monitoring still needs attention",
          message: `${auction.label}\n${problem}${notificationCount === 0 ? " Alerts may be delayed." : " Monitoring has been unavailable for at least 10 minutes."}`,
          url: auction.url
        });
      } catch (pushError) {
        state.incidents[auction.auctionKey].notificationCount = notificationCount;
        state.incidents[auction.auctionKey].lastNotifiedAt = lastNotifiedAt;
        this.store.event("health-alert-failed", { auctionKey: auction.auctionKey, error: pushError.message }, "error");
      }
    }
    this.store.event(confirmed ? "monitoring-failed" : "monitoring-retry", {
      auctionKey: auction.auctionKey,
      error: problem,
      failureCount,
      notificationCount: state.incidents[auction.auctionKey].notificationCount
    }, confirmed ? "warning" : "info");
  }

  async recoverIncident(state, auction) {
    const incident = state.incidents[auction.auctionKey];
    if (!incident || incident.recoveredAt) return;
    const now = this.now();
    if (Number(incident.notificationCount || 0) === 0) {
      incident.recoveredAt = now;
      incident.healthySince = now;
      this.store.event("monitoring-retry-recovered", { auctionKey: auction.auctionKey, failures: incident.failureCount || 1 });
      return;
    }
    if (!incident.healthySince) {
      incident.healthySince = now;
      return;
    }
    if (now - incident.healthySince < TEN_MINUTES) return;
    try {
      await this.pushover.send({ title: "Auction monitoring restored", message: auction.label, url: auction.url });
    } catch (error) {
      this.store.event("recovery-push-failed", { auctionKey: auction.auctionKey, error: error.message }, "warning");
      return;
    }
    incident.recoveredAt = now;
    this.store.event("monitoring-recovered", { auctionKey: auction.auctionKey, healthyMinutes: 10 });
  }

  status() {
    return {
      running: Boolean(this.timer),
      checking: this.running,
      lastLoopAt: this.lastLoopAt,
      lastLoopCompletedAt: this.lastLoopCompletedAt,
      lastProgressAt: this.lastProgressAt,
      currentAuctionKey: this.currentAuctionKey,
      currentCheckStartedAt: this.currentCheckStartedAt,
      checkTimeoutMs: this.checkTimeoutMs
    };
  }
}
