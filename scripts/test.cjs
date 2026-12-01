const { spawnSync } = require('node:child_process')
const result = spawnSync(require('electron'), ['--require', 'tsx/cjs', '--test', 'tests/core.test.ts', 'tests/media.test.ts', 'tests/clips.test.ts', 'tests/sync.test.ts', 'tests/agent.test.ts', 'tests/publish.test.ts'], {
  stdio: 'inherit',
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
})
if (result.error) throw result.error
process.exitCode = result.status ?? 1
