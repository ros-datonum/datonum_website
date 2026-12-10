import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig(async () => {
  const migrations = await readD1Migrations('./worker/db/migrations');
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: './wrangler.jsonc' },
        miniflare: { bindings: { TEST_MIGRATIONS: migrations, BREVO_API_KEY: 'test',
          CODE_PEPPER: 'test-pepper',
          GOOGLE_CLIENT_ID: 'google-client-id',
          GOOGLE_CLIENT_SECRET: 'google-client-secret',
          MICROSOFT_CLIENT_ID: 'ms-client-id',
          MICROSOFT_CLIENT_SECRET: 'ms-client-secret',
        } },
      }),
    ],
    test: {
      globals: true,
      include: ['tests/worker/**/*.test.ts'],
      setupFiles: ['./tests/worker/setup.ts'],
    },
  };
});
