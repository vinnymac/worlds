import { fileURLToPath, URL } from 'node:url';
import { createTestSuite } from '@workflow/world-testing';

// Seven upstream queue-auth cases require the local filesystem World.
createTestSuite(fileURLToPath(new URL('../.conformance/conformance-world.mjs', import.meta.url)));
