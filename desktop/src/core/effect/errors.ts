import { ContractError, type ErrorCode } from "../../contract/results";

/** Expose a safe tagged error message at an existing contract boundary. */
export function toContractError(error: { readonly message: string }, code: ErrorCode): ContractError {
  return new ContractError(code, error.message);
}
