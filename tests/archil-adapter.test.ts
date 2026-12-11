import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  archilControlPlaneBaseUrl,
  archilS3BaseUrl,
  checkpointName,
  encodeS3Key,
  grepGlobsForDirectory,
  hypothesisBranchName,
  requireSupportedArchilRegion,
  sortRemoteMatches,
} from '../src/server/evidence/archilHelpers.js';
import { ArchilEvidenceStore, readArchilRuntimeConfig } from '../src/server/evidence/archilStore.js';

test('Archil helper mapping keeps file and directory searches deterministic', () => {
  const corpusPaths = [
    'deploy/deploy-notes.md',
    'logs/payments-service.log',
    'logs/api-gateway.log',
    'metrics/postgres-connections.csv',
  ];
  assert.deepEqual(grepGlobsForDirectory('logs/payments-service.log', corpusPaths), ['logs/payments-service.log']);
  assert.deepEqual(grepGlobsForDirectory('logs', corpusPaths), ['logs/api-gateway.log', 'logs/payments-service.log']);
  assert.deepEqual(grepGlobsForDirectory(undefined, corpusPaths), corpusPaths.slice().sort());
  assert.deepEqual(grepGlobsForDirectory('missing', corpusPaths), []);
});

test('Archil helper names and endpoints are shell-safe and region-scoped', () => {
  assert.equal(requireSupportedArchilRegion('aws-us-east-1'), 'aws-us-east-1');
  assert.equal(requireSupportedArchilRegion('aws-eu-west-1'), 'aws-eu-west-1');
  assert.throws(() => requireSupportedArchilRegion('eu-central-1'), /ARCHIL_REGION/);
  assert.equal(archilControlPlaneBaseUrl('aws-us-west-2'), 'https://control.green.us-west-2.aws.prod.archil.com');
  assert.equal(archilS3BaseUrl('aws-us-west-2'), 'https://s3.green.us-west-2.aws.prod.archil.com');
  assert.match(checkpointName('cp-base', 'inv-2dd6bb00-1234-4567-890a-abcdefabcdef'), /^cp-base-[a-z0-9_-]+$/);
  assert.match(hypothesisBranchName('inv-2dd6bb00-1234-4567-890a-abcdefabcdef', 'bad-deploy'), /^hyp-bad-deploy-[a-z0-9_-]+$/);
  assert.equal(encodeS3Key('investigations/a b/final-report.json'), 'investigations/a%20b/final-report.json');
});

test('remote grep matches sort by file and line before truncation', () => {
  const sorted = sortRemoteMatches(
    [
      { file: 'logs/b.log', line: 8, text: 'b8' },
      { file: 'logs/a.log', line: 20, text: 'a20' },
      { file: 'logs/a.log', line: 2, text: 'a2' },
    ],
    2,
  );
  assert.deepEqual(sorted.map((match) => match.text), ['a2', 'a20']);
});

test('Archil runtime config enforces positive defaults without exposing the API key', () => {
  const config = readArchilRuntimeConfig({
    ARCHIL_API_KEY: 'key-secret',
    ARCHIL_REGION: 'aws-us-east-1',
    ARCHIL_MAX_SMOKE_TOOL_CALLS: 'not-a-number',
    ARCHIL_MAX_BUNDLE_BYTES: '0',
  });
  assert.equal(config.apiKeyPresent, true);
  assert.equal(config.region, 'aws-us-east-1');
  assert.equal(config.maxSmokeToolCalls, 19);
  assert.equal(config.maxBundleBytes, 25 * 1024 * 1024);
  assert.equal('apiKey' in config, false);
});

test('Archil adapter fails closed before network access without an API key', async () => {
  const store = new ArchilEvidenceStore(
    {
      apiKeyPresent: false,
      region: 'aws-us-east-1',
      diskId: null,
      maxSmokeToolCalls: 19,
      maxBundleBytes: 25 * 1024 * 1024,
      smokeOptIn: true,
      strictSmoke: false,
    },
    undefined,
  );
  await assert.rejects(() => store.prepareBundle(), /ARCHIL_API_KEY/);
});

