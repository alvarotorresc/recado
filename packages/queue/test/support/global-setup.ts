import type { TestProject } from 'vitest/node';
import { startStack, type StackInfo } from './stack.js';

declare module 'vitest' {
  interface ProvidedContext {
    stack: StackInfo;
    torture: boolean;
  }
}

export default async function setup(project: TestProject): Promise<() => Promise<void>> {
  const { stop, ...info } = await startStack();
  project.provide('stack', info);
  project.provide('torture', project.vite.config.mode === 'torture');
  return stop;
}
