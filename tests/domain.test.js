import { runTests as runDomainCoreTests } from './domain-core.test.js';
import { runTests as runStorageSafetyTests } from './storage-safety.test.js';
import { runTests as runUiWorkflowsTests } from './ui-workflows.test.js';
import { runTests as runIntegrationTests } from './integration.test.js';

export { runDomainCoreTests, runStorageSafetyTests, runUiWorkflowsTests, runIntegrationTests };

export async function runFoundationTests() {
  const reports = [
    await runDomainCoreTests(),
    await runStorageSafetyTests(),
    await runUiWorkflowsTests(),
    await runIntegrationTests(),
  ];

  const results = [];
  let passed = 0;
  let failed = 0;
  let total = 0;

  for (const r of reports) {
    passed += r.passed;
    failed += r.failed;
    total += r.total;
    results.push(...r.results);
  }

  return { passed, failed, total, results };
}
