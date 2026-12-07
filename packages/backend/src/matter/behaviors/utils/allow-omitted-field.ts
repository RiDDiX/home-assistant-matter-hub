import type { Behavior } from "@matter/main";
import { Supervision } from "@matter/main";
import { ConformanceError, DatatypeError } from "@matter/main/protocol";
import { StatusCode, StatusResponseError } from "@matter/main/types";

/**
 * Accept a command that omits one mandatory field, the handler then gets it
 * as undefined.
 *
 * With onValidationError set, matter.js skips its TLV check and validates
 * the request against the model only, where the conformance of a single
 * field can be switched off. matter.js passes the first model error here.
 * It answers what the TLV check answered before: InvalidCommand for a
 * missing field or a wrong type. Every other error (out of range, unknown
 * enum value) keeps its own ConstraintError, as before.
 *
 * Every error rejects the command. Only the first error is visible here, so
 * letting the command proceed could hand the handler a request with a later
 * field missing. Two errors in one request can answer differently than
 * before: an unknown enum value ahead of a missing field now answers
 * ConstraintError, the TLV check answered InvalidCommand.
 */
export function allowOmittedField(
  behavior: Behavior.Type,
  command: string,
  field: string,
): void {
  Supervision(behavior, command, field).conformance = false;
  Supervision(behavior, command).onValidationError = (error) => {
    if (error instanceof ConformanceError || error instanceof DatatypeError) {
      throw new StatusResponseError(error.message, StatusCode.InvalidCommand);
    }
    throw error;
  };
}
