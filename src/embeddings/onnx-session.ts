/**
 * ONNX Runtime thread settings for local embedding and re-ranking models.
 *
 * Without explicit options, ONNX Runtime sizes its intra-op pool to every
 * core and lets idle workers spin while waiting for work. A single embedding
 * of one query then occupied 2.4 to 3 cores on a busy 24-core Mac Studio and
 * took 530 to 690 ms. One non-spinning thread took about 215 ms and used the
 * least CPU per embedding (about 190 ms, against 254 ms with four threads), so
 * Recall stays a light background process. The daemon embeds on every hook
 * query, so the default made Recall one of the busiest processes on the machine.
 *
 * RECALL_ONNX_THREADS raises the thread count (1 to the core count).
 */
import { availableParallelism } from "node:os";

export const DEFAULT_ONNX_THREADS = 1;

export interface OnnxSessionOptions {
  intraOpNumThreads: number;
  interOpNumThreads: number;
  extra: {
    session: {
      intra_op: { allow_spinning: "0" };
      inter_op: { allow_spinning: "0" };
    };
  };
}

export function onnxIntraOpThreads(
  env: NodeJS.ProcessEnv = process.env,
  cores: number = availableParallelism(),
): number {
  const available = Math.max(1, Math.floor(cores) || 1);
  const raw = env.RECALL_ONNX_THREADS?.trim();
  if (raw && /^\d+$/.test(raw)) {
    const requested = Number.parseInt(raw, 10);
    if (requested >= 1) return Math.min(requested, available);
  }
  return Math.min(DEFAULT_ONNX_THREADS, available);
}

export function onnxSessionOptions(
  env: NodeJS.ProcessEnv = process.env,
  cores: number = availableParallelism(),
): OnnxSessionOptions {
  return {
    intraOpNumThreads: onnxIntraOpThreads(env, cores),
    interOpNumThreads: 1,
    extra: {
      session: {
        intra_op: { allow_spinning: "0" },
        inter_op: { allow_spinning: "0" },
      },
    },
  };
}
