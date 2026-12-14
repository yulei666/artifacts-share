import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { copyFileSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

/**
 * Always test against the committed wrangler.toml.example (copied to a .toml path so wrangler infers
 * the format) rather than a developer's gitignored wrangler.toml, keeping tests deterministic and
 * isolated from local/production bindings such as [analytics] or [[analytics_engine_datasets]].
 */
function wranglerConfig(): string {
  copyFileSync('./wrangler.toml.example', './wrangler.test.toml');
  return './wrangler.test.toml';
}

export default defineConfig(async () => {
  const migrations = await readD1Migrations('./migrations');
  return {
    plugins: [
      cloudflareTest({
        remoteBindings: false,
        wrangler: { configPath: wranglerConfig() },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Pin production hosts so a local .dev.vars cannot change them.
            MAIN_HOST: 'share.example.com',
            CONTENT_ZONE: 'example-content.com',
            CONTENT_HOST_SUFFIX: '-share',
            // Also pinned (to "unset"), so a developer's local .dev.vars can't change login behaviour under test.
            ADMIN_USERNAME: '',
            TURNSTILE_SITE_KEY: '',
            TURNSTILE_SECRET_KEY: '',
            ANALYTICS_DATASET: '',
            SECRET_KEY: 'test-secret-key-0123456789abcdef',
            ADMIN_BOOTSTRAP_PASSWORD: 'bootstrap-pass',
          },
        },
      }),
    ],
    test: { setupFiles: ['./test/setup.ts'] },
  };
});
