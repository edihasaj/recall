import type {
  RetrievalEvalCaseResult,
  RetrievalEvalReport,
  RetrievalEvalSummary,
  RetrievalRunResult,
  ValueRetrievalEvalMetrics,
  ValueRetrievalEvalReport,
} from "./retrieval-types.js";

export function summarizeValueRetrievalEval(report: ValueRetrievalEvalReport): ValueRetrievalEvalMetrics {
  const primary = report.retrieval.provider_reports[0];
  return {
    generated_cases: report.generated_cases,
    skipped_events: report.skipped_events,
    hybrid_passed: primary?.summary.hybrid_passed ?? 0,
    recall_at_k: primary?.metrics.recall_at_k ?? 0,
    mrr: primary?.metrics.mrr ?? 0,
    override_rate: primary?.metrics.override_rate ?? 0,
  };
}

export function formatRetrievalEvalReport(report: RetrievalEvalReport): string {
  const pct = (value: number) => `${(value * 100).toFixed(1)}%`;
  if (report.provider_reports.length > 1) {
    const lines = [
      "# Retrieval Eval",
      "",
      "## Provider Comparison",
    ];

    for (const provider of report.provider_reports) {
      lines.push(
        `- ${provider.provider}: passed=${provider.summary.hybrid_passed}/${provider.summary.total_cases} recall@k=${pct(provider.metrics.recall_at_k)} mrr=${provider.metrics.mrr.toFixed(3)} override=${pct(provider.metrics.override_rate)}`,
      );
    }

    for (const provider of report.provider_reports) {
      lines.push("", `## ${provider.provider}`);
      lines.push(formatSingleProviderReport(provider.summary, provider.cases));
    }

    return lines.join("\n");
  }

  return formatSingleProviderReport(report.summary, report.cases);
}

export function formatValueRetrievalEvalReport(report: ValueRetrievalEvalReport): string {
  const lines = [
    "# Value Retrieval Eval",
    "",
    `Since: ${report.since}`,
    `Repo: ${report.repo ?? "all"}`,
    `Generated cases: ${report.generated_cases}`,
    `Skipped events:  ${report.skipped_events}`,
    `Source events:   retrieval_miss=${report.source_events.retrieval_miss} used=${report.source_events.used}`,
    "",
    formatRetrievalEvalReport(report.retrieval),
  ];
  return lines.join("\n");
}

function formatSingleProviderReport(
  summary: RetrievalEvalSummary,
  cases: RetrievalEvalCaseResult[],
) {
  const pct = (value: number) => `${(value * 100).toFixed(1)}%`;
  const lines = [
    "# Retrieval Eval",
    "",
    `Cases: ${summary.total_cases}`,
    `Baseline passed: ${summary.baseline_passed}`,
    `Hybrid passed:   ${summary.hybrid_passed}`,
    `Improved:        ${summary.improved_cases}`,
    `Regressed:       ${summary.regressed_cases}`,
    "",
    `Baseline expected-any hit rate: ${pct(summary.baseline_expected_any_hit_rate)}`,
    `Hybrid expected-any hit rate:   ${pct(summary.hybrid_expected_any_hit_rate)}`,
    `Baseline forbidden hit rate:    ${pct(summary.baseline_forbidden_hit_rate)}`,
    `Hybrid forbidden hit rate:      ${pct(summary.hybrid_forbidden_hit_rate)}`,
  ];

  const failedCases = cases.filter((item) => !item.hybrid.passed || item.regressed || item.improved);
  if (failedCases.length > 0) {
    lines.push("", "## Case Details");
    for (const item of failedCases) {
      lines.push(`- ${item.name}`);
      lines.push(`  baseline: ${describeRun(item.baseline)}`);
      lines.push(`  hybrid:   ${describeRun(item.hybrid)}`);
    }
  }

  return lines.join("\n");
}

function describeRun(result: RetrievalRunResult) {
  const parts = [
    result.passed ? "pass" : "fail",
    `included=${result.included_ids.length}`,
  ];
  if (result.expected_all_missing.length > 0) {
    parts.push(`missing_all=${result.expected_all_missing.join(" | ")}`);
  }
  if (!result.expected_any_hit) {
    parts.push("expected_any=miss");
  }
  if (result.forbidden_hits.length > 0) {
    parts.push(`forbidden=${result.forbidden_hits.join(" | ")}`);
  }
  if (result.count_violation) {
    parts.push(result.count_violation);
  }
  return parts.join(" ; ");
}
