import { Logger } from "@matter/general";
import type { Behavior, Endpoint } from "@matter/main";
import { OperationalCredentialsServer } from "@matter/main/behaviors";
import type { OperationalCredentials } from "@matter/main/clusters";

const logger = Logger.get("AttestationWarning");

// Most controllers follow up within milliseconds, an Echo that accepted the
// attestation took 14 s (#530), one that refused stalled 80 s (#449). Long
// enough that a slow one is not reported, short enough to reach the log while
// the user is still looking at the failed pairing.
export const CSR_GRACE_MS = 30_000;

const pending = new Map<
  string,
  { timer: NodeJS.Timeout; onMissing: () => void }
>();

/** Arm the "no CSRRequest followed" watch for one commissioning attempt. */
export function watchForCsr(key: string, onMissing: () => void) {
  csrArrived(key);
  const timer = setTimeout(() => commissioningAbandoned(key), CSR_GRACE_MS);
  timer.unref?.();
  pending.set(key, { timer, onMissing });
}

/** Commissioning moved on, drop the watch. */
export function csrArrived(key: string) {
  const watch = pending.get(key);
  if (watch) {
    clearTimeout(watch.timer);
    pending.delete(key);
  }
  return watch;
}

/** The controller disarmed the failsafe, so report a pending watch now (#575). */
export function commissioningAbandoned(key: string) {
  csrArrived(key)?.onMissing();
}

/** Set by the bridge on its node, like eraseOnline. */
export interface PairingObserver {
  /** startedAt is the attestation step, the report comes up to CSR_GRACE_MS later. */
  pairingRefused?: (startedAt: number) => void;
  pairingCompleted?: () => void;
}

// One watch per commissioning attempt, not per bridge: two controllers can
// sit in the failsafe at once and would otherwise share a timer.
export function watchKey({ endpoint, context }: Behavior): string {
  const session = "session" in context ? context.session?.id : undefined;
  return `${endpoint.id}:${session ?? "local"}`;
}

/**
 * #465: a controller that does not trust our device attestation aborts right
 * after AttestationRequest and never sends CSRRequest, which leaves the user
 * with a bare "Failed" and nothing in the log. Name the step so the failure is
 * readable. Detection only, the certificates cannot be changed from here.
 */
export class AttestationWarningServer extends OperationalCredentialsServer {
  override async attestationRequest(
    request: OperationalCredentials.AttestationRequest,
  ) {
    const response = await super.attestationRequest(request);
    // the timer outlives this transaction, so keep only the node
    const node: Endpoint & PairingObserver = this.endpoint;
    const startedAt = Date.now();
    watchForCsr(watchKey(this), () => {
      logger.warn(
        `Bridge ${node.id}: The controller stopped after the attestation step and never sent a CSRRequest. A controller that refuses the device attestation stops exactly here, this bridge serves the matter.js development attestation (test vendor 0xFFF1, Matter Test PAA, certification type "test") and controllers that only pair with CSA certified products reject it. A cancelled pairing looks the same in the log. See https://riddix.github.io/home-assistant-matter-hub/guides/connectivity-issues#controllers-that-only-pair-with-csa-certified-products`,
      );
      node.pairingRefused?.(startedAt);
    });
    return response;
  }

  override async csrRequest(request: OperationalCredentials.CsrRequest) {
    csrArrived(watchKey(this));
    return super.csrRequest(request);
  }
}
