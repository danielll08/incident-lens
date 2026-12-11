import type { IncidentSummary } from '../shared/contract.js';
import { CHECKOUT_5XX_PEAK_RATE } from './evidence/corpus.js';
import type { EvidenceBundleSummary } from './evidence/store.js';

export function buildIncidentSummary(bundle: EvidenceBundleSummary): IncidentSummary {
  return {
    id: 'INC-4711',
    title: 'Checkout payments timing out after payments canary rollout',
    severity: 'SEV-2',
    startedAt: '2026-12-10T14:07:00Z',
    summary:
      'Customers began seeing checkout failures at 14:07 UTC. Logs, deploy notes, metrics, and traces are bundled locally for a synthetic incident investigation.',
    services: ['api-gateway', 'checkout-service', 'payments-service', 'postgres', 'redis'],
    checkout5xxPeakRate: CHECKOUT_5XX_PEAK_RATE,
    evidenceFiles: bundle.files,
    totalBytes: bundle.totalBytes,
  };
}