test('Archil bundle byte cap fires before key or network requirements', async () => {
  const store = new ArchilEvidenceStore(
    {
      apiKeyPresent: false,
      region: 'aws-us-east-1',
      diskId: null,
      maxSmokeToolCalls: 19,
      maxBundleBytes: 1,
      smokeOptIn: true,
      strictSmoke: false,
    },
    undefined,
  );
  await assert.rejects(() => store.prepareBundle(), /ARCHIL_MAX_BUNDLE_BYTES/);
});

test('Archil adapter requires the explicit smoke opt-in even when a key exists', async () => {
  const store = new ArchilEvidenceStore(
    {
      apiKeyPresent: true,
      region: 'aws-us-east-1',
      diskId: null,
      maxSmokeToolCalls: 19,
      maxBundleBytes: 25 * 1024 * 1024,
      smokeOptIn: false,
      strictSmoke: false,
    },
    'key-test',
  );
  await assert.rejects(() => store.prepareBundle(), /ARCHIL_SMOKE_OPT_IN/);
});


test('Archil disk reuse refuses ambiguous same-name targets', async () => {
  const store = new ArchilEvidenceStore(
    {
      apiKeyPresent: true,
      region: 'aws-us-east-1',
      diskId: null,
      maxSmokeToolCalls: 19,
      maxBundleBytes: 25 * 1024 * 1024,
      smokeOptIn: true,
      strictSmoke: true,
    },
    'test-only-not-real',
  );
  const duplicate = { id: 'dsk-one', name: 'incident-lens-evidence' };
  const harness = store as unknown as {
    clientValue: unknown;
    resolveDisk(): Promise<unknown>;
  };
  harness.clientValue = {
    disks: {
      list: async () => [duplicate, { id: 'dsk-two', name: 'incident-lens-evidence' }],
    },
  };
  await assert.rejects(() => harness.resolveDisk(), /archil-disk-target-ambiguous/);
});

test('fixture revision is deterministic and changes when corpus bytes change', async () => {
  const { generateIncidentCorpus, incidentCorpusRevision } = await import('../src/server/evidence/corpus.js');
  const files = generateIncidentCorpus();
  assert.equal(incidentCorpusRevision(files), incidentCorpusRevision(files));
  const changed = files.map((file, index) => index === 0 ? { ...file, content: `${file.content}x` } : file);
  assert.notEqual(incidentCorpusRevision(files), incidentCorpusRevision(changed));
});

test('archil prepareBundle refuses a pinned but different fixture revision before writing', async () => {
  const { generateIncidentCorpus, incidentCorpusRevision } = await import('../src/server/evidence/corpus.js');
  void incidentCorpusRevision;
  const config = {
    apiKeyPresent: true,
    region: 'aws-us-east-1',
    diskId: null,
    maxSmokeToolCalls: 19,
    maxBundleBytes: 25 * 1024 * 1024,
    smokeOptIn: true,
    strictSmoke: true,
  } as const;
  const files = generateIncidentCorpus();
  const versionBody = JSON.stringify({ fixture: 'incident-lens-synthetic-v1', revision: 'different-revision' });
  let puts = 0;
  const fakeDisk = {
    async headObject(key: string) {
      return key === 'incident-lens-fixture-version.json' ? { size: versionBody.length } : null;
    },
    async getObject(key: string) {
      assert.equal(key, 'incident-lens-fixture-version.json');
      return Buffer.from(versionBody, 'utf8');
    },
    async putObject() {
      puts += 1;
    },
  };
  const store = new ArchilEvidenceStore(config, 'test-key');
  (store as unknown as { diskPromise: Promise<unknown> }).diskPromise = Promise.resolve(fakeDisk);
  await assert.rejects(() => store.prepareBundle(), /fixture-revision-conflict/);
  assert.equal(puts, 0);
  assert.equal(files.length > 0, true);
});

