import { type Hex, isAddress } from 'viem';

/**
 * Reads a list of addresses, one per line. A line can be empty, and a `#` starts a comment.
 * @returns The addresses in lower case.
 * @throws If a line has anything else, since an entry that is ignored would let its address through. Does not say what
 *   the line has, only its number.
 */
export function parseScreeningList(content: string): ReadonlySet<Hex> {
  const addresses = new Set<Hex>();
  const lines = content.replace(/^\uFEFF/, '').split(/\r\n|\r|\n/);
  for (const [i, line] of lines.entries()) {
    const entry = line.replace(/#.*$/, '').trim();
    if (entry === '') {
      continue;
    }
    // Also checks the checksum, if it has one, which finds most typing errors.
    if (!isAddress(entry)) {
      throw new Error(`line ${i + 1} is not an L1 address, or its checksum is wrong`);
    }
    addresses.add(`0x${entry.slice(2).toLowerCase()}`);
  }
  if (addresses.size === 0) {
    throw new Error('it has no addresses');
  }
  return addresses;
}
