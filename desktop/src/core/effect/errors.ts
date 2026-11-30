import { Data } from "effect";
import { ContractError, type ErrorCode } from "../../contract/results";

/** Use a domain-specific tag and choose the existing contract code at the boundary. */
export const TaggedError = Data.TaggedError;

export function toContractError(error: { readonly message: string }, code: ErrorCode): ContractError {
  return new ContractError(code, error.message);
}