test('archil prepareBundle refuses to overwrite different existing corpus bytes', async () => {
  const { generateIncidentCorpus } = await import('../src/server/evidence/corpus.js');
  const config = {
    apiKeyPresent: true,
    region: 'aws-us-east-1',
    diskId: null,
    maxSmokeToolCalls: 19,
    maxBundleBytes: 25 * 1024 * 1024,
    smokeOptIn: true,
    strictSmoke: true,
  } as const;
  const first = generateIncidentCorpus()[0];
  assert.ok(first !== undefined);
  let puts = 0;
  const fakeDisk = {
    async headObject(key: string) {
      return key === first.path ? { size: first.content.length + 1 } : null;
    },
    async getObject(key: string) {
      assert.equal(key, first.path);
      return Buffer.from(`${first.content}x`, 'utf8');
    },
    async putObject() {
      puts += 1;
    },
  };
  const store = new ArchilEvidenceStore(config, 'test-key');
  (store as unknown as { diskPromise: Promise<unknown> }).diskPromise = Promise.resolve(fakeDisk);
  await assert.rejects(() => store.prepareBundle(), /fixture-collision/);
  assert.equal(puts, 0);
});

test('branch artifact writes use the documented branch bucket endpoint without exposing credentials in the URL', async () => {
  const originalFetch = globalThis.fetch;
  const seen: Array<{ url: string; authorization: unknown; contentType: unknown; body: unknown }> = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    seen.push({
      url: String(input),
      authorization: new Headers(init?.headers).get('authorization'),
      contentType: new Headers(init?.headers).get('content-type'),
      body: init?.body,
    });
    return new Response(null, { status: 200 });
  }) as typeof fetch;
  try {
    const store = new ArchilEvidenceStore(
      {
        apiKeyPresent: true,
        region: 'aws-us-west-2',
        diskId: null,
        maxSmokeToolCalls: 19,
        maxBundleBytes: 25 * 1024 * 1024,
        smokeOptIn: true,
        strictSmoke: true,
      },
      'test-only-not-real',
    );
    await (store as unknown as {
      putBranchObject(disk: { id: string }, branchName: string, key: string, content: string): Promise<void>;
    }).putBranchObject({ id: 'dsk-0123456789abcdef' }, 'hyp-bad-deploy-abcd', 'investigations/run 1/bad-deploy.json', '{}');
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.url, 'https://s3.green.us-west-2.aws.prod.archil.com/dsk-0123456789abcdef.hyp-bad-deploy-abcd/investigations/run%201/bad-deploy.json');
    assert.equal(seen[0]?.url.includes('test-only-not-real'), false);
    assert.equal(seen[0]?.authorization, 'Bearer test-only-not-real');
    assert.equal(seen[0]?.contentType, 'application/json; charset=utf-8');
    assert.equal(seen[0]?.body, '{}');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('checkpoint diff polling retries flush backlog and pages continuation tokens safely', async () => {
  const originalFetch = globalThis.fetch;
  const urls: string[] = [];
  let calls = 0;
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    urls.push(url);
    calls += 1;
    if (calls === 1) return new Response('checkpoint not flushed', { status: 503 });
    if (calls === 2) {
      return Response.json({
        success: true,
        data: {
          entries: [{ path: 'investigations/run/bad-deploy.json', change: 'added' }],
          next: 'page-2',
        },
      });
    }
    assert.equal(url.includes('continuation-token=page-2'), true);
    return Response.json({
      success: true,
      data: {
        entries: [{ path: 'investigations/run/final-report.json', change: 'added' }],
      },
    });
  }) as typeof fetch;
  try {
    const store = new ArchilEvidenceStore(
      {
        apiKeyPresent: true,
        region: 'aws-us-east-1',
        diskId: null,
        maxSmokeToolCalls: 19,
        maxBundleBytes: 25 * 1024 * 1024,
        smokeOptIn: true,
        strictSmoke: true,
      },
      'test-only-not-real',
    );
    const paths = await (store as unknown as {
      fetchCheckpointDiff(disk: { id: string }, fromCheckpoint: string, toCheckpoint: string): Promise<readonly string[]>;
    }).fetchCheckpointDiff({ id: 'dsk-0123456789abcdef' }, 'cp-base-run', 'cp-final-run');
    assert.deepEqual(paths, ['investigations/run/bad-deploy.json', 'investigations/run/final-report.json']);
    assert.equal(calls, 3);
    assert.equal(urls[0]?.includes('/api/disks/dsk-0123456789abcdef/checkpoints/cp-base-run/diff/cp-final-run?'), true);
    assert.equal(urls.every((url) => url.includes('test-only-not-real') === false), true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('strict smoke fails the run when a branch artifact mirror write fails', async () => {
  const store = new ArchilEvidenceStore(
    {
      apiKeyPresent: true,
      region: 'aws-us-east-1',
      diskId: null,
      maxSmokeToolCalls: 19,
      maxBundleBytes: 25 * 1024 * 1024,
      smokeOptIn: true,
      strictSmoke: true,
    },
    'test-only-not-real',
  );
  const fakeDisk = {
    id: 'dsk-0123456789abcdef',
    putObject: async () => ({}),
  };
  const harness = store as unknown as {
    resolveDisk(): Promise<typeof fakeDisk>;
    createCheckpoint(disk: typeof fakeDisk, name: string): Promise<void>;
    fetchCheckpointDiff(disk: typeof fakeDisk, from: string, to: string): Promise<readonly string[]>;
    putBranchObject(disk: typeof fakeDisk, branchName: string, key: string, content: string): Promise<void>;
    branchNamesByRun: Map<string, Record<'bad-deploy', string>>;
  };
  harness.resolveDisk = async () => fakeDisk;
  harness.createCheckpoint = async () => {};
  harness.fetchCheckpointDiff = async () => ['investigations/run/bad-deploy.json'];
  harness.putBranchObject = async () => {
    throw new Error('branch write denied');
  };
  harness.branchNamesByRun.set('run', { 'bad-deploy': 'hyp-bad-deploy-test' });

  await assert.rejects(
    () => store.finishInvestigation('run', [{ key: 'investigations/run/bad-deploy.json', content: '{}', hypothesisId: 'bad-deploy' }]),
    /archil-branch-mirror-failed/,
  );
});

test('non-strict mode preserves branch mirror failures as explicit warnings', async () => {
  const store = new ArchilEvidenceStore(
    {
      apiKeyPresent: true,
      region: 'aws-us-east-1',
      diskId: null,
      maxSmokeToolCalls: 19,
      maxBundleBytes: 25 * 1024 * 1024,
      smokeOptIn: true,
      strictSmoke: false,
    },
    'test-only-not-real',
  );
  const fakeDisk = {
    id: 'dsk-0123456789abcdef',
    putObject: async () => ({}),
  };
  const harness = store as unknown as {
    resolveDisk(): Promise<typeof fakeDisk>;
    createCheckpoint(disk: typeof fakeDisk, name: string): Promise<void>;
    fetchCheckpointDiff(disk: typeof fakeDisk, from: string, to: string): Promise<readonly string[]>;
    putBranchObject(disk: typeof fakeDisk, branchName: string, key: string, content: string): Promise<void>;
    branchNamesByRun: Map<string, Record<'bad-deploy', string>>;
  };
  harness.resolveDisk = async () => fakeDisk;
  harness.createCheckpoint = async () => {};
  harness.fetchCheckpointDiff = async () => ['investigations/run/bad-deploy.json'];
  harness.putBranchObject = async () => {
    throw new Error('branch write denied');
  };
  harness.branchNamesByRun.set('run', { 'bad-deploy': 'hyp-bad-deploy-test' });

  const result = await store.finishInvestigation('run', [{ key: 'investigations/run/bad-deploy.json', content: '{}', hypothesisId: 'bad-deploy' }]);
  assert.equal(result.branchMirrorErrors?.length, 1);
  assert.equal(result.branchMirrorsWritten, 0);
  assert.match(result.branchMirrorErrors?.[0] ?? '', /branch write denied/);
});

test('Archil grep rejects max-results sampling instead of treating it as complete evidence', async () => {
  const originalFetch = globalThis.fetch;
  const seen: Array<{ url: string; method: unknown; authorization: unknown; body: unknown }> = [];
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    seen.push({
      url: String(input),
      method: init?.method,
      authorization: new Headers(init?.headers).get('authorization'),
      body: init?.body,
    });
    return Response.json({
      success: true,
      data: {
        matches: [],
        stoppedReason: 'max_results',
        filesScanned: 1,
        containersDispatched: 1,
        computeSecondsUsed: 0.1,
        durationMs: 10,
      },
    });
  }) as typeof fetch;
  try {
    const store = new ArchilEvidenceStore(
      {
        apiKeyPresent: true,
        region: 'aws-us-east-1',
        diskId: null,
        maxSmokeToolCalls: 19,
        maxBundleBytes: 25 * 1024 * 1024,
        smokeOptIn: true,
        strictSmoke: true,
      },
      'test-only-not-real',
    );
    const harness = store as unknown as {
      resolveDisk(): Promise<{ id: string }>;
      corpusPaths: string[];
    };
    harness.resolveDisk = async () => ({ id: 'dsk-0123456789abcdef' });
    harness.corpusPaths = ['logs/payments-service.log'];
    await assert.rejects(
      () => store.grep({ directory: 'logs/payments-service.log', pattern: 'ERROR' }),
      /archil-grep-max_results/,
    );
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.method, 'POST');
    assert.equal(seen[0]?.url, 'https://control.green.us-east-1.aws.prod.archil.com/api/disks/dsk-0123456789abcdef/grep');
    assert.equal(seen[0]?.url.includes('test-only-not-real'), false);
    assert.equal(seen[0]?.authorization, 'Bearer test-only-not-real');
    const body = JSON.parse(String(seen[0]?.body)) as { globs?: unknown; maxResults?: unknown };
    assert.deepEqual(body.globs, ['logs/payments-service.log']);
    assert.equal(body.maxResults, 256);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('usage events attribute billable grep attempts to operation ids', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({
    success: true,
    data: {
      matches: [{ file: 'logs/payments-service.log', line: 71, text: 'connection_release=skipped' }],
      stoppedReason: 'completed',
      filesScanned: 1,
      containersDispatched: 1,
      computeSecondsUsed: 0.01,
      durationMs: 10,
    },
  })) as typeof fetch;
  try {
    const store = new ArchilEvidenceStore(
      {
        apiKeyPresent: true,
        region: 'aws-us-east-1',
        diskId: null,
        maxSmokeToolCalls: 19,
        maxBundleBytes: 25 * 1024 * 1024,
        smokeOptIn: true,
        strictSmoke: true,
      },
      'test-only-not-real',
    );
    const harness = store as unknown as {
      diskPromise: Promise<unknown>;
      corpusPaths: readonly string[];
    };
    harness.diskPromise = Promise.resolve({ id: 'dsk-0123456789abcdef' });
    harness.corpusPaths = ['logs/payments-service.log'];

    const matches = await store.grep({ pattern: 'connection_release=skipped', meteringId: 'op-grep-test' });
    assert.equal(matches.length, 1);
    assert.equal(store.usageSnapshot().toolCallsUsed, 1);
    assert.deepEqual(
      store.usageEvents().map((event) => ({ operation: event.operation, meteringId: event.meteringId, costUsd: event.costUsd })),
      [{ operation: 'grep', meteringId: 'op-grep-test', costUsd: 0.00005 }],
    );

    await assert.rejects(
      () => store.grep({ pattern: 'connection_release=skipped', contextBefore: 1, meteringId: 'op-validation-failure' }),
      /context-unsupported/,
    );
    assert.equal(store.usageSnapshot().toolCallsUsed, 1);
    assert.equal(store.usageEvents().some((event) => event.meteringId === 'op-validation-failure'), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Archil grep performs exactly one billable HTTP attempt instead of SDK-hidden retries', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    return new Response('transient capacity failure', { status: 503 });
  }) as typeof fetch;
  try {
    const store = new ArchilEvidenceStore(
      {
        apiKeyPresent: true,
        region: 'aws-us-east-1',
        diskId: null,
        maxSmokeToolCalls: 19,
        maxBundleBytes: 25 * 1024 * 1024,
        smokeOptIn: true,
        strictSmoke: true,
      },
      'test-only-not-real',
    );
    await assert.rejects(
      () => (store as unknown as {
        postGrepOnce(disk: { id: string }, body: {
          directory: string;
          recursive: boolean;
          pattern: string;
          maxResults: number;
          maxDurationSeconds: number;
          concurrency: number;
          ignoreCase: boolean;
          globs: readonly string[];
        }): Promise<unknown>;
      }).postGrepOnce(
        { id: 'dsk-0123456789abcdef' },
        {
          directory: '',
          recursive: true,
          pattern: 'ERROR',
          maxResults: 256,
          maxDurationSeconds: 20,
          concurrency: 4,
          ignoreCase: false,
          globs: ['logs/payments-service.log'],
        },
      ),
      /archil-grep-http-503/,
    );
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
