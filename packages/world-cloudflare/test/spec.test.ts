import { fileURLToPath, URL } from 'node:url';
import { createTestSuite } from '@workflow/world-testing';

createTestSuite(fileURLToPath(new URL('../.conformance/conformance-world.mjs', import.meta.url)));
