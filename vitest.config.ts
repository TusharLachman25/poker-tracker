import { defineConfig, mergeConfig } from 'vitest/config';
import viteConfig from './vite.config.ts';

export default mergeConfig(
  viteConfig,
  defineConfig({
    test: {
      projects: [
        { extends: true, test: { name: 'app', include: ['src/**/*.test.ts'] } },
        // The poker engine runs in a real Postgres and works the CPU hard, so
        // it goes once the app's tests are done: run alongside them, it could
        // push the timing-sensitive settle-up tests over their limits.
        {
          extends: true,
          test: { name: 'engine', include: ['supabase/tests/**/*.test.ts'], sequence: { groupOrder: 1 } },
        },
      ],
    },
  }),
);
