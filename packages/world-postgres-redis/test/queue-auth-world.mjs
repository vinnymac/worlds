import { createWorld as createReceiver } from '../dist/index.js';

export function createWorld() {
  return { ...createReceiver(), start: undefined };
}
