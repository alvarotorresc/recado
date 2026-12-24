import type { TestProject } from 'vitest/node';
import { startStack } from '../../../queue/test/support/stack.js';

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const { stop, ...info } = await startStack();
  project.provide('stack', info);
  project.provide('torture', project.vite.config.mode === 'torture');
  return stop;
}
