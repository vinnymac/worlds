import { describe, expect, it } from 'vitest';
import { decodeCbor, encodeCbor } from '../src/cbor.js';

/**
 * Mimic the Cosmos wire: the SDK JSON-serializes the document, so the stored
 * CBOR field (a Node Buffer) comes back as Buffer's toJSON shape.
 */
function throughCosmos(value: unknown): unknown {
  const doc = { payload: encodeCbor(value) };
  const wire: unknown = JSON.parse(JSON.stringify(doc));
  if (typeof wire !== 'object' || wire === null || !('payload' in wire)) {
    throw new Error('wire document lost its payload field');
  }
  return decodeCbor(wire.payload);
}

describe('CBOR serialization', () => {
  it('decodes encoded bytes directly', () => {
    const value = {
      text: 'x'.repeat(512_000),
      bytes: new Uint8Array([1, 2, 3, 255]),
    };

    expect(decodeCbor(encodeCbor(value))).toEqual(value);
  });

  it('decodes the Cosmos Buffer representation', () => {
    const value = { nested: [['a'], ['b']], count: 3 };

    expect(throughCosmos(value)).toEqual(value);
  });

  it('preserves values written without CBOR encoding', () => {
    const value = { legacy: true, nested: { value: 1 } };

    expect(decodeCbor(value)).toEqual(value);
  });

  describe('user payloads that look like binary', () => {
    it('round-trips a payload shaped like a serialized Buffer', () => {
      const value = { type: 'Buffer', data: [1, 2, 3] };
      const decoded = throughCosmos(value);

      expect(decoded).toEqual(value);
      expect(decoded).not.toBeInstanceOf(Uint8Array);
    });

    it('round-trips a payload shaped like a serialized Buffer when nested', () => {
      const value = { attachment: { type: 'Buffer', data: [1, 2, 3] } };
      const decoded = throughCosmos(value);

      expect(decoded).toEqual(value);
    });

    it('round-trips a numeric-keyed payload', () => {
      const value = { '0': 100, '1': 101 };
      const decoded = throughCosmos(value);

      expect(decoded).toEqual(value);
      expect(decoded).not.toBeInstanceOf(Uint8Array);
    });

    it('round-trips a numeric-keyed payload when nested', () => {
      const value = { counts: { '0': 100, '1': 101 } };

      expect(throughCosmos(value)).toEqual(value);
    });
  });

  describe('genuine binary', () => {
    it('round-trips a Uint8Array byte-identical', () => {
      const bytes = new Uint8Array([0, 1, 127, 128, 254, 255]);
      const decoded = throughCosmos({ bytes });

      expect(decoded).toEqual({ bytes });
      const actual = (decoded as { bytes: Uint8Array }).bytes;
      expect(actual).toBeInstanceOf(Uint8Array);
      expect(Array.from(actual)).toEqual(Array.from(bytes));
    });

    it('round-trips a Buffer byte-identical', () => {
      const buffer = Buffer.from([0, 1, 127, 128, 254, 255]);
      const decoded = throughCosmos({ buffer });

      const actual = (decoded as { buffer: Uint8Array }).buffer;
      expect(actual).toBeInstanceOf(Uint8Array);
      expect(Array.from(actual)).toEqual(Array.from(buffer));
    });

    it('round-trips a top-level Uint8Array byte-identical', () => {
      const bytes = new Uint8Array([9, 8, 7, 0, 255]);
      const decoded = throughCosmos(bytes);

      expect(decoded).toBeInstanceOf(Uint8Array);
      expect(Array.from(decoded as Uint8Array)).toEqual(Array.from(bytes));
    });
  });
});
