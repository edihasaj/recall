export class ApplyError extends Error {
  constructor(message: string, public readonly code: "target-missing" | "invalid-state" | "unsupported-kind") {
    super(message);
    this.name = "ApplyError";
  }
}

export interface ApplyOutcome {
  audit_entry_id: string | null;
  target_id: string;
  changed_fields: string[];
  /** The memories an extraction created or repeated; kept with the finished task. */
  memory_ids?: string[];
}
