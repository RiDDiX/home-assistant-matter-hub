import type { BridgeFeatureFlags } from "@home-assistant-matter-hub/common";
import type { Endpoint } from "@matter/main";
import { GeneralCommissioningServer } from "@matter/main/behaviors";
import { GeneralCommissioning } from "@matter/main/clusters";
import { ServerNode } from "@matter/main/node";
import {
  AttestationWarningServer,
  commissioningAbandoned,
  type PairingObserver,
  watchKey,
} from "./attestation-warning.js";
import { RisingEventsServer } from "./rising-events-server.js";

// #575: a controller that refuses the attestation disarms the failsafe within
// milliseconds, so the warning goes out then instead of after the CSR grace.
export class FailsafeWatchCommissioningServer extends GeneralCommissioningServer {
  override armFailSafe(request: GeneralCommissioning.ArmFailSafeRequest) {
    if (request.expiryLengthSeconds === 0) {
      commissioningAbandoned(watchKey(this));
    }
    return super.armFailSafe(request);
  }

  override async commissioningComplete() {
    const response = await super.commissioningComplete();
    if (response.errorCode === GeneralCommissioning.CommissioningError.Ok) {
      const node: Endpoint & PairingObserver = this.endpoint;
      node.pairingCompleted?.();
    }
    return response;
  }
}

// #449: Alexa invokes SetTcAcknowledgements during pairing. matter.js does not
// implement the TermsAndConditions feature, so the command fails as
// unsupported and some Echo firmwares stall after attestation. Accept the
// acknowledgement, enforce nothing.
const TcBase = FailsafeWatchCommissioningServer.with(
  GeneralCommissioning.Feature.TermsAndConditions,
);

export class TcGeneralCommissioningServer extends TcBase {
  declare state: TcGeneralCommissioningServer.State;

  override setTcAcknowledgements({
    tcVersion,
  }: GeneralCommissioning.SetTcAcknowledgementsRequest): GeneralCommissioning.SetTcAcknowledgementsResponse {
    this.state.tcAcceptedVersion = tcVersion;
    // The response map is not stored, map16 state only takes bitmap
    // objects and the model names no bits. Nothing reads it back.
    return { errorCode: GeneralCommissioning.CommissioningError.Ok };
  }
}

export namespace TcGeneralCommissioningServer {
  export class State extends TcBase.State {
    override tcAcceptedVersion = 0;
    override tcMinRequiredVersion = 0;
    // typed number upstream, managed as a bitmap object at runtime
    override tcAcknowledgements = {} as unknown as number;
    // model default is true, but nothing is enforced here
    override tcAcknowledgementsRequired = false;
    override tcUpdateDeadline = null;
  }
}

export function rootEndpointType(flags?: BridgeFeatureFlags) {
  // The attestation watch adds no cluster state, so the node fingerprint is
  // the same with and without it and it can be mounted unconditionally (#465).
  return flags?.supportTermsAndConditions
    ? ServerNode.RootEndpoint.with(
        TcGeneralCommissioningServer,
        AttestationWarningServer,
        RisingEventsServer,
      )
    : ServerNode.RootEndpoint.with(
        FailsafeWatchCommissioningServer,
        AttestationWarningServer,
        RisingEventsServer,
      );
}
