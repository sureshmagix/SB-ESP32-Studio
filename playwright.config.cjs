const { defineConfig } = require('@playwright/test');
module.exports = defineConfig({
  testDir: './tests/ui', testMatch: '**/*.spec.cjs', timeout: 30000,
  workers: 1, reporter: 'list', use: { trace: 'retain-on-failure' },
});
