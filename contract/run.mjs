import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { runContract } from "./contract.mjs";

export async function runContractReport(options = {}) {
  const results = await runContract();
  const failed = results.filter((result) => result.status !== "pass");
  const report = {
    generatedAt: new Date().toISOString(),
    surface: options.backend ?? "memory",
    passed: results.length - failed.length,
    failed: failed.length,
    results,
  };
  const dir = options.outDir ?? process.cwd();
  await mkdir(dir, { recursive: true });
  const jsonPath = path.join(dir, "contract-report.json");
  const markdownPath = path.join(dir, "contract-report.md");
  await writeFile(jsonPath, JSON.stringify(report, null, 2));
  await writeFile(markdownPath, render(report));
  return { ...report, jsonPath, markdownPath, failed: failed.length > 0 };
}

function render(report) {
  const lines = [
    "# Contract report",
    "",
    `Generated ${report.generatedAt}. Surface \`${report.surface}\`.`,
    "",
    `${report.passed} passed, ${report.failed} failed.`,
    "",
    "| Behavior | Status | Detail |",
    "| --- | --- | --- |",
  ];
  for (const result of report.results) {
    const detail = (result.detail ?? "").replaceAll("|", "\\|").split("\n")[0];
    lines.push(`| ${result.id} | ${result.status} | ${detail} |`);
  }
  lines.push("");
  return lines.join("\n");
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === new URL(import.meta.url).pathname;
if (isMain) {
  const report = await runContractReport();
  console.log(`${report.passed} passed, ${report.failed} failed`);
  console.log(report.markdownPath);
  process.exit(report.failed ? 1 : 0);
}
