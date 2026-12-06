import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: {
    index: 'src/index.ts',
    bin: 'src/bin.ts',
    adapter: 'src/adapter.ts',
    opencode: 'src/adapters/opencode.ts',
    'claude-code': 'src/adapters/claude-code.ts',
    antigravity: 'src/adapters/antigravity.ts',
    mcp: 'src/adapters/mcp.ts',
    'bin-claude-hook': 'src/bin-claude-hook.ts',
    'bin-antigravity-hook': 'src/bin-antigravity-hook.ts',
    'bin-mcp': 'src/bin-mcp.ts',
  },
  format: ['esm'],
  dts: true,
  deps: { neverBundle: ['better-sqlite3'] },
  clean: true,
  outDir: 'dist',
})
