import { decode, encode } from 'cbor-x';

/** Buffer's toJSON shape, which is how Cosmos returns a stored binary field. */
interface SerializedBuffer {
  type: 'Buffer';
  data: number[];
}

function isNumberArray(value: unknown): value is number[] {
  return Array.isArray(value) && value.every((byte: unknown) => typeof byte === 'number');
}

function isSerializedBuffer(value: unknown): value is SerializedBuffer {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    'type' in value &&
    value.type === 'Buffer' &&
    'data' in value &&
    isNumberArray(value.data)
  );
}

/**
 * Encode a value to CBOR format (Concise Binary Object Representation).
 * Used to serialize workflow input/output data before storing in Cosmos DB.
 *
 * CBOR properly handles:
 * - Uint8Array and Buffer objects
 * - Date objects
 * - Nested structures
 * - Binary data
 *
 * @param value - The value to encode
 * @returns Encoded data as Uint8Array
 */
export function encodeCbor(value: unknown): Uint8Array {
  if (value === undefined || value === null) {
    return encode(null);
  }
  return encode(value);
}

/**
 * Decode CBOR-encoded data back to its original form.
 * Used when reading workflow input/output data from Cosmos DB.
 *
 * The Cosmos SDK JSON-serializes documents on the wire and cbor-x encodes to a
 * Node Buffer, so a stored CBOR field arrives as Buffer's toJSON shape. That is
 * recognized at the field root only. Decoded user data is never walked, so a
 * payload that merely looks like binary round-trips untouched.
 *
 * @param buffer - The CBOR-encoded data, or a legacy pre-CBOR value
 * @returns Decoded value
 */
export function decodeCbor(buffer: unknown): unknown {
  if (buffer === undefined || buffer === null) {
    return undefined;
  }

  if (buffer instanceof Uint8Array) {
    return decode(buffer);
  }

  if (isSerializedBuffer(buffer)) {
    return decode(new Uint8Array(buffer.data));
  }

  // Preserve values written by versions that stored plain JSON, not CBOR.
  return buffer;
}
