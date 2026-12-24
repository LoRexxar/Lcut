const { mkdtempSync } = require('node:fs')
const { join } = require('node:path')
const { tmpdir } = require('node:os')
const { spawnSync } = require('node:child_process')
const result = spawnSync(
  require('electron'),
  [
    '--require',
    'tsx/cjs',
    '--test',
    'tests/core.test.ts',
    'tests/media.test.ts',
    'tests/clips.test.ts',
    'tests/focus-timeline.test.ts',
    'tests/sync.test.ts',
    'tests/agent.test.ts',
    'tests/highlight-recovery.test.ts',
    'tests/publish.test.ts',
    'tests/updates.test.ts',
    'tests/management.test.ts',
  ],
  {
    stdio: 'inherit',
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: mkdtempSync(join(tmpdir(), 'lcut-test-pi-')),
      ELECTRON_RUN_AS_NODE: '1',
    },
  },
)
if (result.error) throw result.error
process.exitCode = result.status ?? 1
