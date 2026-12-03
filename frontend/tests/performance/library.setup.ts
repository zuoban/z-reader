import { request, type FullConfig } from '@playwright/test';
import { unlockLibrary } from './library';

export default async function setup({ projects }: FullConfig) {
  const context = await request.newContext({ baseURL: projects[0].use.baseURL });
  try {
    await unlockLibrary(context);
    // The harness keeps this file in its private temporary directory and removes it on exit.
    await context.storageState({ path: process.env.Z_READER_PERF_STORAGE_STATE });
  } finally {
    await context.dispose();
  }
}
