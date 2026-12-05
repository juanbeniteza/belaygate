/** Base class for errors raised by belaygate. `code` is stable and safe to show to agents. */
export class BelaygateError extends Error {
  readonly code: string;

  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
  }
}

export class PolicyError extends BelaygateError {}
export class ApprovalError extends BelaygateError {}
export class AuditError extends BelaygateError {}
