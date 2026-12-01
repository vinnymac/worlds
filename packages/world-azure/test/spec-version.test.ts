import { afterEach, describe, expect, it } from 'vitest';
import { createAzureWorld } from '../src/index.js';
import { resolveMintedSpecVersion } from '../src/spec-version.js';

describe('forced spec version', () => {
  const saved = process.env.WORKFLOW_SPEC_VERSION;
  afterEach(() => {
    if (saved === undefined) delete process.env.WORKFLOW_SPEC_VERSION;
    else process.env.WORKFLOW_SPEC_VERSION = saved;
  });

  it('mints spec 8 by default and honours a forced 6 to 8', () => {
    expect(resolveMintedSpecVersion({}, {})).toBe(8);
    for (const forced of ['6', '7', '8']) {
      expect(resolveMintedSpecVersion({}, { WORKFLOW_SPEC_VERSION: forced })).toBe(Number(forced));
    }
  });

  it('refuses a forced spec 9 or 10 without the capability behind it', () => {
    expect(() => resolveMintedSpecVersion({}, { WORKFLOW_SPEC_VERSION: '9' })).toThrow(
      /inBandFence/,
    );
    expect(() => resolveMintedSpecVersion({}, { WORKFLOW_SPEC_VERSION: '10' })).toThrow(
      /rateLimits/,
    );
    expect(() =>
      resolveMintedSpecVersion({ inBandFence: true }, { WORKFLOW_SPEC_VERSION: '10' }),
    ).toThrow(/rateLimits/);
  });

  it('accepts a forced version the declared capabilities cover', () => {
    expect(resolveMintedSpecVersion({ inBandFence: true }, { WORKFLOW_SPEC_VERSION: '9' })).toBe(9);
    expect(
      resolveMintedSpecVersion(
        { inBandFence: true, rateLimits: true },
        { WORKFLOW_SPEC_VERSION: '10' },
      ),
    ).toBe(10);
  });

  it('keeps the helper default for a malformed value', () => {
    expect(resolveMintedSpecVersion({}, { WORKFLOW_SPEC_VERSION: 'nine' })).toBe(8);
  });

  it('createWorld mints spec 9 by default, honours a forced 8 and refuses a forced 10', () => {
    delete process.env.WORKFLOW_SPEC_VERSION;
    expect(createAzureWorld().specVersion).toBe(9);
    process.env.WORKFLOW_SPEC_VERSION = '8';
    expect(createAzureWorld().specVersion).toBe(8);
    process.env.WORKFLOW_SPEC_VERSION = '10';
    expect(() => createAzureWorld()).toThrow(/WORKFLOW_SPEC_VERSION=10/);
  });
});
